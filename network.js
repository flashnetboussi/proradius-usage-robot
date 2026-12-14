// Network intelligence on top of the usage sync — runs after each sync (GitHub Actions, every ~5 min).
//
//  • Line state:   every sync records, per ISP line, whether it has a live session (an IP) and since
//                  when (usage.{offSince,onSince}); a compact copy goes to ispMeta/lineState/{source}.
//  • Line health:  each time a line drops (online → offline, or its IP changed between two checks =
//                  it reconnected) we add 1 to lineHealth/{beirutDay}/{source~username}.
//  • Outage radar: clients are grouped by supply box and by building; when most lines of a group drop
//                  within the same ~20 minutes it's a box / cable / power problem, not one router →
//                  outages/{id} (live) and outageLog/{id} once it's over.
//  • Usage stats:  every few hours, usageHistory → usageStats/{username} (recent vs. usual daily use,
//                  how often the quota was nearly used up) for the "at risk" and "upgrade" lists.
//
// Bandwidth matters (every byte the robot reads counts against Firebase download): the per-run reads
// are tiny (lineState ≈ 10 KB, netIndex ≈ 20 KB, outages); the big nodes (clients, usageHistory) are
// read at most hourly / every 6 h.

import { accountActive } from "./alerts.js";

const TZ = "Asia/Beirut";
export const beirutDay = (t = Date.now()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
const dayMinus = (t, n) => beirutDay(t - n * 86400000);

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const CLUSTER_WINDOW = 20 * MIN; // drops this close together = one event
const RECENT_DOWN = 12 * HOUR;   // an outage is about lines that went down recently
const ELIGIBLE = 24 * HOUR;      // lines that were up at some point in the last day count as "in use"
const MIN_DOWN = 3;              // never call an outage on fewer than 3 lines
const DOWN_SHARE = 0.6;          // …and at least 60% of the group's lines in use
const lineKey = (source, username) => `${source}~${username}`;
// RTDB keys can't contain . # $ [ ] /
const safeKey = (s) => String(s).replace(/[.#$[\]/%]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

// ---- 1. Per-sync line state (called from proradiusSync while it builds each record) ----
// Returns { offSince, onSince, dropped } for one username given its previous record.
export function lineTransition(prev, ip, now) {
  const wasKnown = !!prev;
  const wasOn = wasKnown ? !!prev.ip : null;
  if (ip) {
    if (wasOn === true && prev.ip === ip) return { onSince: prev.onSince ?? null, offSince: null, dropped: false };
    if (wasOn === true) return { onSince: now, offSince: null, dropped: true }; // new IP = it reconnected in between
    if (wasOn === false) return { onSince: now, offSince: null, dropped: false };
    return { onSince: null, offSince: null, dropped: false }; // first time we see it
  }
  if (wasOn === true) return { onSince: null, offSince: now, dropped: true };
  if (wasOn === false) return { onSince: null, offSince: prev.offSince ?? null, dropped: false };
  return { onSince: null, offSince: null, dropped: false };
}

// After a panel sync: compact state for the outage radar + count the drops.
export async function recordLineState(db, source, records, droppedUsernames, now) {
  const state = {};
  const paid = {};
  for (const [u, r] of Object.entries(records)) {
    // 1 = online now; a timestamp = offline since then; 0 = offline since an unknown time.
    // Red on the panel = the user is OFF there (owner's rule), even if an IP is still listed.
    state[u] = r.ip && r.status !== "red" ? 1 : (r.offSince || 0);
    if (accountActive(r.expiry, now)) paid[u] = 1; // ISP account not expired → a down line "needs a check"
  }
  await db.ref(`ispMeta/lineState/${source}`).set({ at: now, s: state });
  await db.ref(`ispMeta/lineAcct/${source}`).set({ at: now, a: paid });
  if (droppedUsernames.length) {
    const day = beirutDay(now);
    await Promise.all(droppedUsernames.map((u) =>
      db.ref(`lineHealth/${day}/${safeKey(lineKey(source, u))}`).transaction((n) => (Number(n) || 0) + 1)));
  }
}

// Keep ~5 weeks of line health; delete a week's worth of older days each run (a write, not a read).
export async function pruneLineHealth(db, now = Date.now()) {
  const up = {};
  for (let i = 36; i <= 45; i++) up[dayMinus(now, i)] = null;
  await db.ref("lineHealth").update(up);
}

// ---- 2. Who is where: a compact client → line/box/building index, rebuilt at most hourly ----
// c[clientId] = [line, supplyBox, buildingKey, buildingName, regionId, clientName, regionName]
const sourceOfSupplierName = (name) => { const m = /nova|terra|sodetel/i.exec(String(name || "")); return m ? m[0].toLowerCase() : null; };

const NET_INDEX_V = 2; // bump when the tuple shape changes → forces a rebuild
export async function netIndex(db, now = Date.now()) {
  const cur = (await db.ref("ispMeta/netIndex").once("value")).val();
  if (cur && cur.v === NET_INDEX_V && now - Number(cur.builtAt || 0) < HOUR) return cur.c || {};
  const [clients, suppliers, mikrotiks, regions] = await Promise.all(["clients", "suppliers", "mikrotiks", "regions"].map(async (p) => (await db.ref(p).once("value")).val() || {}));
  const regionName = (id) => regions?.[id]?.name || Object.values(regions || {}).find((r) => r?.id === id)?.name || "";
  const supName = (id) => suppliers?.[id]?.name || Object.values(suppliers || {}).find((s) => s?.id === id)?.name || "";
  const mkList = Object.values(mikrotiks || {});
  const c = {};
  for (const cl of Object.values(clients || {})) {
    if (!cl?.id) continue;
    const status = cl.status || "active";
    if (status !== "active" || cl.tvOnly) continue; // archived / suspended / TV-only = no line to watch
    let source = sourceOfSupplierName(supName(cl.supplierId));
    let user = String(cl.user || "").trim();
    if (cl.mikrotikId && cl.mikrotikPortId) { // MikroTik clients ride the PORT's ISP account
      const port = (mkList.find((m) => m.id === cl.mikrotikId)?.ports || []).find((p) => p.id === cl.mikrotikPortId);
      user = String(port?.username || "").trim();
      source = sourceOfSupplierName(supName(port?.supplierId)) || source;
    }
    if (!user || !source) continue;
    const bname = String(cl.building || "").trim();
    c[cl.id] = [lineKey(source, user), String(cl.supplyBox || "").trim(), bname ? `${cl.regionId || ""}::${norm(bname)}` : "", bname, cl.regionId || "", String(cl.name || "").trim(), regionName(cl.regionId)];
  }
  await db.ref("ispMeta/netIndex").set({ v: NET_INDEX_V, builtAt: now, c });
  return c;
}

// ---- 3. Outage radar ----
function bestCluster(times) {
  const t = times.slice().sort((a, b) => a - b);
  let best = { n: 0, start: 0 };
  for (let i = 0, j = 0; j < t.length; j++) {
    while (t[j] - t[i] > CLUSTER_WINDOW) i++;
    if (j - i + 1 > best.n) best = { n: j - i + 1, start: t[i] };
  }
  return best;
}
const sameOutage = (a, b) => {
  if (!a || !b) return false;
  const strip = ({ updatedAt, ...r }) => JSON.stringify(r); // eslint-disable-line no-unused-vars
  return strip(a) === strip(b);
};

export async function detectOutages(db, now = Date.now()) {
  const [idx, lsRaw, curRaw] = await Promise.all([
    netIndex(db, now),
    db.ref("ispMeta/lineState").once("value").then((s) => s.val() || {}),
    db.ref("outages").once("value").then((s) => s.val() || {}),
  ]);
  // line → state (1 = up, ts = down since, 0 = down since unknown); a panel we haven't heard from
  // in 40 min is left out entirely (stale data must never raise or clear an outage).
  const line = new Map();
  for (const [source, v] of Object.entries(lsRaw)) {
    if (!v?.s || now - Number(v.at || 0) > 40 * MIN) continue;
    for (const [u, st] of Object.entries(v.s)) line.set(lineKey(source, u), st);
  }
  const groups = new Map(); // id → { kind, box, bkey, bname, regionId, lines:Set, clients:[] }
  const add = (id, base, lk, cid) => {
    if (!groups.has(id)) groups.set(id, { ...base, lines: new Map() });
    const g = groups.get(id);
    if (!g.lines.has(lk)) g.lines.set(lk, []);
    g.lines.get(lk).push(cid);
  };
  for (const [cid, [lk, box, bkey, bname, regionId]] of Object.entries(idx)) {
    if (!line.has(lk)) continue;
    if (box) add(`box_${safeKey(box)}`, { kind: "box", box, regionId }, lk, cid);
    if (bkey) add(`bld_${safeKey(bkey)}`, { kind: "building", bkey, bname, regionId }, lk, cid);
  }
  const isUp = (lk) => line.get(lk) === 1;
  const downAt = (lk) => { const s = line.get(lk); return s && s !== 1 ? Number(s) : 0; };

  const evaluate = (g, exclude) => {
    const lines = [...g.lines.keys()].filter((lk) => !exclude.has(lk));
    const eligible = lines.filter((lk) => isUp(lk) || (downAt(lk) && now - downAt(lk) < ELIGIBLE));
    const recent = lines.filter((lk) => downAt(lk) && now - downAt(lk) < RECENT_DOWN);
    return { lines, eligible, recent };
  };

  const next = {};
  const covered = new Set();
  // Boxes first (most specific cause), then buildings for lines not already explained by a box.
  const ordered = [...groups.entries()].sort((a, b) => (a[1].kind === "box" ? 0 : 1) - (b[1].kind === "box" ? 0 : 1));
  for (const [id, g] of ordered) {
    const { eligible, recent } = evaluate(g, g.kind === "box" ? new Set() : covered);
    const prev = curRaw[id];
    if (prev) {
      // Ongoing: still out while enough of the ORIGINAL drop is down.
      const stillDown = recent.filter((lk) => downAt(lk) >= Number(prev.since) - CLUSTER_WINDOW);
      if (stillDown.length >= 2 && stillDown.length >= 0.3 * Math.max(1, eligible.length)) {
        const downLines = stillDown;
        next[id] = {
          ...prev, down: downLines.length, total: eligible.length,
          clientIds: downLines.flatMap((lk) => g.lines.get(lk)), updatedAt: now,
        };
        downLines.forEach((lk) => covered.add(lk));
        continue;
      }
      continue; // over → logged below
    }
    if (recent.length < MIN_DOWN || eligible.length < MIN_DOWN) continue;
    const cl = bestCluster(recent.map(downAt));
    if (cl.n < MIN_DOWN || cl.n < DOWN_SHARE * eligible.length) continue;
    const downLines = recent.filter((lk) => downAt(lk) >= cl.start && downAt(lk) <= cl.start + CLUSTER_WINDOW);
    next[id] = {
      id, kind: g.kind, box: g.box || "", bkey: g.bkey || "", bname: g.bname || "", regionId: g.regionId || "",
      since: cl.start, detectedAt: now, down: downLines.length, total: eligible.length,
      clientIds: downLines.flatMap((lk) => g.lines.get(lk)), updatedAt: now,
    };
    downLines.forEach((lk) => covered.add(lk));
  }

  const up = {};
  for (const [id, o] of Object.entries(curRaw)) {
    if (!next[id]) { // resolved → history
      up[`outages/${id}`] = null;
      up[`outageLog/${id}_${o.since}`] = { ...o, endedAt: now, minutes: Math.round((now - Number(o.since)) / MIN) };
    }
  }
  for (const [id, o] of Object.entries(next)) if (!sameOutage(o, curRaw[id])) up[`outages/${id}`] = o;
  if (Object.keys(up).length) await db.ref().update(up);
  return { active: Object.keys(next).length, changed: Object.keys(up).length };
}

// ---- 4. Usage stats (every 6 h) ----
// usageHistory/{username}/{day} = { usedGB, quotaGB, at }. Daily-quota panels (Nova, Sodetel) reset
// at midnight Beirut, so a point is only trusted when it was written on the same Beirut day as its key
// (older points were keyed by UTC day and got overwritten just after the reset → misleadingly small).
export async function buildUsageStats(db, now = Date.now(), usage = null) {
  const last = Number((await db.ref("ispMeta/statsAt").once("value")).val() || 0);
  if (now - last < 6 * HOUR) return { skipped: true };
  const [hist, flat] = await Promise.all([
    db.ref("usageHistory").once("value").then((s) => s.val() || {}),
    usage ? Promise.resolve(usage) : db.ref("usage").once("value").then((s) => s.val() || {}),
  ]);
  const today = beirutDay(now);
  const from30 = dayMinus(now, 30);
  const from7 = dayMinus(now, 7);
  const stats = {};
  for (const [u, days] of Object.entries(hist)) {
    const monthly = flat[u]?.source === "terra";
    const pts = Object.entries(days || {})
      .filter(([d, p]) => d >= from30 && d < today && p && p.usedGB != null && (monthly || beirutDay(Number(p.at || 0)) === d))
      .sort((a, b) => a[0].localeCompare(b[0]));
    if (!pts.length) continue;
    let daily;
    if (monthly) { // cumulative within the month → day-to-day difference
      daily = pts.map(([d, p], i) => {
        const prev = i > 0 ? Number(pts[i - 1][1].usedGB) : null;
        const v = Number(p.usedGB);
        return [d, prev == null ? null : v >= prev ? v - prev : v];
      }).filter(([, v]) => v != null);
    } else daily = pts.map(([d, p]) => [d, Number(p.usedGB)]);
    const avg = (arr) => (arr.length ? arr.reduce((s, [, v]) => s + v, 0) / arr.length : null);
    const recent = daily.filter(([d]) => d >= from7);
    const before = daily.filter(([d]) => d < from7);
    let hit = 0, of = 0;
    if (monthly) {
      // months where the peak reached ≥ 90% of the quota (current month counts only if already there)
      const peak = {};
      Object.entries(days || {}).forEach(([d, p]) => {
        const m = d.slice(0, 7);
        const pct = p?.quotaGB ? Number(p.usedGB) / Number(p.quotaGB) : 0;
        peak[m] = Math.max(peak[m] || 0, pct);
      });
      const months = Object.keys(peak).sort().slice(-3);
      of = months.length; hit = months.filter((m) => peak[m] >= 0.9).length;
    } else {
      pts.forEach(([, p]) => { if (p.quotaGB) { of++; if (Number(p.usedGB) >= 0.9 * Number(p.quotaGB)) hit++; } });
    }
    const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
    stats[safeKey(u)] = { kind: monthly ? "monthly" : "daily", avg7: r2(avg(recent)), avgBefore: r2(avg(before)), n7: recent.length, nBefore: before.length, hit, of, at: now };
  }
  await db.ref("usageStats").set(stats);
  await db.ref("ispMeta/statsAt").set(now);
  return { users: Object.keys(stats).length };
}
