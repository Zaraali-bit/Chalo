// chalo app — Early access gate.
// Before the public launch only some people get into the app:
//   • people with an invite link (creators, team)            → /i/CODE
//   • waitlist people (3+ friends first, then everyone)       → they type their waitlist WhatsApp number
//   • friends opening a plan link from someone already inside  (can be turned off)
//   • anyone Zara lets in by hand from the admin page
// Admin: /admin/access?key=ADMIN_KEY
const { makeCode } = require("./plans");
const { page, logo, esc } = require("./partners");

const REF_GOAL = 3;
const STAGES = {
  invite: { label: "Sirf invite", desc: "Sirf invite link wale, jinhe tum khud andar lao, aur (agar on ho) andar walon ke plan link se aaye dost." },
  friends: { label: "3+ dost wale", desc: "Upar wale + waitlist pe jinhon ne 3 ya zyada dost bulaye." },
  waitlist: { label: "Poori waitlist", desc: "Upar wale + waitlist pe har koi." },
  open: { label: "Sab ke liye", desc: "Gate khul gaya. Jo bhi sign in kare, seedha andar." },
};
const ORDER = ["invite", "friends", "waitlist", "open"];
const MAX_PHONE_TRIES = 5; // different numbers one person can try per day

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
}
function normalisePK(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+92")) d = d.slice(3);
  else if (d.startsWith("0092")) d = d.slice(4);
  else if (d.startsWith("92") && d.length === 12) d = d.slice(2);
  else if (d.startsWith("0")) d = d.slice(1);
  return /^3\d{9}$/.test(d) ? "+92" + d : null;
}
function isHttps(req) {
  return req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}
const cleanInvite = (v) => (/^[a-z2-9]{4,12}$/.test(String(v || "").toLowerCase()) ? String(v).toLowerCase() : null);


// The "gate khul gaya" WhatsApp message for one waitlist person
function gateMessage(row, site) {
  const first = String(row.name || "").trim().split(/\s+/)[0] || "dost";
  const local = String(row.phone || "").replace(/^\+92/, "0");
  const refs = Number(row.refs) || 0;
  const why = refs >= REF_GOAL ? `Tumne ${refs} dost bulaye, is liye tum sab se pehle andar ho 🔥` : "Tum waitlist pe the, is liye tum pehle andar ho 🔥";
  const host = String(site).replace(/^https?:\/\//, "");
  return `Salam ${first}! 🎉 chalo ka gate khul gaya hai. ${why}\n\n` +
    `1. ${host}/app kholo\n2. WhatsApp number (${local}) se sign in karo, ya Google se sign in karke yeh number dalo\n\n` +
    `Phir doston ke saath pehla plan banao. Chalo! 🏃`;
}

async function mountAccess(app, pool, opts = {}) {
  const { currentUser, wrap, whatsapp } = opts;
  const waOn = () => !!(whatsapp && whatsapp.approved("gate"));
  const adminKey = () => (opts.adminKey != null ? opts.adminKey : process.env.ADMIN_KEY || "");

  // Who is inside: users.access_via says how they got in (empty = waiting at the gate)
  let added = false;
  try { await pool.query("ALTER TABLE users ADD COLUMN access_via VARCHAR(60) NULL"); added = true; } catch (e) { /* already there */ }
  try { await pool.query("ALTER TABLE users ADD COLUMN access_at DATETIME NULL"); } catch (e) { /* already there */ }
  // Everyone already using the app before the gate keeps their access
  if (added) await pool.query("UPDATE users SET access_via = 'pehle se', access_at = NOW() WHERE access_via IS NULL");
  // Which app user typed which waitlist number
  try { await pool.query("ALTER TABLE waitlist ADD COLUMN claimed_by INT NULL UNIQUE"); } catch (e) { /* already there */ }
  // When Zara sent them the "gate khul gaya" WhatsApp from the admin page
  try { await pool.query("ALTER TABLE waitlist ADD COLUMN notified_at DATETIME NULL"); } catch (e) { /* already there */ }

  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    k VARCHAR(40) PRIMARY KEY,
    v VARCHAR(200) NOT NULL
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS access_invites (
    id INT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(12) NOT NULL UNIQUE,
    label VARCHAR(60) NOT NULL,
    max_uses INT NOT NULL DEFAULT 0,
    uses INT NOT NULL DEFAULT 0,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  const settings = { stage: "invite", plan_links: "1" };
  const [srows] = await pool.query("SELECT k, v FROM app_settings");
  srows.forEach((r) => { settings[r.k] = r.v; });
  if (!STAGES[settings.stage]) settings.stage = "invite";
  async function setSetting(k, v) {
    await pool.query("INSERT INTO app_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)", [k, v]);
    settings[k] = v;
  }
  const stage = () => settings.stage;
  const planLinks = () => settings.plan_links === "1";

  const has = (u) => !!u && (stage() === "open" || !!u.access_via);
  async function grant(userId, via) {
    await pool.query("UPDATE users SET access_via = ?, access_at = NOW() WHERE id = ? AND access_via IS NULL", [via, userId]);
  }
  // Signed in AND inside. Every app feature uses this instead of currentUser.
  async function insideUser(req) {
    const u = await currentUser(req);
    return has(u) ? u : null;
  }
  function waitlistOk(refs) {
    const s = stage();
    return s === "open" || s === "waitlist" || (s === "friends" && refs >= REF_GOAL);
  }
  async function claimedRow(userId) {
    const [[w]] = await pool.query(
      `SELECT w.id, w.ref_code, (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs
       FROM waitlist w WHERE w.claimed_by = ?`,
      [userId]
    );
    return w || null;
  }
  // Someone proved they own this number (WhatsApp code): it's their waitlist place,
  // unless another account already claimed it
  async function claimPhone(userId, phone) {
    const [[w]] = await pool.query("SELECT id, claimed_by FROM waitlist WHERE phone = ?", [phone]);
    if (!w || w.claimed_by) return false;
    const [[mine]] = await pool.query("SELECT id FROM waitlist WHERE claimed_by = ?", [userId]);
    if (mine) await pool.query("UPDATE waitlist SET claimed_by = NULL WHERE id = ?", [mine.id]); // the verified number wins
    await pool.query("UPDATE waitlist SET claimed_by = ? WHERE id = ? AND claimed_by IS NULL", [userId, w.id]);
    return true;
  }
  // What the gate screen needs. Also lets people in once they qualify (more friends, or Zara opened a stage).
  async function status(u) {
    let wl = null;
    const w = await claimedRow(u.id);
    if (w) {
      const refs = Number(w.refs);
      wl = { refs, refCode: w.ref_code || "", eligible: waitlistOk(refs) };
      if (!has(u) && wl.eligible) { await grant(u.id, "waitlist"); u.access_via = "waitlist"; }
    }
    return { access: has(u), stage: stage(), planLinks: planLinks(), goal: REF_GOAL, waitlist: wl };
  }

  app.get(
    "/api/access",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      res.setHeader("Cache-Control", "no-store");
      res.json(await status(u));
    })
  );

  const tries = new Map(); // userId → { day, numbers:Set }
  app.post(
    "/api/access/waitlist",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      const phone = normalisePK(req.body && req.body.phone);
      if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
      const day = new Date().toISOString().slice(0, 10);
      let t = tries.get(u.id);
      if (!t || t.day !== day) { t = { day, numbers: new Set() }; tries.set(u.id, t); }
      if (!t.numbers.has(phone) && t.numbers.size >= MAX_PHONE_TRIES) {
        return res.status(429).json({ error: "Aaj ke liye bohat try ho gaye. Kal dobara karo, ya support@getchalo.pk pe likho." });
      }
      t.numbers.add(phone);
      const [[w]] = await pool.query("SELECT id, claimed_by FROM waitlist WHERE phone = ?", [phone]);
      if (!w) return res.status(404).json({ error: "Yeh number waitlist pe nahi mila. Pehle getchalo.pk pe join karo, phir yahan aao." });
      if (w.claimed_by && w.claimed_by !== u.id) {
        return res.status(409).json({ error: "Yeh number kisi aur account se jur chuka hai. Ghalti lagay to support@getchalo.pk pe likho." });
      }
      if (!w.claimed_by) {
        await pool.query("UPDATE waitlist SET claimed_by = NULL WHERE claimed_by = ?", [u.id]); // one number per person
        await pool.query("UPDATE waitlist SET claimed_by = ? WHERE id = ? AND claimed_by IS NULL", [u.id, w.id]);
      }
      res.json(await status(u));
    })
  );

  app.post(
    "/api/access/invite",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      const code = cleanInvite(req.body && req.body.code);
      const [[inv]] = code ? await pool.query("SELECT * FROM access_invites WHERE code = ?", [code]) : [[null]];
      if (!inv || !inv.active) return res.status(404).json({ error: "Yeh invite code sahi nahi hai, ya band ho chuka hai." });
      if (has(u)) return res.json(await status(u));
      if (inv.max_uses && inv.uses >= inv.max_uses) return res.status(410).json({ error: "Yeh invite pura use ho chuka hai 😅" });
      await grant(u.id, "invite: " + inv.label);
      await pool.query("UPDATE access_invites SET uses = uses + 1 WHERE id = ?", [inv.id]);
      u.access_via = "invite: " + inv.label;
      res.json(await status(u));
    })
  );

  // A friend opened a plan link from someone who is already inside
  app.post(
    "/api/access/plan",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      if (has(u)) return res.json(await status(u));
      if (!planLinks()) return res.status(403).json({ error: "Plan link se entry abhi band hai." });
      const code = String((req.body && req.body.code) || "").toLowerCase();
      if (!/^[a-z0-9]{4,12}$/.test(code)) return res.status(404).json({ error: "Plan nahi mila" });
      const [[p]] = await pool.query(
        "SELECT pl.code, c.access_via FROM plans pl JOIN users c ON c.id = pl.creator_id WHERE pl.code = ?",
        [code]
      );
      if (!p || !p.access_via) return res.status(404).json({ error: "Plan nahi mila" });
      await grant(u.id, "plan: " + code);
      u.access_via = "plan: " + code;
      res.json(await status(u));
    })
  );

  // Short invite link to share: getchalo.pk/i/CODE
  app.get("/i/:code", (req, res) => {
    const code = cleanInvite(req.params.code);
    res.redirect(code ? "/app/?invite=" + code : "/app/");
  });

  // ---------- admin ----------
  const isAdmin = (req) => {
    const k = adminKey();
    const given = (req.body && req.body.key) || req.query.key;
    return !!k && given === k;
  };
  function form(req, res, next) {
    if (req.body && Object.keys(req.body).length) return next();
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { data += c; if (data.length > 20000) req.destroy(); });
    req.on("end", () => { req.body = Object.fromEntries(new URLSearchParams(data)); next(); });
    req.on("error", () => res.status(400).end());
  }
  function siteUrl(req) {
    const host = req.headers["x-forwarded-host"] || req.headers.host || "getchalo.pk";
    return (isHttps(req) ? "https://" : "http://") + host;
  }
  async function newInviteCode() {
    for (let i = 0; i < 8; i++) {
      const c = makeCode(6);
      const [[x]] = await pool.query("SELECT id FROM access_invites WHERE code = ?", [c]);
      if (!x) return c;
    }
    return makeCode(9);
  }

  app.post(
    "/admin/access",
    form,
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const b = req.body || {};
      const back = (msg) => res.redirect(`/admin/access?key=${encodeURIComponent(adminKey())}${msg ? "&msg=" + encodeURIComponent(msg) : ""}`);
      const id = Math.floor(Number(b.id));
      if (b.action === "stage") {
        if (!STAGES[b.stage]) return back("");
        await setSetting("stage", b.stage);
        return back("Gate ab: " + STAGES[b.stage].label + " ✓");
      }
      if (b.action === "plan_links") {
        await setSetting("plan_links", planLinks() ? "0" : "1");
        return back(planLinks() ? "Plan link se dost ab andar aa sakte hain ✓" : "Plan link se entry band ✓");
      }
      if (b.action === "invite_create") {
        const label = cleanText(b.label, 60);
        if (label.length < 2) return back("Link ka naam likho, e.g. Korea Walay");
        const max = Math.max(0, Math.min(10000, Math.floor(Number(b.max_uses) || 0)));
        await pool.query("INSERT INTO access_invites (code, label, max_uses) VALUES (?, ?, ?)", [await newInviteCode(), label, max]);
        return back(label + " ka invite link ban gaya ✓");
      }
      if (b.action === "invite_toggle") {
        await pool.query("UPDATE access_invites SET active = 1 - active WHERE id = ?", [id]);
        return back("Invite link badal diya ✓");
      }
      if (b.action === "let_in") {
        await grant(id, "admin");
        return back("Andar aa gaye ✓");
      }
      if (b.action === "wa_all") {
        if (!waOn()) return back("WhatsApp ka \"gate khul gaya\" template abhi approved nahi. /admin/whatsapp dekho.");
        if (stage() === "invite") return back("Pehle gate \"3+ dost wale\" ya aagay karo.");
        const minRefs = stage() === "friends" ? REF_GOAL : 0;
        const [rows] = await pool.query(
          `SELECT * FROM (SELECT w.id, w.name, w.phone, w.notified_at, u.access_via,
             (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs
           FROM waitlist w LEFT JOIN users u ON u.id = w.claimed_by) t
           WHERE t.refs >= ? AND t.access_via IS NULL AND t.notified_at IS NULL ORDER BY t.refs DESC, t.id LIMIT 200`,
          [minRefs]
        );
        let sent = 0, failed = 0;
        for (const w of rows) {
          // Claim first so a double tap never sends twice
          const [c] = await pool.query("UPDATE waitlist SET notified_at = NOW() WHERE id = ? AND notified_at IS NULL", [w.id]);
          if (!c.affectedRows) continue;
          const first = String(w.name || "").trim().split(/\s+/)[0] || "dost";
          if (await whatsapp.send(w.phone, "gate", { params: [first] })) sent++;
          else { failed++; await pool.query("UPDATE waitlist SET notified_at = NULL WHERE id = ?", [w.id]); }
        }
        return back(`WhatsApp: ${sent} ko bhej diya ✓${failed ? ` · ${failed} nahi gaye (number pe WhatsApp nahi ya error, /admin/whatsapp dekho)` : ""}${rows.length === 200 ? " · Baqi ke liye dobara dabao." : ""}`);
      }
      if (b.action === "remove") {
        await pool.query("UPDATE users SET access_via = NULL, access_at = NULL WHERE id = ?", [id]);
        return back("Gate pe wapas ✓");
      }
      back("");
    })
  );

  // Admin taps "WhatsApp bhejo": remember it was sent, then open WhatsApp with the message typed
  app.get(
    "/admin/access/wa",
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const id = Math.floor(Number(req.query.id));
      const [[w]] = await pool.query(
        "SELECT w.id, w.name, w.phone, (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs FROM waitlist w WHERE w.id = ?",
        [id]
      );
      if (!w) return res.status(404).send("Not found");
      await pool.query("UPDATE waitlist SET notified_at = NOW() WHERE id = ?", [id]);
      res.redirect("https://wa.me/" + String(w.phone).replace(/\D/g, "") + "?text=" + encodeURIComponent(gateMessage(w, siteUrl(req))));
    })
  );

  app.get(
    "/admin/access",
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const key = esc(adminKey());
      const site = siteUrl(req);
      const msg = cleanText(req.query.msg, 200);
      const n = async (sql, a = []) => Number((await pool.query(sql, a))[0][0].n);
      const inside = await n("SELECT COUNT(*) AS n FROM users WHERE access_via IS NOT NULL");
      const waiting = await n("SELECT COUNT(*) AS n FROM users WHERE access_via IS NULL");
      const wlTotal = await n("SELECT COUNT(*) AS n FROM waitlist");
      const wl3 = await n(
        "SELECT COUNT(*) AS n FROM (SELECT referred_by FROM waitlist WHERE referred_by IS NOT NULL GROUP BY referred_by HAVING COUNT(*) >= ?) t",
        [REF_GOAL]
      );
      const [invites] = await pool.query("SELECT * FROM access_invites ORDER BY id DESC");
      const [waitRows] = await pool.query(
        `SELECT u.id, u.name, u.email, u.city, w.phone,
           (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs
         FROM users u LEFT JOIN waitlist w ON w.claimed_by = u.id
         WHERE u.access_via IS NULL ORDER BY u.id DESC LIMIT 100`
      );
      // Waitlist people the current step lets in (in "Sirf invite": the 3+ group, ready for the next step)
      const minRefs = stage() === "waitlist" || stage() === "open" ? 0 : REF_GOAL;
      const [qualRows] = await pool.query(
        `SELECT * FROM (SELECT w.id, w.name, w.phone, w.notified_at, u.access_via,
           (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs
         FROM waitlist w LEFT JOIN users u ON u.id = w.claimed_by) t
         WHERE t.refs >= ? ORDER BY (t.access_via IS NOT NULL), (t.notified_at IS NOT NULL), t.refs DESC, t.id LIMIT 500`,
        [minRefs]
      );
      const [inRows] = await pool.query(
        "SELECT id, name, email, access_via FROM users WHERE access_via IS NOT NULL ORDER BY access_at DESC, id DESC LIMIT 100"
      );
      const hidden = (action, id) => `<input type="hidden" name="key" value="${key}"><input type="hidden" name="action" value="${action}">${id ? `<input type="hidden" name="id" value="${id}">` : ""}`;
      const small = 'class="btn ghost" style="padding:4px 10px;font-size:12px"';

      const stageCards = ORDER.map((s, i) => {
        const on = stage() === s;
        return `<form method="post" action="/admin/access" style="margin:0"${s === "open" ? ` onsubmit="return confirm('Gate poora khol dein? Jo bhi sign in karega andar aa jayega.')"` : ""}>${hidden("stage")}<input type="hidden" name="stage" value="${s}">
<button style="width:100%;text-align:left;cursor:pointer;border:2px solid var(--ink);border-radius:14px;padding:12px 14px;margin-top:10px;background:${on ? "var(--lime)" : "#fff"};font:inherit;color:inherit">
<b style="font:800 16px Poppins">${i + 1}. ${STAGES[s].label}</b>${on ? ' <span class="deal" style="font-size:11px;padding:1px 8px;background:var(--ink);color:var(--lime)">ABHI</span>' : ""}
<div class="muted small" style="margin-top:4px">${STAGES[s].desc}</div></button></form>`;
      }).join("");

      const inviteRows = invites.map((v) => {
        const link = `${site}/i/${v.code}`;
        return `<tr><td><b>${esc(v.label)}</b><br><span class="small"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(link.replace(/^https?:\/\//, ""))}</a></span></td>
<td>${v.uses}${v.max_uses ? " / " + v.max_uses : ""} log</td>
<td class="small">${v.active ? "✅ Chalu" : "⏸ Band"}<form method="post" action="/admin/access" style="margin-top:4px">${hidden("invite_toggle", v.id)}<button ${small}>${v.active ? "Band karo" : "Chalu karo"}</button></form></td></tr>`;
      }).join("");

      const waitTable = waitRows.map((u) => `<tr><td><b>${esc(u.name || "(naam nahi)")}</b><br><span class="muted small">${esc(u.email)}${u.city ? " · " + esc(u.city) : ""}</span></td>
<td class="small">${u.phone ? esc(u.phone) + "<br>" + Number(u.refs) + " dost" : '<span class="muted">waitlist number nahi diya</span>'}</td>
<td><form method="post" action="/admin/access">${hidden("let_in", u.id)}<button ${small}>Andar lao</button></form></td></tr>`).join("");

      const fmtDay = (d) => { const x = new Date(d); return isNaN(x) ? "" : x.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Karachi" }); };
      const qualTable = qualRows.map((w) => {
        const state = w.access_via
          ? '<span class="small">✅ App mein aa gaye</span>'
          : `<a class="btn" style="padding:6px 12px;font-size:13px${w.notified_at ? ";background:#fff" : ""}" target="_blank" rel="noopener" href="/admin/access/wa?key=${encodeURIComponent(adminKey())}&id=${w.id}">${w.notified_at ? "Dobara bhejo" : "WhatsApp bhejo"}</a>${w.notified_at ? `<div class="muted small" style="margin-top:4px">Bheja: ${fmtDay(w.notified_at)}</div>` : ""}`;
        return `<tr><td><b>${esc(w.name)}</b><br><span class="muted small">${esc(String(w.phone).replace(/^\+92/, "0"))}</span></td><td>${Number(w.refs)} dost</td><td>${state}</td></tr>`;
      }).join("");
      const notSent = qualRows.filter((w) => !w.access_via && !w.notified_at).length;
      const qualTitle = stage() === "invite"
        ? `Agle step ke liye tayyar: 3+ dost wale (${qualRows.length})`
        : `Inhe batao gate khul gaya (${qualRows.length})`;
      const qualNote = stage() === "invite"
        ? "Gate abhi \"Sirf invite\" pe hai. Jab \"3+ dost wale\" pe karo, phir inhe message bhejo."
        : waOn()
          ? "\"Sab ko WhatsApp bhejo\" dabao: chalo ke number se sab ko khud message chala jayega. Ya kisi ek ko apne WhatsApp se bhejna ho to uske saath wala button."
          : "Button dabao: WhatsApp message ke saath khulega, bas send karo. Jo bhej diya, woh neeche chala jayega.";
      const bulkBtn = stage() !== "invite" && waOn() && notSent
        ? `<form method="post" action="/admin/access" style="margin-top:10px" onsubmit="return confirm('${notSent} logon ko chalo ke WhatsApp se gate khul gaya message bhejna hai?')">${hidden("wa_all")}<button class="btn">Sab ko WhatsApp bhejo (${notSent}) 💬</button></form>`
        : "";
      const sampleRow = qualRows.find((w) => !w.access_via) || qualRows[0];
      const sample = sampleRow ? esc(gateMessage(sampleRow, site)).replace(/\n/g, "<br>") : "";

      const inTable = inRows.map((u) => `<tr><td><b>${esc(u.name || "(naam nahi)")}</b><br><span class="muted small">${esc(u.email)}</span></td>
<td class="small">${esc(u.access_via)}</td>
<td><form method="post" action="/admin/access" onsubmit="return confirm('Inhe gate pe wapas bhejna hai?')">${hidden("remove", u.id)}<button ${small}>Hatao</button></form></td></tr>`).join("");

      res.send(page("chalo · Early access", `
${logo()}
<h1 style="margin-top:14px">Early access gate 🎟️</h1>
<p class="muted">Kaun app ke andar aa sakta hai. Neeche se ek step chuno.</p>
${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
<div class="stats" style="grid-template-columns:repeat(4,1fr)">
  <div class="stat"><b>${inside}</b><span>andar</span></div>
  <div class="stat"><b>${waiting}</b><span>gate pe intezaar</span></div>
  <div class="stat"><b>${wl3}</b><span>waitlist pe 3+ dost wale</span></div>
  <div class="stat"><b>${wlTotal}</b><span>poori waitlist</span></div>
</div>

<div class="card"><h2>Gate kitna khula hai?</h2>${stageCards}
<form method="post" action="/admin/access" style="margin-top:16px">${hidden("plan_links")}
<div class="row" style="align-items:center"><div><b>Plan link se dost</b><div class="muted small">Andar wala koi plan ka link bheje to uske dost bhi andar aa jayein. ${planLinks() ? "<b>Abhi: ON</b>" : "<b>Abhi: OFF</b>"}</div></div>
<div style="flex:0 0 auto"><button ${small}>${planLinks() ? "Off karo" : "On karo"}</button></div></div></form></div>

<div class="card"><h2>Invite links</h2>
<p class="muted small" style="margin-top:6px">Creators (e.g. Korea Walay), team ya kisi khaas ke liye. Link bhejo, woh sign in karke seedha andar.</p>
<form method="post" action="/admin/access">${hidden("invite_create")}
<div class="row"><div><label>Kis ke liye?</label><input name="label" maxlength="60" placeholder="Korea Walay"></div>
<div style="flex:0 0 130px"><label>Kitne log?</label><input name="max_uses" type="number" min="0" placeholder="e.g. 5"></div></div>
<p class="muted small" style="margin-top:6px">Kitne log khali chhoro to koi limit nahi.</p>
<button class="btn" style="margin-top:12px">Link banao</button></form>
${invites.length ? `<table style="margin-top:14px"><tr><th>Link</th><th>Use</th><th></th></tr>${inviteRows}</table>` : ""}</div>

<div class="card"><h2>${qualTitle}</h2>
<p class="muted small" style="margin-top:6px">${qualNote}${stage() !== "invite" && qualRows.length ? ` <b>${notSent} ko abhi bhejna baaki.</b>` : ""}</p>${bulkBtn}
${sample ? `<details style="margin-top:10px"><summary class="small" style="cursor:pointer;font-weight:700">Message kaisa dikhega?</summary><div style="background:#e7ffdb;border-radius:12px;padding:12px;margin-top:8px;font-size:14px;line-height:1.5">${sample}</div></details>` : ""}
${qualRows.length ? `<table style="margin-top:10px">${qualTable}</table>` : '<p class="muted" style="margin-top:8px">Abhi koi nahi.</p>'}</div>

<div class="card"><h2>Gate pe intezaar (${waiting})</h2>
${waitRows.length ? `<table style="margin-top:8px">${waitTable}</table>` : '<p class="muted" style="margin-top:8px">Abhi koi nahi.</p>'}</div>

<div class="card"><h2>Andar (${inside})</h2>
${inRows.length ? `<table style="margin-top:8px">${inTable}</table>` : '<p class="muted" style="margin-top:8px">Abhi koi nahi.</p>'}</div>
`, { wide: true }));
    })
  );

  return { has, insideUser, status, stage, STAGES, claimPhone };
}

module.exports = { mountAccess, normalisePK, gateMessage, STAGES, REF_GOAL };
