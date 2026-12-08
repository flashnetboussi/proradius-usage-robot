// One-off, READ-ONLY probe: reads the panel's own front-end code (after login) to learn the
// exact request the "Reset MAC" menu sends. Prints code snippets only — no secrets, no user data.
const base = "https://hsi.sodetel.net.lb";
const UA = "Mozilla/5.0 (probe)";
const r = await fetch(base + "/api/token/", {
  method: "POST",
  headers: { "Content-Type": "application/json", "User-Agent": UA },
  body: JSON.stringify({ username: process.env.U, password: process.env.P }),
});
const setc = r.headers.getSetCookie();
console.log("login status", r.status, "cookie names:", setc.map((c) => c.split("=")[0]));
const cookie = setc.map((c) => c.split(";")[0]).join("; ");
const access = (await r.json().catch(() => ({}))).access;

const chunks = new Set();
for (const p of ["/users", "/users/edit/X1"]) {
  for (const hdr of [{}, { RSC: "1" }]) {
    const res = await fetch(base + p, { redirect: "manual", headers: { Cookie: cookie, "User-Agent": UA, ...hdr } });
    const txt = await res.text();
    const found = txt.match(/static\/chunks\/[A-Za-z0-9_\-]+\.js/g) || [];
    found.forEach((c) => chunks.add(c));
    console.log(p, JSON.stringify(hdr), res.status, res.headers.get("location") || "", "chunks:", found.length);
  }
}
console.log("total chunks", chunks.size);
const seen = new Set();
const show = (name, s, needle, before, after, max) => {
  let i = -1, n = 0;
  while ((i = s.indexOf(needle, i + 1)) !== -1 && n < max) {
    const key = needle + s.slice(i - 50, i + 50);
    if (seen.has(key)) continue;
    seen.add(key); n++;
    console.log(`\n=== ${name} :: ${needle} @${i}\n` + s.slice(Math.max(0, i - before), i + after));
  }
};
for (const c of chunks) {
  const s = await (await fetch(base + "/_next/" + c, { headers: { "User-Agent": UA } })).text();
  const name = c.split("/").pop();
  if (!/performAction|checkAction|RESET_MAC|resetmac/.test(s)) continue;
  show(name, s, "case N.p.RENEW:n=", 100, 2600, 2);
  show(name, s, "case N.p.RESET_MAC", 300, 500, 4);
  show(name, s, "queryKey:[e,t],queryFn:w.f.checkAction", 200, 200, 3);
  show(name, s, "eM(N.p.RESET_MAC", 0, 0, 0);
  for (const needle of ["=eM(", "=P(", "P(t,", "eM(t,"]) show(name, s, needle, 300, 500, 4);
}
// The user "info" endpoint shape (keys only), so we know the MAC field name.
if (access) {
  const u = await fetch(base + "/api/users?pageIndex=1&pageSize=1&usersFilter=my&status=0", { headers: { Authorization: "Bearer " + access, "User-Agent": UA } });
  const j = await u.json().catch(() => ({}));
  console.log("\nuser list row keys:", Object.keys(j?.body?.data?.[0] || {}).join(","));
}
