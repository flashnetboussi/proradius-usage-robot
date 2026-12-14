// Home portal access — phones get into a client's portal WITHOUT a username/password.
//
//  1. The first phone of a home asks to be the MASTER (home link/QR, or the phone number FlashNet has
//     on file). The request shows in the manager app → the manager generates a 6-digit code and sends
//     it to the client → the phone types it in → it becomes the master phone.
//  2. Every other phone asks for "Home Portal Access" → the request appears on the master phone(s) →
//     approve / decline (no code). Approved phones are listed in the portal; only masters can remove them.
//  3. Any approved phone can ask to become an extra master → a master generates a code and gives it to
//     them → they type it → master.
//
// Each approved phone gets its OWN Firebase Auth user (uid "hd_…", custom claims { hc: clientId,
// hr: "master" | "member" }) and signs in with a custom token. The database rules also require
// homeDevices/{clientId}/{uid}.ok === true, so removing a phone cuts it off immediately.
//
// Nodes:  homeDevices/{clientId}/{uid}   = { name, role, ok, addedAt, via }       (home phones + managers read)
//         homeRequests/{clientId}/{id}   = { id, clientId, kind, role, deviceName, status, createdAt, … }
//         homeMeta/{clientId}            = { token, createdAt }  (managers only — the home link)
//         homeLinks/{token}              = clientId              (robot only)
//         homeSecrets/{id}               = { secretHash, codeHash, codeExp, tries } (robot only)

import crypto from "node:crypto";

const MIN = 60 * 1000;
const MASTER_REQ_TTL = 3 * 24 * 60 * MIN; // a master request waits up to 3 days for the manager
const CODE_TTL = 24 * 60 * MIN;           // a generated code is valid 24 h
const MEMBER_REQ_TTL = 30 * MIN;          // a family request waits 30 min for the master
const MAX_PENDING = 5;                    // per home
const MAX_DEVICES = 15;                   // per home
const MAX_TRIES = 5;                      // wrong codes before the request is cancelled

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const rand = (n = 24) => crypto.randomBytes(n).toString("base64url");
const code6 = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");
const digits = (s) => String(s || "").replace(/\D/g, "");
const cleanName = (s) => String(s || "").replace(/[<>]/g, "").trim().slice(0, 40) || "Phone";

// Tiny per-IP limiter (memory; resets when Render sleeps — fine, it only stops hammering).
const hits = new Map();
function limited(req, key, max, windowMs) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
  const k = `${key}|${ip}`;
  const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(k, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > max;
}

export function registerHomeRoutes(app, { admin, db, requireRealManager }) {
  const ok = (res, body = {}) => res.json({ ok: true, ...body });
  const fail = (res, e, code = 400) => {
    const msg = String(e?.message || e);
    const auth = /^auth:/.test(msg) || /id token|idtoken/i.test(msg);
    if (!auth && code !== 429) console.error("[home]", msg);
    res.status(auth ? 401 : code).json({ ok: false, error: auth ? "Not authorized." : msg });
  };
  const val = async (p) => (await db.ref(p).once("value")).val();

  const maskName = (name) => String(name || "").trim().split(/\s+/).filter(Boolean)
    .map((w) => (w.length <= 1 ? w : w[0] + "•".repeat(Math.min(4, w.length - 1)))).join(" ");

  // Which home? home-link token, OR the phone number on file (must match exactly ONE active client),
  // OR a classic username/password portal session (Authorization header).
  async function resolveHome(req) {
    const { home, phone } = req.body || {};
    if (home) {
      const cid = await val(`homeLinks/${String(home).replace(/[.#$[\]/]/g, "")}`);
      if (!cid) throw new Error("This home link isn't valid any more. Ask FlashNet for a new one.");
      return cid;
    }
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (m && !phone) {
      const d = await admin.auth().verifyIdToken(m[1]);
      const email = String(d.email || "");
      if (!email.endsWith("@flashnet.portal")) throw new Error("auth: not a portal account");
      const user = email.split("@")[0];
      const snap = await db.ref("clients").orderByChild("portalUsername").equalTo(user).once("value");
      const hit = Object.values(snap.val() || {})[0];
      if (!hit) throw new Error("Account not linked to a client.");
      return hit.id;
    }
    const p = digits(phone);
    if (p.length < 7) throw new Error("Type the phone number FlashNet has for this home.");
    const tail = p.slice(-8);
    const clients = Object.values((await val("clients")) || {});
    const hits2 = clients.filter((c) => c && (c.status || "active") !== "archived" &&
      [c.phone, c.phone2].some((x) => digits(x).length >= 7 && digits(x).slice(-8) === tail));
    if (!hits2.length) throw new Error("We couldn't find a home with this number. Use your home link, or call FlashNet.");
    if (hits2.length > 1) throw new Error("More than one home uses this number — please use your home link instead.");
    return hits2[0].id;
  }

  const devicesOf = async (cid) => Object.entries((await val(`homeDevices/${cid}`)) || {}).filter(([, d]) => d?.ok);
  const mastersOf = async (cid) => (await devicesOf(cid)).filter(([, d]) => d.role === "master");

  async function issueDevice(cid, role, deviceName, via) {
    if ((await devicesOf(cid)).length >= MAX_DEVICES) throw new Error("This home already has the maximum number of phones. Remove one first.");
    const uid = `hd_${rand(12)}`;
    await admin.auth().createUser({ uid, displayName: cleanName(deviceName) });
    await admin.auth().setCustomUserClaims(uid, { hc: cid, hr: role });
    await db.ref(`homeDevices/${cid}/${uid}`).set({ uid, name: cleanName(deviceName), role, ok: true, addedAt: Date.now(), via });
    return admin.auth().createCustomToken(uid, { hc: cid, hr: role });
  }

  // Signed-in home phone (custom-token user). Returns { uid, cid, role }.
  async function requireDevice(req, { master = false } = {}) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) throw new Error("auth: missing token");
    const d = await admin.auth().verifyIdToken(m[1]);
    const cid = d.hc;
    if (!cid) throw new Error("auth: not a home phone");
    const dev = await val(`homeDevices/${cid}/${d.uid}`);
    if (!dev?.ok) throw new Error("auth: this phone was removed");
    if (master && dev.role !== "master") throw new Error("Only a master phone can do this.");
    return { uid: d.uid, cid, role: dev.role, name: dev.name };
  }

  // ---------- public: what does this link / number open? ----------
  app.post("/home/lookup", async (req, res) => {
    try {
      if (limited(req, "lookup", 30, 10 * MIN)) return fail(res, "Too many tries — wait a few minutes.", 429);
      const cid = await resolveHome(req);
      const c = (await val(`clients/${cid}`)) || {};
      ok(res, { label: maskName(c.name), hasMaster: (await mastersOf(cid)).length > 0 });
    } catch (e) { fail(res, e); }
  });

  // ---------- public: ask to join (master if the home has none, else family) ----------
  app.post("/home/request", async (req, res) => {
    try {
      if (limited(req, "request", 10, 30 * MIN)) return fail(res, "Too many requests — wait a little and try again.", 429);
      const cid = await resolveHome(req);
      const now = Date.now();
      const pending = Object.values((await val(`homeRequests/${cid}`)) || {})
        .filter((r) => ["pending", "code"].includes(r?.status) && now - Number(r.createdAt) < MASTER_REQ_TTL);
      if (pending.length >= MAX_PENDING) throw new Error("This home already has several requests waiting. Try again later.");
      const hasMaster = (await mastersOf(cid)).length > 0;
      const id = `hr_${rand(9)}`;
      const secret = rand(24);
      const r = {
        id, clientId: cid, kind: hasMaster ? "member" : "first-master", role: hasMaster ? "member" : "master",
        deviceName: cleanName(req.body?.deviceName), status: "pending", createdAt: now,
        lang: req.body?.lang === "ar" ? "ar" : "en",
      };
      await db.ref(`homeSecrets/${id}`).set({ clientId: cid, secretHash: sha(id + secret), tries: 0 });
      await db.ref(`homeRequests/${cid}/${id}`).set(r);
      ok(res, { reqId: id, secret, role: r.role, kind: r.kind });
    } catch (e) { fail(res, e); }
  });

  // ---------- public: the waiting phone polls; with a code it can finish a master request ----------
  app.post("/home/status", async (req, res) => {
    try {
      if (limited(req, "status", 120, 10 * MIN)) return fail(res, "Slow down — try again in a minute.", 429);
      const { reqId, secret, code } = req.body || {};
      const sec = reqId && (await val(`homeSecrets/${String(reqId).replace(/[.#$[\]/]/g, "")}`));
      if (!sec || sec.secretHash !== sha(reqId + String(secret || ""))) throw new Error("Request not found.");
      const cid = sec.clientId;
      const r = await val(`homeRequests/${cid}/${reqId}`);
      if (!r) throw new Error("Request not found.");
      const now = Date.now();
      const ttl = r.role === "member" ? MEMBER_REQ_TTL : MASTER_REQ_TTL;
      if (["pending", "code"].includes(r.status) && now - Number(r.createdAt) > ttl) {
        await db.ref(`homeRequests/${cid}/${reqId}`).update({ status: "expired", decidedAt: now });
        return ok(res, { status: "expired" });
      }
      if (r.status === "declined" || r.status === "expired" || r.status === "done") return ok(res, { status: r.status });

      if (r.role === "member") {
        if (r.status !== "approved") return ok(res, { status: "pending" });
        const token = await issueDevice(cid, "member", r.deviceName, `approved by ${r.decidedByName || "master"}`);
        await db.ref(`homeRequests/${cid}/${reqId}`).update({ status: "done", doneAt: now });
        await db.ref(`homeSecrets/${reqId}`).remove();
        return ok(res, { status: "done", token });
      }

      // first master: needs the manager's code
      if (!code) return ok(res, { status: r.status }); // "pending" (no code yet) or "code" (code issued)
      if (r.status !== "code" || !sec.codeHash) throw new Error("FlashNet hasn't generated your code yet.");
      if (now > Number(sec.codeExp || 0)) throw new Error("This code expired. Ask FlashNet for a new one.");
      if (sec.codeHash !== sha(reqId + digits(code))) {
        const tries = Number(sec.tries || 0) + 1;
        await db.ref(`homeSecrets/${reqId}/tries`).set(tries);
        if (tries >= MAX_TRIES) {
          await db.ref(`homeRequests/${cid}/${reqId}`).update({ status: "declined", decidedAt: now, reason: "too many wrong codes" });
          throw new Error("Too many wrong codes — request cancelled. Ask FlashNet again.");
        }
        throw new Error(`Wrong code — ${MAX_TRIES - tries} tries left.`);
      }
      const token = await issueDevice(cid, "master", r.deviceName, "FlashNet code");
      await db.ref(`homeRequests/${cid}/${reqId}`).update({ status: "done", doneAt: now });
      await db.ref(`homeSecrets/${reqId}`).remove();
      ok(res, { status: "done", token });
    } catch (e) { fail(res, e); }
  });

  // ---------- home phones ----------
  app.post("/home/device", async (req, res) => {
    try {
      const { action, reqId, approve, uid, code } = req.body || {};
      const now = Date.now();

      if (action === "approve") { // master: family request → approve / decline (no code)
        const me = await requireDevice(req, { master: true });
        const r = await val(`homeRequests/${me.cid}/${reqId}`);
        if (!r || r.role !== "member" || r.status !== "pending") throw new Error("This request is no longer waiting.");
        await db.ref(`homeRequests/${me.cid}/${reqId}`).update({ status: approve ? "approved" : "declined", decidedAt: now, decidedBy: me.uid, decidedByName: me.name });
        return ok(res);
      }
      if (action === "remove") { // master: kick a phone
        const me = await requireDevice(req, { master: true });
        if (!uid || uid === me.uid) throw new Error("To remove this phone, use Sign out.");
        const d = await val(`homeDevices/${me.cid}/${uid}`);
        if (!d) throw new Error("Phone not found.");
        await db.ref(`homeDevices/${me.cid}/${uid}`).remove();
        try { await admin.auth().deleteUser(uid); } catch { /* already gone */ }
        return ok(res);
      }
      if (action === "leave") { // any phone: sign this phone out of the home for good
        const me = await requireDevice(req);
        const masters = await mastersOf(me.cid);
        if (me.role === "master" && masters.length === 1 && (await devicesOf(me.cid)).length > 1)
          throw new Error("You're the only master. Make another phone master first, or remove the other phones.");
        await db.ref(`homeDevices/${me.cid}/${me.uid}`).remove();
        try { await admin.auth().deleteUser(me.uid); } catch { /* ignore */ }
        return ok(res);
      }
      if (action === "ask-master") { // member: ask to become an extra master
        const me = await requireDevice(req);
        if (me.role === "master") throw new Error("This phone is already a master.");
        const open = Object.values((await val(`homeRequests/${me.cid}`)) || {})
          .find((r) => r?.kind === "extra-master" && r.fromUid === me.uid && ["pending", "code"].includes(r.status) && now - Number(r.createdAt) < MASTER_REQ_TTL);
        if (open) return ok(res, { reqId: open.id });
        const id = `hr_${rand(9)}`;
        await db.ref(`homeSecrets/${id}`).set({ clientId: me.cid, tries: 0 });
        await db.ref(`homeRequests/${me.cid}/${id}`).set({ id, clientId: me.cid, kind: "extra-master", role: "master", fromUid: me.uid, deviceName: me.name, status: "pending", createdAt: now });
        return ok(res, { reqId: id });
      }
      if (action === "master-code" || action === "decline-master") { // master: answer an extra-master request
        const me = await requireDevice(req, { master: true });
        const r = await val(`homeRequests/${me.cid}/${reqId}`);
        if (!r || r.kind !== "extra-master" || !["pending", "code"].includes(r.status)) throw new Error("This request is no longer waiting.");
        if (action === "decline-master") {
          await db.ref(`homeRequests/${me.cid}/${reqId}`).update({ status: "declined", decidedAt: now, decidedBy: me.uid, decidedByName: me.name });
          return ok(res);
        }
        const c = code6();
        await db.ref(`homeSecrets/${reqId}`).update({ codeHash: sha(reqId + c), codeExp: now + CODE_TTL, tries: 0 });
        await db.ref(`homeRequests/${me.cid}/${reqId}`).update({ status: "code", codeAt: now, decidedBy: me.uid, decidedByName: me.name });
        return ok(res, { code: c });
      }
      if (action === "enter-master-code") { // member: type the code a master gave you → become master
        const me = await requireDevice(req);
        const r = await val(`homeRequests/${me.cid}/${reqId}`);
        const sec = await val(`homeSecrets/${reqId}`);
        if (!r || r.fromUid !== me.uid || r.status !== "code" || !sec?.codeHash) throw new Error("No code has been generated for you yet.");
        if (now > Number(sec.codeExp || 0)) throw new Error("This code expired. Ask the master for a new one.");
        if (sec.codeHash !== sha(reqId + digits(code))) {
          const tries = Number(sec.tries || 0) + 1;
          await db.ref(`homeSecrets/${reqId}/tries`).set(tries);
          if (tries >= MAX_TRIES) {
            await db.ref(`homeRequests/${me.cid}/${reqId}`).update({ status: "declined", decidedAt: now, reason: "too many wrong codes" });
            throw new Error("Too many wrong codes — request cancelled.");
          }
          throw new Error(`Wrong code — ${MAX_TRIES - tries} tries left.`);
        }
        await admin.auth().setCustomUserClaims(me.uid, { hc: me.cid, hr: "master" });
        await db.ref(`homeDevices/${me.cid}/${me.uid}`).update({ role: "master", masterAt: now });
        await db.ref(`homeRequests/${me.cid}/${reqId}`).update({ status: "done", doneAt: now });
        await db.ref(`homeSecrets/${reqId}`).remove();
        return ok(res);
      }
      throw new Error("Unknown action.");
    } catch (e) { fail(res, e); }
  });

  // ---------- managers ----------
  app.post("/home/manager", async (req, res) => {
    try {
      const mgr = await requireRealManager(req);
      const byName = mgr.name || String(mgr.email || "").split("@")[0] || "manager";
      const { action, clientId, reqId, uid } = req.body || {};
      const cid = String(clientId || "").replace(/[.#$[\]/]/g, "");
      if (!cid || !(await val(`clients/${cid}/id`))) throw new Error("Client not found.");
      const now = Date.now();

      if (action === "link") { // create (or return) this home's link token
        let meta = await val(`homeMeta/${cid}`);
        if (!meta?.token || req.body?.renew) {
          if (meta?.token) await db.ref(`homeLinks/${meta.token}`).remove();
          meta = { token: rand(12), createdAt: now, by: byName };
          await db.ref(`homeLinks/${meta.token}`).set(cid);
          await db.ref(`homeMeta/${cid}`).set(meta);
        }
        return ok(res, { token: meta.token });
      }
      if (action === "code" || action === "decline") { // first-master request
        const r = await val(`homeRequests/${cid}/${reqId}`);
        if (!r || r.kind !== "first-master" || !["pending", "code"].includes(r.status)) throw new Error("This request is no longer waiting.");
        if (action === "decline") {
          await db.ref(`homeRequests/${cid}/${reqId}`).update({ status: "declined", decidedAt: now, decidedByName: byName });
          return ok(res);
        }
        const c = code6();
        await db.ref(`homeSecrets/${reqId}`).update({ codeHash: sha(reqId + c), codeExp: now + CODE_TTL, tries: 0 });
        await db.ref(`homeRequests/${cid}/${reqId}`).update({ status: "code", codeAt: now, decidedByName: byName });
        return ok(res, { code: c });
      }
      if (action === "remove") {
        await db.ref(`homeDevices/${cid}/${uid}`).remove();
        try { await admin.auth().deleteUser(String(uid)); } catch { /* ignore */ }
        return ok(res);
      }
      throw new Error("Unknown action.");
    } catch (e) { fail(res, e); }
  });
}
