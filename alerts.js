// WhatsApp alerts to the FlashNet management group — runs after each sync (GitHub Actions, ~5 min).
//
// Rule (chosen by the owner): a PAID line (ISP account not expired) that is DOWN — red on the panel
// or no live session, on ANY ISP — for 15 minutes → one message to the group. When it comes back,
// a "back up after X" message. Short blips and expired accounts never alert.
//
// Sent through Green-API (a WhatsApp number linked like WhatsApp Web, added to the existing group).
// Off until these GitHub secrets exist: GREEN_API_URL, GREEN_API_ID, GREEN_API_TOKEN, and
// WA_GROUP_NAME (exact group name) or WA_GROUP_ID (…@g.us).
//
// The repo's Actions logs are PUBLIC: never log client names, numbers, group names or ids here —
// only counts.
//
// State: alerts/lines/{safeKey(source~user)} = { firstSeen, alertedAt } · alerts/meta = { seededAt, groupId }

const MIN = 60 * 1000;
const DOWN_FOR = 15 * MIN;      // down this long before we alert
const STALE = 40 * MIN;         // a panel we haven't heard from in 40 min is ignored (no alerts, no "back up")
const MAX_LIST = 20;            // lines listed per message

const env = (k) => String(process.env[k] || "").trim();
const safeKey = (s) => String(s).replace(/[.#$[\]/%]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const SRC_LABEL = { nova: "Nova", sodetel: "Sodetel", terra: "Terra" };
const clock = (t) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Beirut", hour: "2-digit", minute: "2-digit" }).format(new Date(t));
const dur = (ms) => {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  if (m < 1440) { const h = Math.floor(m / 60), r = m % 60; return r ? `${h} h ${r} min` : `${h} h`; }
  return `${Math.round(m / 1440)} days`;
};

export const whatsappEnabled = () => !!(env("GREEN_API_URL") && env("GREEN_API_ID") && env("GREEN_API_TOKEN") && (env("WA_GROUP_ID") || env("WA_GROUP_NAME")));

async function green(method, path, body) {
  const base = env("GREEN_API_URL").replace(/\/+$/, "");
  const r = await fetch(`${base}/waInstance${env("GREEN_API_ID")}/${path}/${env("GREEN_API_TOKEN")}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`Green-API ${path}: HTTP ${r.status}`);
  return r.json();
}

// Group id: WA_GROUP_ID if given, else find the group by its exact name once and remember it.
async function groupId(db, meta) {
  if (env("WA_GROUP_ID")) return env("WA_GROUP_ID");
  const want = env("WA_GROUP_NAME").toLowerCase();
  if (meta?.groupId && meta?.groupName === want) return meta.groupId;
  const list = await green("GET", "getContacts");
  const groups = (Array.isArray(list) ? list : []).filter((c) => c?.type === "group" || String(c?.id || "").endsWith("@g.us"));
  const hit = groups.find((g) => String(g.name || "").trim().toLowerCase() === want);
  if (!hit) throw new Error(`WhatsApp group not found by name (the linked number sees ${groups.length} groups)`);
  await db.ref("alerts/meta").update({ groupId: hit.id, groupName: want });
  return hit.id;
}

async function send(db, meta, text) {
  const chatId = await groupId(db, meta);
  await green("POST", "sendMessage", { chatId, message: text });
}

// expiry "YYYY-MM-DD HH:MM" (Beirut) → is the ISP account still paid? (same rule as the app's lineStatus)
export function accountActive(expiry, now = Date.now()) {
  const ex = String(expiry || "").trim();
  if (!ex) return null;
  const t = Date.parse((/\d{2}:\d{2}/.test(ex) ? ex.slice(0, 16).replace(" ", "T") : ex.slice(0, 10) + "T23:59") + ":00+02:00");
  return Number.isNaN(t) ? null : t >= now;
}

export async function lineDownAlerts(db, idx, now = Date.now()) {
  if (!whatsappEnabled()) return { skipped: "not configured" };
  const [lsRaw, acctRaw, prevRaw, meta] = await Promise.all([
    db.ref("ispMeta/lineState").once("value").then((s) => s.val() || {}),
    db.ref("ispMeta/lineAcct").once("value").then((s) => s.val() || {}),
    db.ref("alerts/lines").once("value").then((s) => s.val() || {}),
    db.ref("alerts/meta").once("value").then((s) => s.val() || {}),
  ]);

  // line (source~user) → { st, paid } for panels heard from recently
  const fresh = new Set();
  const line = new Map();
  for (const [source, v] of Object.entries(lsRaw)) {
    if (!v?.s || now - Number(v.at || 0) > STALE) continue;
    fresh.add(source);
    const paid = acctRaw?.[source]?.a || {};
    for (const [u, st] of Object.entries(v.s)) line.set(`${source}~${u}`, { st, paid: !!paid[u] });
  }

  // our clients grouped by line (a MikroTik port = one line shared by several clients)
  const byLine = new Map();
  for (const [, t] of Object.entries(idx || {})) {
    const [lk, , , bname, , name, regionName] = t;
    if (!line.has(lk)) continue;
    if (!byLine.has(lk)) byLine.set(lk, { names: [], where: new Set() });
    const g = byLine.get(lk);
    g.names.push(name || "client");
    const b = String(bname || "").trim();
    g.where.add([regionName, b ? (/^\d+[a-z]?$/i.test(b) ? `Bldg ${b}` : b) : ""].filter(Boolean).join(" · "));
  }

  const up = {};
  const downNow = [];   // newly alerting
  const backUp = [];    // recovered after an alert
  const stillDown = []; // for the first-run summary
  for (const [lk, g] of byLine) {
    const { st, paid } = line.get(lk);
    const key = safeKey(lk);
    const prev = prevRaw[key];
    const isDown = st !== 1;
    const [source, user] = lk.split("~");
    const item = { lk, source, user, names: g.names, where: [...g.where].filter(Boolean).join(" / ") };
    if (!isDown) {
      if (prev?.alertedAt) backUp.push({ ...item, wasDown: now - Number(prev.firstSeen || prev.alertedAt) });
      if (prev) up[`alerts/lines/${key}`] = null;
      continue;
    }
    if (!paid) { if (prev) up[`alerts/lines/${key}`] = null; continue; } // expired account = not a fault
    const since = Number(st) > 0 ? Number(st) : Number(prev?.firstSeen || now);
    if (!prev) up[`alerts/lines/${key}`] = { firstSeen: since, src: source };
    if (!prev?.alertedAt && now - since >= DOWN_FOR) downNow.push({ ...item, since });
    else if (prev?.alertedAt || now - since >= DOWN_FOR) stillDown.push({ ...item, since });
  }
  // lines that left the index (client archived / moved) — forget them quietly
  const current = new Set([...byLine.keys()].map(safeKey));
  for (const [key, v] of Object.entries(prevRaw)) {
    const src = v?.src || String(key).split("~")[0];
    if (!current.has(key) && fresh.has(src)) up[`alerts/lines/${key}`] = null;
  }

  const fmtLine = (x, extra) => `• ${x.names.slice(0, 4).join(", ")}${x.names.length > 4 ? ` +${x.names.length - 4}` : ""}${x.where ? ` — ${x.where}` : ""}\n   ${SRC_LABEL[x.source] || x.source} ${x.user} · ${extra}`;
  let text = "";
  const seeding = !meta?.seededAt;
  if (seeding) {
    // First run: don't fire one alert per line that was already down before alerts existed.
    const all = [...downNow, ...stillDown].sort((a, b) => a.since - b.since);
    all.forEach((x) => { up[`alerts/lines/${safeKey(x.lk)}`] = { firstSeen: x.since, src: x.source, alertedAt: now }; });
    text = `✅ *FlashNet line alerts are ON*\nThis group will get a message when a PAID line is down for 15 min, and when it comes back.\n\n` +
      (all.length ? `🔴 Down right now (${all.length}):\n${all.slice(0, MAX_LIST).map((x) => fmtLine(x, `down ${dur(now - x.since)}`)).join("\n")}${all.length > MAX_LIST ? `\n…and ${all.length - MAX_LIST} more` : ""}` : "🟢 All paid lines are up right now.");
  } else {
    const parts = [];
    if (downNow.length) {
      downNow.sort((a, b) => a.since - b.since);
      downNow.forEach((x) => { up[`alerts/lines/${safeKey(x.lk)}`] = { firstSeen: x.since, src: x.source, alertedAt: now }; });
      parts.push(`🔴 *${downNow.length} paid line${downNow.length > 1 ? "s" : ""} DOWN* — may need a check\n${downNow.slice(0, MAX_LIST).map((x) => fmtLine(x, `down since ${clock(x.since)} (${dur(now - x.since)})`)).join("\n")}${downNow.length > MAX_LIST ? `\n…and ${downNow.length - MAX_LIST} more` : ""}`);
    }
    if (backUp.length) parts.push(`🟢 *Back up* (${backUp.length})\n${backUp.slice(0, MAX_LIST).map((x) => fmtLine(x, `was down ${dur(x.wasDown)}`)).join("\n")}`);
    text = parts.join("\n\n");
  }

  if (text) {
    try {
      await send(db, meta, text);
    } catch (e) {
      // Not sent → keep the old state so the same alert is retried next run.
      for (const k of Object.keys(up)) if (up[k]?.alertedAt === now) up[k] = { firstSeen: up[k].firstSeen, src: up[k].src };
      for (const x of backUp) delete up[`alerts/lines/${safeKey(x.lk)}`];
      if (Object.keys(up).length) await db.ref().update(up);
      throw e;
    }
  }
  if (seeding) up["alerts/meta/seededAt"] = now;
  if (Object.keys(up).length) await db.ref().update(up);
  return { sent: !!text, down: downNow.length, back: backUp.length, seeded: seeding };
}
