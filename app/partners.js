// chalo app — Partner cafés: deals, ticket check at the counter, café panel, counter QR, admin.
// Mounted from app/routes.js before plans.js (plans.js asks this module which spots have deals).
const crypto = require("crypto");
const QRCode = require("./vendor/QRCode");
const QRLevel = require("./vendor/QRCode/QRErrorCorrectLevel");
const { AREAS, SPOTS, makeCode, fmtWhen } = require("./plans");

const PARTNER_COOKIE = "chalo_partner";
const SPOT_BY_ID = new Map(SPOTS.map((x) => [x.id, x]));
// A ticket can be used from 3 hours before the plan's time until 8 hours after it
const BEFORE_MS = 3 * 3600e3;
const AFTER_MS = 8 * 3600e3;

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
}
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// "2026-12-13T17:30" (Pakistan time) → milliseconds
function pktMs(at) {
  return Date.parse(String(at) + ":00+05:00");
}
function pktDay(ms) {
  return new Date(ms + 5 * 3600e3).toISOString().slice(0, 10);
}

// A QR code as an SVG (dark squares on white)
function qrSvg(text, size = 240, fg = "#111014") {
  const q = new QRCode(-1, QRLevel.M);
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  const quiet = 2;
  let path = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (q.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
  }
  const dim = n + quiet * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${path}" fill="${fg}"/></svg>`;
}

function parseCookies(header) {
  const out = {};
  String(header || "").split(";").forEach((part) => {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}
function isHttps(req) {
  return req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

const PIN_PATH = "M12 2C7.6 2 4 5.4 4 9.7c0 5.6 7 11.6 7.3 11.9.4.3.9.3 1.3 0C13 21.3 20 15.3 20 9.7 20 5.4 16.4 2 12 2z";
function page(title, body, opts = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Poppins:wght@700;800;900&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{--pur:#7C3AED;--lime:#D4FF3A;--ink:#111014;--cream:#FAF7F2;--muted:#6b6577;--line:#e7e1d6;--red:#d92d4a;--green:#15803d}
*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,sans-serif;color:var(--ink);background:${opts.bg || "var(--cream)"};-webkit-font-smoothing:antialiased}
.wrap{max-width:${opts.wide ? 980 : 520}px;margin:0 auto;padding:22px 18px 48px}
h1,h2,h3{font-family:Poppins,sans-serif;letter-spacing:-.02em;margin:0}h1{font-size:28px;font-weight:900}h2{font-size:19px;font-weight:800}
.logo{font:900 26px Poppins;letter-spacing:-.04em;display:inline-flex;align-items:center;gap:2px;color:inherit;text-decoration:none}
.card{background:#fff;border:2px solid var(--ink);border-radius:18px;padding:18px;margin-top:16px;box-shadow:4px 4px 0 var(--ink)}
.muted{color:var(--muted)}.small{font-size:13px}
label{display:block;font-weight:700;font-size:14px;margin:12px 0 6px}
input,select{width:100%;font:500 16px Inter;padding:12px 14px;border:2px solid var(--ink);border-radius:12px;background:#fff}
.btn{display:inline-block;border:2px solid var(--ink);border-radius:14px;padding:13px 18px;font:800 16px Poppins;cursor:pointer;text-decoration:none;color:var(--ink);background:var(--lime);text-align:center}
.btn.ink{background:var(--ink);color:var(--lime)}.btn.ghost{background:#fff}.btn.block{display:block;width:100%}
.btn:disabled{opacity:.5;cursor:default}
.deal{display:inline-block;background:var(--lime);border:2px solid var(--ink);border-radius:99px;padding:4px 12px;font:800 14px Poppins}
.stats{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-top:12px}
.stat{background:var(--cream);border-radius:14px;padding:12px}.stat b{display:block;font:900 26px Poppins}.stat span{font-size:13px;color:var(--muted)}
.ok{background:#e9fbe3;border:2px solid var(--green);border-radius:14px;padding:14px;margin-top:12px}
.bad{background:#fde8ec;border:2px solid var(--red);border-radius:14px;padding:14px;margin-top:12px}
.warn{background:#fff6d6;border:2px solid #b7791f;border-radius:14px;padding:14px;margin-top:12px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.code{font:900 30px Poppins;letter-spacing:.16em;text-transform:uppercase}
.row{display:flex;gap:10px;align-items:center}.row>*{flex:1}
</style></head><body><div class="wrap">${body}</div></body></html>`;
}
function logo(color = "#111014", pin = "#7C3AED") {
  return `<span class="logo" style="color:${color}">chalo<svg width="22" height="30" viewBox="0 0 24 24" aria-hidden="true"><path d="${PIN_PATH}" fill="${pin}"/><text x="12" y="13.2" text-anchor="middle" font-family="Poppins" font-weight="900" font-size="11" fill="${color === "#111014" ? "#fff" : "#111014"}">?</text></svg></span>`;
}

async function mountPartners(app, pool, opts = {}) {
  const { currentUser, wrap } = opts;
  const now = opts.now || (() => Date.now());
  const appPublic = () => (opts.appPublic != null ? opts.appPublic : process.env.APP_PUBLIC === "1");

  await pool.query(`CREATE TABLE IF NOT EXISTS partners (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(60) NOT NULL,
    area VARCHAR(60) NOT NULL DEFAULT '',
    city VARCHAR(40) NOT NULL DEFAULT 'Islamabad',
    bucket VARCHAR(40) NOT NULL DEFAULT '',
    maps_url VARCHAR(400) NOT NULL DEFAULT '',
    spot_ref VARCHAR(12) NOT NULL DEFAULT '',
    offer VARCHAR(60) NOT NULL,
    discount_pct TINYINT NULL,
    min_group TINYINT NOT NULL DEFAULT 3,
    terms VARCHAR(120) NOT NULL DEFAULT '',
    active TINYINT(1) NOT NULL DEFAULT 1,
    panel_token CHAR(32) NOT NULL UNIQUE,
    counter_code VARCHAR(10) NOT NULL UNIQUE,
    counter_scans INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS partner_visits (
    id INT AUTO_INCREMENT PRIMARY KEY,
    partner_id INT NOT NULL,
    plan_id INT NOT NULL,
    people INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_visit (partner_id, plan_id),
    INDEX idx_visits_partner (partner_id, created_at)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  // Active partners, kept in memory so the app can mark spots quickly
  let all = [];
  async function reload() {
    const [rows] = await pool.query("SELECT * FROM partners ORDER BY id");
    all = rows;
  }
  await reload();
  const active = () => all.filter((p) => p.active);
  const refOf = (p) => p.spot_ref || "p" + p.id;
  const dealOf = (p) => ({ partnerId: p.id, offer: p.offer, pct: p.discount_pct || null, minGroup: p.min_group, terms: p.terms });

  // The partner for a spot reference ("s12" from the spots list, or "p3" for a partner added by hand)
  function byRef(ref) {
    if (!ref) return null;
    return active().find((p) => refOf(p) === ref) || null;
  }
  // Spots list entries: list spots get their deal; partners not on the list are added
  function spotEntries(base) {
    const out = base.map((s) => {
      const p = byRef(s.id);
      return p ? Object.assign({}, s, { deal: dealOf(p) }) : s;
    });
    active().filter((p) => !p.spot_ref).forEach((p) => {
      out.push({ id: "p" + p.id, name: p.name, area: p.area, city: p.city, bucket: p.bucket, budget: "", vibes: [], deal: dealOf(p) });
    });
    return out;
  }
  // For adding a partner spot to a plan by id "p3"
  function spotById(id) {
    const m = /^p(\d+)$/.exec(String(id || ""));
    if (!m) return null;
    const p = active().find((x) => x.id === Number(m[1]));
    return p ? { id: "p" + p.id, name: p.name, area: p.area || p.city, maps: p.maps_url || mapsFor(p) } : null;
  }
  function mapsFor(p) {
    return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent([p.name, p.area, p.city].filter(Boolean).join(" "));
  }
  function dealsList() {
    return active().map((p) => {
      const s = p.spot_ref ? SPOT_BY_ID.get(p.spot_ref) : null;
      return {
        ref: refOf(p), name: p.name, area: p.area || (s && s.area) || "", city: p.city, bucket: p.bucket || (s && s.bucket) || "",
        offer: p.offer, pct: p.discount_pct || null, minGroup: p.min_group, terms: p.terms, maps: p.maps_url || (s && s.maps) || mapsFor(p),
      };
    });
  }

  // ---------- in the app ----------
  app.get("/api/partners", (req, res) => res.json({ deals: dealsList() }));

  // ---------- counter QR (walk-ins) ----------
  app.get(
    "/c/:code",
    wrap(async (req, res) => {
      const code = String(req.params.code || "").toLowerCase();
      const p = active().find((x) => x.counter_code === code);
      if (!p) return res.status(404).send(page("chalo", `${logo()}<div class="card"><h2>Yeh QR ab active nahi hai</h2><p class="muted">getchalo.pk pe chalo ke baare mein jaano.</p><a class="btn block" href="/">getchalo.pk</a></div>`));
      await pool.query("UPDATE partners SET counter_scans = counter_scans + 1 WHERE id = ?", [p.id]);
      p.counter_scans = Number(p.counter_scans || 0) + 1;
      const ref = refOf(p);
      const planBtn = `<a class="btn ${appPublic() ? "block" : "ghost block"}" href="/app/?spot=${encodeURIComponent(ref)}" style="margin-top:10px">Yahan plan banao 📍</a>`;
      const waitBtn = `<a class="btn ${appPublic() ? "ghost block" : "block"}" href="/?from=cafe-${esc(p.counter_code)}" style="margin-top:10px">Waitlist join karo 🎟️</a>`;
      res.setHeader("Cache-Control", "no-store");
      res.send(page("chalo × " + p.name, `
${logo("#fff", "#D4FF3A")}
<p style="color:#D4FF3A;font:800 13px Poppins;letter-spacing:.16em;margin:22px 0 6px">CHALO PARTNER</p>
<h1 style="color:#fff;font-size:34px;line-height:1.05">Welcome to<br>${esc(p.name)}! 👋</h1>
<div class="card" style="margin-top:18px">
  <span class="deal">🎁 ${esc(p.offer)}</span>
  <p style="margin:12px 0 0;font-weight:600">Doston ke saath (${p.min_group}+ log) chalo pe plan banao, aur yahan ${esc(p.offer)} pao.</p>
  ${p.terms ? `<p class="muted small" style="margin:6px 0 0">${esc(p.terms)}</p>` : ""}
  ${appPublic() ? planBtn + waitBtn : waitBtn + planBtn}
  <p class="muted small" style="margin:12px 0 0">Plan pakka ho jaye to ticket ka code counter pe dikhao.</p>
</div>
<p style="color:#fff;opacity:.8;font-size:14px;margin-top:18px">chalo: doston ke plans jo sach mein hote hain. Vote karo, plan pakka karo, bill split karo.</p>`, { bg: "#7C3AED" }));
    })
  );

  // ---------- café panel ----------
  async function partnerFromReq(req) {
    const token = parseCookies(req.headers.cookie)[PARTNER_COOKIE];
    if (!token || !/^[a-f0-9]{32}$/.test(token)) return null;
    const p = all.find((x) => x.panel_token === token);
    return p && p.active ? p : null;
  }

  app.get(
    "/partner/:token([a-f0-9]{32})",
    wrap(async (req, res) => {
      const p = all.find((x) => x.panel_token === req.params.token && x.active);
      if (!p) return res.status(404).send(page("chalo partner", `${logo()}<div class="card"><h2>Yeh link kaam nahi kar raha</h2><p class="muted">chalo team se naya link mangwayein: support@getchalo.pk</p></div>`));
      const parts = [`${PARTNER_COOKIE}=${p.panel_token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${180 * 86400}`];
      if (isHttps(req)) parts.push("Secure");
      res.setHeader("Set-Cookie", parts.join("; "));
      res.redirect("/partner");
    })
  );

  async function refsFor(p) {
    const refs = [refOf(p)];
    if (p.spot_ref && refs[0] !== "p" + p.id) refs.push("p" + p.id);
    return refs;
  }

  async function stats(p) {
    const refs = await refsFor(p);
    const marks = refs.map(() => "?").join(",");
    const today = pktDay(now());
    const monthStart = today.slice(0, 8) + "01";
    const [visits] = await pool.query(
      `SELECT v.people, v.created_at, pl.title FROM partner_visits v JOIN plans pl ON pl.id = v.plan_id
       WHERE v.partner_id = ? ORDER BY v.id DESC`, [p.id]);
    const day = (r) => pktDay(new Date(r.created_at).getTime());
    const weekAgo = pktDay(now() - 6 * 86400e3);
    const sum = (rows) => rows.reduce((a, r) => a + Number(r.people || 0), 0);
    const todayRows = visits.filter((r) => day(r) === today);
    const weekRows = visits.filter((r) => day(r) >= weekAgo);
    const monthRows = visits.filter((r) => day(r) >= monthStart);
    const [[sug]] = await pool.query(`SELECT COUNT(DISTINCT plan_id) AS n FROM plan_spots WHERE spot_ref IN (${marks})`, refs);
    const [[picked]] = await pool.query(
      `SELECT COUNT(*) AS n FROM plans pl JOIN plan_spots s ON s.id = pl.final_spot_id WHERE pl.status = 'locked' AND s.spot_ref IN (${marks})`, refs);
    return {
      today: { groups: todayRows.length, people: sum(todayRows) },
      week: { groups: weekRows.length, people: sum(weekRows) },
      month: { groups: monthRows.length, people: sum(monthRows) },
      total: { groups: visits.length, people: sum(visits) },
      suggested: Number(sug && sug.n) || 0,
      picked: Number(picked && picked.n) || 0,
      scans: p.counter_scans,
      recent: visits.slice(0, 15).map((r) => ({ people: r.people, at: new Date(r.created_at).toISOString() })),
    };
  }

  // Looks up a ticket code for this café and says whether the deal applies
  async function checkTicket(p, code) {
    code = cleanText(code, 12).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (code.length < 4) return { ok: false, error: "Ticket ka code likho (6 letters/numbers)" };
    const [[plan]] = await pool.query("SELECT * FROM plans WHERE code = ? LIMIT 1", [code]);
    if (!plan) return { ok: false, error: "Yeh code nahi mila. Customer se dobara poochein." };
    if (plan.status !== "locked") return { ok: false, error: "Yeh plan abhi pakka nahi hua. Deal sirf pakka plans pe hai." };
    const [[spot]] = await pool.query("SELECT spot_ref, name FROM plan_spots WHERE id = ?", [plan.final_spot_id || 0]);
    const refs = await refsFor(p);
    if (!spot || !refs.includes(spot.spot_ref)) return { ok: false, error: `Yeh plan ${spot ? spot.name : "kisi aur jagah"} ka hai, ${p.name} ka nahi.` };
    const [[t]] = await pool.query("SELECT starts_at FROM plan_times WHERE id = ?", [plan.final_time_id || 0]);
    const [members] = await pool.query("SELECT rsvp FROM plan_members WHERE plan_id = ?", [plan.id]);
    const yes = members.filter((m) => m.rsvp === "yes").length;
    const going = yes || members.length;
    const [[visit]] = await pool.query("SELECT people, created_at FROM partner_visits WHERE partner_id = ? AND plan_id = ?", [p.id, plan.id]);
    const start = t ? pktMs(t.starts_at) : NaN;
    const n = now();
    let timing = "now";
    if (!isNaN(start) && n < start - BEFORE_MS) timing = "early";
    else if (!isNaN(start) && n > start + AFTER_MS) timing = "late";
    return {
      ok: true,
      plan: { code: plan.code, title: plan.title, when: t ? fmtWhen(t.starts_at) : "", going, members: members.length },
      offer: p.offer, minGroup: p.min_group, terms: p.terms,
      timing,
      used: visit ? { people: visit.people, at: new Date(visit.created_at).toISOString() } : null,
      canConfirm: !visit && timing === "now",
    };
  }

  app.post(
    "/api/partner/check",
    wrap(async (req, res) => {
      const p = await partnerFromReq(req);
      if (!p) return res.status(401).json({ error: "Panel link dobara kholein" });
      const r = await checkTicket(p, (req.body || {}).code);
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json(r);
    })
  );

  app.post(
    "/api/partner/visit",
    wrap(async (req, res) => {
      const p = await partnerFromReq(req);
      if (!p) return res.status(401).json({ error: "Panel link dobara kholein" });
      const b = req.body || {};
      const r = await checkTicket(p, b.code);
      if (!r.ok) return res.status(400).json({ error: r.error });
      if (r.used) return res.status(409).json({ error: "Yeh ticket pehle hi use ho chuka hai." });
      if (r.timing !== "now") return res.status(400).json({ error: r.timing === "early" ? "Plan ka time abhi nahi aaya." : "Is plan ka time guzar chuka hai." });
      const people = Math.floor(Number(b.people));
      if (!Number.isInteger(people) || people < 1 || people > 50) return res.status(400).json({ error: "Kitne log aaye? Number likho." });
      if (people < p.min_group) return res.status(400).json({ error: `Deal ${p.min_group}+ logon ke group ke liye hai.` });
      const [[plan]] = await pool.query("SELECT id FROM plans WHERE code = ?", [r.plan.code]);
      try {
        await pool.query("INSERT INTO partner_visits (partner_id, plan_id, people) VALUES (?, ?, ?)", [p.id, plan.id, people]);
      } catch (e) {
        if (e && (e.code === "ER_DUP_ENTRY" || e.errno === 1062)) return res.status(409).json({ error: "Yeh ticket pehle hi use ho chuka hai." });
        throw e;
      }
      if (opts.system) await opts.system(plan.id, `🎁 ${p.name} pe chalo deal lag gayi (${people} log). Enjoy!`).catch(() => {});
      res.json({ ok: true, stats: await stats(p) });
    })
  );

  app.get(
    "/api/partner/stats",
    wrap(async (req, res) => {
      const p = await partnerFromReq(req);
      if (!p) return res.status(401).json({ error: "Panel link dobara kholein" });
      res.json({ partner: { name: p.name, offer: p.offer, minGroup: p.min_group, terms: p.terms }, stats: await stats(p) });
    })
  );

  app.get(
    "/partner",
    wrap(async (req, res) => {
      const p = await partnerFromReq(req);
      res.setHeader("Cache-Control", "no-store");
      if (!p) return res.status(401).send(page("chalo partner", `${logo()}<div class="card"><h2>Partner panel</h2><p class="muted">Apna panel link (chalo team ne bheja tha) dobara kholein. Madad: support@getchalo.pk</p></div>`));
      res.send(page("chalo × " + p.name, panelBody(p)));
    })
  );

  app.get(
    "/partner/standee",
    wrap(async (req, res) => {
      const p = await partnerFromReq(req);
      if (!p) return res.status(401).send(page("chalo partner", `${logo()}<div class="card"><h2>Panel link dobara kholein</h2></div>`));
      res.send(standee(p, req));
    })
  );

  function siteUrl(req) {
    const host = req.headers["x-forwarded-host"] || req.headers.host || "getchalo.pk";
    return (isHttps(req) ? "https://" : "http://") + host;
  }

  function standee(p, req) {
    const url = siteUrl(req) + "/c/" + p.counter_code;
    return page("chalo QR · " + p.name, `
<div style="max-width:420px;margin:0 auto;background:#7C3AED;border-radius:24px;padding:30px 26px;text-align:center;color:#fff">
  ${logo("#fff", "#D4FF3A")}
  <h1 style="color:#fff;font-size:30px;margin-top:14px;line-height:1.05">Doston ke saath aaye ho?</h1>
  <div style="margin:14px 0"><span class="deal" style="font-size:18px">🎁 ${esc(p.offer)}</span></div>
  <div style="background:#fff;border-radius:18px;padding:14px;display:inline-block">${qrSvg(url, 230)}</div>
  <p style="font:800 17px Poppins;margin:14px 0 4px">Scan karo · ${p.min_group}+ log · chalo pe plan banao</p>
  ${p.terms ? `<p style="opacity:.85;font-size:13px;margin:0">${esc(p.terms)}</p>` : ""}
  <p style="color:#D4FF3A;font:800 15px Poppins;margin:14px 0 0">getchalo.pk</p>
</div>
<p class="muted small" style="text-align:center;margin-top:18px">Print karke counter pe rakhein. <a href="javascript:print()">Print</a></p>
<style>@media print{.muted{display:none}body{background:#fff}}</style>`);
  }

  function panelBody(p) {
    return `
<div class="row" style="justify-content:space-between">${logo()}<span class="muted small" style="flex:0 0 auto">Partner panel</span></div>
<h1 style="margin-top:18px">${esc(p.name)}</h1>
<div style="margin-top:8px"><span class="deal">🎁 ${esc(p.offer)}</span> <span class="muted small">· ${p.min_group}+ log${p.terms ? " · " + esc(p.terms) : ""}</span></div>

<div class="card">
  <h2>Ticket check karein</h2>
  <p class="muted small" style="margin:6px 0 0">Customer ke chalo ticket pe 6 letters ka code hota hai. Woh yahan likhein.</p>
  <form id="checkForm" autocomplete="off">
    <label for="code">Ticket code</label>
    <input id="code" maxlength="8" placeholder="e.g. K7M2QX" style="text-transform:uppercase;font:800 22px Poppins;letter-spacing:.14em" autocapitalize="characters">
    <button class="btn ink block" style="margin-top:12px" id="checkBtn">Check karein</button>
  </form>
  <div id="result" aria-live="polite"></div>
</div>

<div class="card">
  <h2>Aap ke numbers</h2>
  <div class="stats" id="stats"><p class="muted">Load ho raha hai…</p></div>
  <p class="muted small" id="reach" style="margin:12px 0 0"></p>
</div>

<div class="card">
  <h2>Counter QR</h2>
  <p class="muted small" style="margin:6px 0 10px">Walk-in customers ke liye. Print karke counter pe rakhein.</p>
  <a class="btn ghost block" href="/partner/standee">QR standee kholein</a>
</div>
<p class="muted small" style="margin-top:18px">Madad chahiye? support@getchalo.pk</p>

<script>
(function(){
  function $(id){return document.getElementById(id)}
  function h(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
  function post(url,body){return fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),credentials:"same-origin"}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.error||"Error");return d})})}
  function drawStats(s){
    $("stats").innerHTML=[["Aaj",s.today],["Pichle 7 din",s.week],["Is mahine",s.month],["Ab tak",s.total]].map(function(x){
      return '<div class="stat"><b>'+x[1].groups+'</b><span>'+x[0]+': groups · '+x[1].people+' log</span></div>'}).join("");
    $("reach").textContent="chalo pe "+s.suggested+" plans mein aap ka naam suggest hua, "+s.picked+" mein aap ko pakka chuna gaya. Counter QR "+s.scans+" baar scan hua.";
  }
  function load(){fetch("/api/partner/stats",{credentials:"same-origin"}).then(function(r){return r.json()}).then(function(d){if(d.stats)drawStats(d.stats)})}
  $("checkForm").addEventListener("submit",function(e){
    e.preventDefault();var code=$("code").value.trim();if(!code)return;
    $("checkBtn").disabled=true;
    post("/api/partner/check",{code:code}).then(function(d){
      var cls=d.used?"warn":d.canConfirm?"ok":"warn",msg;
      if(d.used)msg="Yeh ticket pehle hi use ho chuka hai ("+d.used.people+" log).";
      else if(d.timing==="early")msg="Plan ka time abhi nahi aaya: "+h(d.plan.when);
      else if(d.timing==="late")msg="Is plan ka time guzar chuka hai: "+h(d.plan.when);
      else msg="✅ Valid chalo ticket";
      var html='<div class="'+cls+'"><b>'+msg+'</b><p style="margin:8px 0 0"><b>'+h(d.plan.title)+'</b><br>'+h(d.plan.when)+'<br>'+d.plan.going+' log aa rahe hain</p>';
      if(d.canConfirm){
        html+='<label for="people">Kitne log aaye hain? (kam az kam '+d.minGroup+')</label><input id="people" type="number" inputmode="numeric" min="1" max="50" value="'+d.plan.going+'">'
          +'<button class="btn block" style="margin-top:10px" id="confirmBtn">Visit confirm karein · '+h(d.offer)+' dein</button>';
      }
      html+='</div>';$("result").innerHTML=html;
      if(d.canConfirm)$("confirmBtn").addEventListener("click",function(){
        this.disabled=true;var btn=this;
        post("/api/partner/visit",{code:code,people:$("people").value}).then(function(r){
          $("result").innerHTML='<div class="ok"><b>✅ Confirm ho gaya!</b><p style="margin:6px 0 0">'+h(d.offer)+' dein. Shukriya!</p></div>';
          $("code").value="";drawStats(r.stats);
        }).catch(function(err){btn.disabled=false;$("result").insertAdjacentHTML("beforeend",'<div class="bad">'+h(err.message)+'</div>')});
      });
    }).catch(function(err){$("result").innerHTML='<div class="bad">'+h(err.message)+'</div>'})
      .then(function(){$("checkBtn").disabled=false});
  });
  load();
})();
</script>`;
  }

  // ---------- admin ----------
  const adminKey = () => (opts.adminKey != null ? opts.adminKey : process.env.ADMIN_KEY || "");
  const isAdmin = (req) => {
    const k = adminKey();
    const given = (req.body && req.body.key) || req.query.key;
    return !!k && given === k;
  };

  function newToken() { return crypto.randomBytes(16).toString("hex"); }
  async function newCounterCode() {
    for (let i = 0; i < 6; i++) {
      const c = makeCode(6);
      if (!all.some((p) => p.counter_code === c)) return c;
    }
    return makeCode(8);
  }

  function readForm(b) {
    const spotRef = cleanText(b.spot_ref, 12);
    const listSpot = spotRef ? SPOT_BY_ID.get(spotRef) : null;
    const name = cleanText(b.name, 60) || (listSpot ? listSpot.name : "");
    const pct = b.discount_pct === "" || b.discount_pct == null ? null : Math.floor(Number(b.discount_pct));
    const min = Math.floor(Number(b.min_group || 3));
    return {
      name,
      area: cleanText(b.area, 60) || (listSpot ? listSpot.area : ""),
      city: ["Islamabad", "Rawalpindi"].includes(b.city) ? b.city : listSpot ? listSpot.city : "Islamabad",
      bucket: AREAS.includes(b.bucket) ? b.bucket : listSpot ? listSpot.bucket : "",
      maps_url: /^https:\/\//.test(String(b.maps_url || "")) ? cleanText(b.maps_url, 400) : listSpot ? listSpot.maps : "",
      spot_ref: listSpot ? listSpot.id : "",
      offer: cleanText(b.offer, 60),
      discount_pct: Number.isInteger(pct) && pct > 0 && pct < 100 ? pct : null,
      min_group: Number.isInteger(min) && min >= 1 && min <= 20 ? min : 3,
      terms: cleanText(b.terms, 120),
    };
  }

  // Reads a plain HTML form post (no extra packages needed)
  function form(req, res, next) {
    if (req.body && Object.keys(req.body).length) return next();
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { data += c; if (data.length > 20000) req.destroy(); });
    req.on("end", () => { req.body = Object.fromEntries(new URLSearchParams(data)); next(); });
    req.on("error", () => res.status(400).end());
  }

  app.post(
    "/admin/partners",
    form,
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const b = req.body || {};
      const key = encodeURIComponent(adminKey());
      const back = (msg) => res.redirect(`/admin/partners?key=${key}${msg ? "&msg=" + encodeURIComponent(msg) : ""}`);
      const id = Math.floor(Number(b.id));
      if (b.action === "create" || b.action === "update") {
        const f = readForm(b);
        if (f.name.length < 2) return back("Naam likho");
        if (f.offer.length < 2) return back("Offer likho, e.g. 10% off");
        if (f.spot_ref && all.some((p) => p.spot_ref === f.spot_ref && p.id !== id)) return back("Yeh spot pehle se partner hai");
        if (b.action === "create") {
          await pool.query(
            `INSERT INTO partners (name, area, city, bucket, maps_url, spot_ref, offer, discount_pct, min_group, terms, panel_token, counter_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [f.name, f.area, f.city, f.bucket, f.maps_url, f.spot_ref, f.offer, f.discount_pct, f.min_group, f.terms, newToken(), await newCounterCode()]
          );
          await reload();
          return back(f.name + " add ho gaya ✓");
        }
        await pool.query(
          `UPDATE partners SET name = ?, area = ?, city = ?, bucket = ?, maps_url = ?, spot_ref = ?, offer = ?, discount_pct = ?, min_group = ?, terms = ? WHERE id = ?`,
          [f.name, f.area, f.city, f.bucket, f.maps_url, f.spot_ref, f.offer, f.discount_pct, f.min_group, f.terms, id]
        );
        await reload();
        return back(f.name + " update ho gaya ✓");
      }
      if (b.action === "toggle") {
        await pool.query("UPDATE partners SET active = 1 - active WHERE id = ?", [id]);
        await reload();
        return back("Status badal diya ✓");
      }
      if (b.action === "new_link") {
        await pool.query("UPDATE partners SET panel_token = ? WHERE id = ?", [newToken(), id]);
        await reload();
        return back("Naya panel link ban gaya. Purana ab kaam nahi karega.");
      }
      back("");
    })
  );

  app.get(
    "/admin/partners",
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const key = esc(adminKey());
      const site = siteUrl(req);
      const msg = cleanText(req.query.msg, 200);
      const editId = Math.floor(Number(req.query.edit));
      const editing = all.find((p) => p.id === editId) || null;
      const rows = [];
      for (const p of all) {
        const s = await stats(p);
        rows.push(`<tr>
<td><b>${esc(p.name)}</b><br><span class="muted small">${esc([p.area, p.city].filter(Boolean).join(", "))}${p.spot_ref ? " · list " + esc(p.spot_ref) : ""}</span></td>
<td><span class="deal" style="font-size:12px">${esc(p.offer)}</span><br><span class="muted small">${p.min_group}+ log${p.discount_pct ? " · " + p.discount_pct + "% in bill split" : ""}${p.terms ? "<br>" + esc(p.terms) : ""}</span></td>
<td>${s.total.groups} groups · ${s.total.people} log<br><span class="muted small">${s.month.groups} this month · ${s.scans} QR scans · picked ${s.picked}</span></td>
<td class="small"><a href="${site}/partner/${p.panel_token}" target="_blank" rel="noopener">Panel link</a><br><a href="${site}/c/${p.counter_code}" target="_blank" rel="noopener">Counter page</a><br>
<details><summary>QR</summary>${qrSvg(site + "/c/" + p.counter_code, 140)}</details></td>
<td class="small">${p.active ? "✅ Live" : "⏸ Off"}<br>
<a href="/admin/partners?key=${encodeURIComponent(adminKey())}&edit=${p.id}">Edit</a>
<form method="post" action="/admin/partners" style="margin:4px 0"><input type="hidden" name="key" value="${key}"><input type="hidden" name="id" value="${p.id}"><input type="hidden" name="action" value="toggle"><button class="btn ghost" style="padding:4px 10px;font-size:12px">${p.active ? "Off karo" : "Live karo"}</button></form>
<form method="post" action="/admin/partners" onsubmit="return confirm('Naya panel link banana hai? Purana link band ho jayega.')"><input type="hidden" name="key" value="${key}"><input type="hidden" name="id" value="${p.id}"><input type="hidden" name="action" value="new_link"><button class="btn ghost" style="padding:4px 10px;font-size:12px">Naya link</button></form></td>
</tr>`);
      }
      const f = editing || { name: "", area: "", city: "Islamabad", bucket: "", maps_url: "", spot_ref: "", offer: "10% off", discount_pct: 10, min_group: 3, terms: "" };
      const spotOpts = SPOTS.slice().sort((a, b) => a.name.localeCompare(b.name))
        .map((s) => `<option value="${esc(s.id)}"${f.spot_ref === s.id ? " selected" : ""}>${esc(s.name)}${s.area ? " · " + esc(s.area) : ""} (${esc(s.city)})</option>`).join("");
      const bucketOpts = AREAS.filter((a) => a !== "Kahin bhi").map((a) => `<option${f.bucket === a ? " selected" : ""}>${esc(a)}</option>`).join("");
      res.setHeader("Cache-Control", "no-store");
      res.send(page("chalo admin · partners", `
<div class="row" style="justify-content:space-between">${logo()}<span class="muted small" style="flex:0 0 auto">Admin · partners</span></div>
${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
<div class="card">
  <h2>Partner cafés (${all.filter((p) => p.active).length} live)</h2>
  ${all.length ? `<div style="overflow-x:auto"><table><tr><th>Café</th><th>Deal</th><th>Visits</th><th>Links</th><th></th></tr>${rows.join("")}</table></div>` : `<p class="muted">Abhi koi partner nahi. Neeche pehla add karo.</p>`}
</div>
<div class="card" id="form">
  <h2>${editing ? "Edit: " + esc(editing.name) : "Naya partner add karo"}</h2>
  <form method="post" action="/admin/partners">
    <input type="hidden" name="key" value="${key}"><input type="hidden" name="action" value="${editing ? "update" : "create"}"><input type="hidden" name="id" value="${editing ? editing.id : ""}">
    <label>Spots list se chuno (agar list mein hai)</label>
    <select name="spot_ref"><option value="">List mein nahi hai / neeche likho</option>${spotOpts}</select>
    <div class="row"><div><label>Naam</label><input name="name" maxlength="60" value="${esc(f.name)}" placeholder="List se chuna hai to khali chhodo"></div>
    <div><label>Area</label><input name="area" maxlength="60" value="${esc(f.area)}" placeholder="e.g. F-6 Markaz"></div></div>
    <div class="row"><div><label>City</label><select name="city"><option${f.city === "Islamabad" ? " selected" : ""}>Islamabad</option><option${f.city === "Rawalpindi" ? " selected" : ""}>Rawalpindi</option></select></div>
    <div><label>App area filter</label><select name="bucket"><option value="">—</option>${bucketOpts}</select></div></div>
    <label>Google Maps link (optional)</label><input name="maps_url" maxlength="400" value="${esc(f.maps_url)}" placeholder="https://maps.google.com/…">
    <div class="row"><div><label>Offer (jo customer dekhega)</label><input name="offer" maxlength="60" value="${esc(f.offer)}" required></div>
    <div><label>% for bill split (optional)</label><input name="discount_pct" type="number" min="1" max="99" value="${f.discount_pct == null ? "" : f.discount_pct}"></div></div>
    <div class="row"><div><label>Kam az kam log</label><input name="min_group" type="number" min="1" max="20" value="${f.min_group}"></div>
    <div><label>Din / time (optional)</label><input name="terms" maxlength="120" value="${esc(f.terms)}" placeholder="e.g. Mon–Thu, 3–7 PM"></div></div>
    <button class="btn ink block" style="margin-top:16px">${editing ? "Save karo" : "Partner add karo"}</button>
    ${editing ? `<a class="btn ghost block" style="margin-top:8px" href="/admin/partners?key=${encodeURIComponent(adminKey())}">Cancel</a>` : ""}
  </form>
</div>
<p class="muted small">Panel link café ko bhejo (WhatsApp pe). Usse woh ticket check karte hain aur apne numbers dekhte hain. Link kisi aur ko mat dena; leak ho jaye to "Naya link" dabao.</p>`, { wide: true }));
    })
  );

  return { byRef, spotEntries, spotById, dealOf, refOf, dealsList, reload, qrSvg };
}

module.exports = { mountPartners, qrSvg, page, logo, esc };
