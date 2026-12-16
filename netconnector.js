// Network connector accounts (RB5009 "FlashNet-Connector" and any future site connector).
//
// Each connector is its OWN Firebase Auth user — never a service account:
//   uid   "net_<slug>"                 (the "net_" prefix is excluded from every existing app rule)
//   email "<emailName>@flashnet.connector"
//   custom claims { netConnector: true, cid: <uid> }
// Registry (robot writes; managers read; managers may flip `enabled`):
//   netConnectors/{uid} = { uid, name, email, enabled, validAfter, createdAt, createdBy, passwordSetAt, updatedAt, updatedBy }
// The database rules only let a connector write under net/... for its own uid, only while
// netConnectors/{uid}.enabled === true (the kill switch), and only with a session that signed in
// at or after validAfter (stamped on create / reset / disable / enable → old sessions die).
//
// Provisioning order (so no token can ever exist without the claim):
//   create user DISABLED → set claims → write registry → enable user → verify → return password ONCE.
// The password is never stored in the database and never logged.
//
// POST /net/connector   Authorization: Bearer <manager ID token>
//   { action: "create", slug?: "rb5009_boussi", emailName?: "rb5009", name?: "RB5009 Boussi" } → { uid, email, password }
//   { action: "reset",   uid }  → { uid, email, password }   (new password, refresh tokens revoked)
//   { action: "disable", uid }  → kill switch off + account disabled + refresh tokens revoked
//   { action: "enable",  uid }  → account enabled + kill switch on (connector must sign in again)

import crypto from "node:crypto";

export const CONNECTOR_DOMAIN = "flashnet.connector";
const SLUG_RE = /^[a-z0-9][a-z0-9_]{2,39}$/;
const EMAIL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const newPassword = () => crypto.randomBytes(30).toString("base64url"); // 40 chars, ~240 bits
// Sessions that signed in before this moment are refused by the rules (auth.token.auth_time check),
// whatever Firebase does with old refresh tokens. Seconds resolution, like auth_time.
const epochNow = () => Math.floor(Date.now() / 1000) * 1000;
const cleanName = (s) => String(s || "").replace(/[<>]/g, "").trim().slice(0, 60);

export function makeNetConnectorActions({ admin, db }) {
  const auth = admin.auth();
  const regRef = (uid) => db.ref(`netConnectors/${uid}`);
  const claimsFor = (uid) => ({ netConnector: true, cid: uid });
  const exists = async (fn) => { try { await fn(); return true; } catch (e) { if (e?.code === "auth/user-not-found") return false; throw e; } };

  async function loadRegistered(uid) {
    const id = String(uid || "");
    if (!/^net_/.test(id) || /[.#$[\]/]/.test(id)) throw new Error("Unknown connector.");
    const reg = (await regRef(id).once("value")).val();
    if (!reg || reg.uid !== id) throw new Error("Unknown connector.");
    return reg;
  }

  async function verify(uid) {
    const u = await auth.getUser(uid);
    const c = u.customClaims || {};
    if (c.netConnector !== true || c.cid !== uid) throw new Error("Connector claims missing after provisioning.");
    return u;
  }

  async function create({ slug = "rb5009_boussi", emailName = "rb5009", name = "RB5009 Boussi" } = {}, byName = "manager") {
    slug = String(slug).trim().toLowerCase();
    emailName = String(emailName).trim().toLowerCase();
    if (!SLUG_RE.test(slug)) throw new Error("Connector id: 3–40 lowercase letters, digits or _.");
    if (!EMAIL_NAME_RE.test(emailName)) throw new Error("Email name: 2–40 lowercase letters, digits or -.");
    const uid = `net_${slug}`;
    const email = `${emailName}@${CONNECTOR_DOMAIN}`;
    const label = cleanName(name) || uid;
    if (await exists(() => auth.getUser(uid))) throw new Error("A connector with this id already exists.");
    if (await exists(() => auth.getUserByEmail(email))) throw new Error("This connector email is already in use.");
    if ((await regRef(uid).once("value")).exists()) throw new Error("A connector with this id is already registered.");

    const password = newPassword();
    const now = Date.now();
    try {
      await auth.createUser({ uid, email, password, displayName: label, disabled: true, emailVerified: false });
      await auth.setCustomUserClaims(uid, claimsFor(uid));
      await regRef(uid).set({ uid, name: label, email, enabled: true, createdAt: now, createdBy: byName, passwordSetAt: now, validAfter: epochNow() });
      await db.ref(`net/connectors/${uid}/config`).set({ scanIntervalSec: 300, heartbeatSec: 60, paused: false });
      await auth.updateUser(uid, { disabled: false });
      await verify(uid);
    } catch (e) { // roll back so a half-made connector can never sign in
      try { await auth.deleteUser(uid); } catch { /* ignore */ }
      try { await regRef(uid).remove(); } catch { /* ignore */ }
      try { await db.ref(`net/connectors/${uid}/config`).remove(); } catch { /* ignore */ }
      throw e;
    }
    return { uid, email, password };
  }

  async function reset({ uid } = {}, byName = "manager") {
    const reg = await loadRegistered(uid);
    const password = newPassword();
    await auth.setCustomUserClaims(reg.uid, claimsFor(reg.uid));
    await auth.updateUser(reg.uid, { password });
    await auth.revokeRefreshTokens(reg.uid);
    const now = Date.now();
    await regRef(reg.uid).update({ passwordSetAt: now, validAfter: epochNow(), updatedAt: now, updatedBy: byName });
    await verify(reg.uid);
    return { uid: reg.uid, email: reg.email, password };
  }

  async function disable({ uid } = {}, byName = "manager") {
    const reg = await loadRegistered(uid);
    const now = Date.now();
    await regRef(reg.uid).update({ enabled: false, validAfter: epochNow(), updatedAt: now, updatedBy: byName }); // rules cut it off first
    await auth.updateUser(reg.uid, { disabled: true });
    await auth.revokeRefreshTokens(reg.uid);
    return { uid: reg.uid, enabled: false };
  }

  async function enable({ uid } = {}, byName = "manager") {
    const reg = await loadRegistered(uid);
    await auth.setCustomUserClaims(reg.uid, claimsFor(reg.uid));
    await auth.updateUser(reg.uid, { disabled: false });
    await verify(reg.uid);
    const now = Date.now();
    await regRef(reg.uid).update({ enabled: true, validAfter: epochNow(), updatedAt: now, updatedBy: byName }); // old sessions stay dead
    return { uid: reg.uid, enabled: true };
  }

  return { create, reset, disable, enable };
}

export function registerNetConnectorRoutes(app, { admin, db, requireRealManager }) {
  const actions = makeNetConnectorActions({ admin, db });
  app.post("/net/connector", async (req, res) => {
    try {
      const mgr = await requireRealManager(req);
      const byName = mgr.name || String(mgr.email || "").split("@")[0] || "manager";
      const { action, ...body } = req.body || {};
      if (!["create", "reset", "disable", "enable"].includes(action)) throw new Error("Unknown action.");
      const out = await actions[action](body, byName);
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, ...out });
    } catch (e) {
      const msg = String(e?.message || e);
      const isAuth = /^auth:/.test(msg) || /id token|idtoken/i.test(msg);
      if (!isAuth) console.error("[net/connector]", msg.slice(0, 200)); // never logs passwords
      res.status(isAuth ? 401 : 400).json({ ok: false, error: isAuth ? "Not authorized." : msg });
    }
  });
}
