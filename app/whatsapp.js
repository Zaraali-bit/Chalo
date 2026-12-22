// chalo — WhatsApp (Meta WhatsApp Cloud API).
//
// What it does:
//   • Sends chalo's message templates: login codes, nudges, "plan pakka", "2 ghante baaki",
//     bill messages and "gate khul gaya".
//   • Submits those templates to Meta by itself (on start, and from the admin page) and
//     keeps track of which are approved.
//   • Admin page: /admin/whatsapp?key=ADMIN_KEY (template status, test message, recent sends).
//
// Env vars (Hostinger): WHATSAPP_TOKEN (permanent system-user token), WHATSAPP_PHONE_NUMBER_ID,
// WHATSAPP_WABA_ID. Optional: WHATSAPP_GRAPH_VERSION (default v25.0).
// With them missing, nothing here sends anything and chalo works as before.
const { page, logo, esc } = require("./partners");

const SITE = "https://getchalo.pk";
const LANG = "en"; // Roman Urdu is written in Latin script
const FOOTER = "chalo · getchalo.pk";
const planButton = { type: "URL", text: "Plan kholo", url: SITE + "/app/p/{{1}}", example: [SITE + "/app/p/k7m2qx"] };

// key → template. "params" = how many {{n}} in the body; "planLink" = button needs the plan code.
const TEMPLATES = {
  login: {
    name: "chalo_login_code", category: "AUTHENTICATION",
    components: [
      { type: "BODY", add_security_recommendation: true },
      { type: "FOOTER", code_expiration_minutes: 10 },
      { type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE" }] }, // Meta's own "Copy code" text
    ],
  },
  nudge: {
    name: "chalo_nudge", category: "UTILITY", params: 2, planLink: true,
    components: [
      { type: "BODY", text: "😅 {{1}} ne tumhe \"{{2}}\" ke liye nudge kiya hai. Group tumhare jawab ka intezaar kar raha hai, 10 second lagenge.", example: { body_text: [["Hamza", "Chai at Loafology"]] } },
      { type: "FOOTER", text: FOOTER },
      { type: "BUTTONS", buttons: [planButton] },
    ],
  },
  locked: {
    // Meta filed the first wording (chalo_plan_locked) as MARKETING; this one is a plain plan update
    name: "chalo_plan_confirmed", category: "UTILITY", params: 2, planLink: true,
    components: [
      { type: "BODY", text: "Tumhare plan \"{{1}}\" ki details final ho gayi hain: {{2}}. Apna jawab app mein confirm karo.", example: { body_text: [["Chai at Loafology", "Loafology F-7, Sat 21 Dec, 5:00 PM"]] } },
      { type: "FOOTER", text: FOOTER },
      { type: "BUTTONS", buttons: [planButton] },
    ],
  },
  remind: {
    name: "chalo_plan_reminder", category: "UTILITY", params: 2, planLink: true,
    components: [
      { type: "BODY", text: "⏳ \"{{1}}\" 2 ghante mein hai: {{2}}. Tayyar ho jao, chalo!", example: { body_text: [["Chai at Loafology", "Loafology F-7, 5:00 PM"]] } },
      { type: "FOOTER", text: FOOTER },
      { type: "BUTTONS", buttons: [planButton] },
    ],
  },
  bill: {
    name: "chalo_bill_share", category: "UTILITY", params: 3, planLink: true,
    components: [
      { type: "BODY", text: "🧾 \"{{1}}\" ka bill add hua. Tumhara hissa Rs {{2}} hai, {{3}} ko bhejna hai.", example: { body_text: [["Chai at Loafology", "850", "Hamza"]] } },
      { type: "FOOTER", text: FOOTER },
      { type: "BUTTONS", buttons: [planButton] },
    ],
  },
  payremind: {
    name: "chalo_bill_reminder", category: "UTILITY", params: 3, planLink: true,
    components: [
      { type: "BODY", text: "💸 {{1}} yaad dila rahe hain: \"{{2}}\" ka tumhara hissa Rs {{3}} abhi baaki hai.", example: { body_text: [["Hamza", "Chai at Loafology", "850"]] } },
      { type: "FOOTER", text: FOOTER },
      { type: "BUTTONS", buttons: [planButton] },
    ],
  },
  gate: {
    name: "chalo_gate_open", category: "UTILITY", params: 1,
    components: [
      { type: "BODY", text: "Salam {{1}}! 🎉 chalo ka gate tumhare liye khul gaya hai. Tum waitlist pe the, is liye tum pehle andar ho. App kholo, apne WhatsApp number se sign in karo aur doston ke saath pehla plan banao.", example: { body_text: [["Ayesha"]] } },
      { type: "FOOTER", text: FOOTER },
      { type: "BUTTONS", buttons: [{ type: "URL", text: "App kholo", url: SITE + "/app/" }] },
    ],
  },
};

// WhatsApp rejects template values with new lines, tabs or more than 4 spaces in a row
const param = (v, max = 60) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max) || "-";
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "dost";

function makeWhatsApp({ fetchImpl } = {}) {
  const token = String(process.env.WHATSAPP_TOKEN || "").trim();
  const phoneId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const wabaId = String(process.env.WHATSAPP_WABA_ID || "").trim();
  if (!token || !phoneId || !wabaId) return null;
  const graph = "https://graph.facebook.com/" + (process.env.WHATSAPP_GRAPH_VERSION || "v25.0");
  const doFetch = fetchImpl || ((...a) => fetch(...a));

  async function call(path, { method = "GET", body } = {}) {
    const r = await doFetch(graph + path, {
      method,
      headers: Object.assign({ Authorization: "Bearer " + token }, body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = (d && d.error) || {};
      const err = new Error(e.error_user_msg || e.message || "WhatsApp error " + r.status);
      err.code = e.code; err.status = r.status; err.details = e.error_data && e.error_data.details;
      throw err;
    }
    return d;
  }

  // name → { status, category, reason }
  let status = { at: 0, list: {}, error: "" };
  async function refresh() {
    const list = {};
    let next = `/${wabaId}/message_templates?fields=name,status,category,language,rejected_reason&limit=100`;
    for (let i = 0; next && i < 5; i++) {
      const d = await call(next);
      (d.data || []).forEach((t) => {
        if (!list[t.name] || t.language === LANG) list[t.name] = { status: t.status, category: t.category, reason: t.rejected_reason || "" };
      });
      next = d.paging && d.paging.next ? d.paging.next.replace(graph, "") : null;
    }
    status = { at: Date.now(), list, error: "" };
    return list;
  }

  // Submit any of chalo's templates Meta doesn't have yet. Returns what was submitted.
  async function ensureTemplates() {
    let list;
    try { list = await refresh(); } catch (e) { status.error = e.message; throw e; }
    const sent = [];
    for (const t of Object.values(TEMPLATES)) {
      if (list[t.name]) continue;
      try {
        const d = await call(`/${wabaId}/message_templates`, {
          method: "POST",
          body: { name: t.name, language: LANG, category: t.category, components: t.components },
        });
        list[t.name] = { status: d.status || "PENDING", category: d.category || t.category, reason: "" };
        sent.push(t.name);
      } catch (e) {
        console.error("WhatsApp template " + t.name + " not accepted:", e.message, e.details ? "(" + String(e.details).slice(0, 300) + ")" : "");
        list[t.name] = { status: "ERROR", category: t.category, reason: e.message + (e.details ? " — " + e.details : "") };
      }
    }
    status = { at: Date.now(), list, error: "" };
    return sent;
  }

  const approved = (key) => {
    const t = TEMPLATES[key];
    return !!(t && status.list[t.name] && status.list[t.name].status === "APPROVED");
  };

  // to: +92XXXXXXXXXX. Returns the WhatsApp message id; throws on failure.
  async function sendTemplate(to, key, { params = [], code, planCode } = {}) {
    const t = TEMPLATES[key];
    const components = [];
    if (key === "login") {
      components.push({ type: "body", parameters: [{ type: "text", text: String(code) }] });
      components.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: String(code) }] });
    } else {
      if (t.params) components.push({ type: "body", parameters: params.slice(0, t.params).map((p) => ({ type: "text", text: param(p) })) });
      if (t.planLink) components.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: String(planCode) }] });
    }
    const d = await call(`/${phoneId}/messages`, {
      method: "POST",
      body: {
        messaging_product: "whatsapp", recipient_type: "individual", to: String(to).replace(/^\+/, ""),
        type: "template", template: { name: t.name, language: { code: LANG }, components },
      },
    });
    return (d.messages && d.messages[0] && d.messages[0].id) || "";
  }

  async function sendHello(to) {
    const d = await call(`/${phoneId}/messages`, {
      method: "POST",
      body: { messaging_product: "whatsapp", to: String(to).replace(/^\+/, ""), type: "template", template: { name: "hello_world", language: { code: "en_US" } } },
    });
    return (d.messages && d.messages[0] && d.messages[0].id) || "";
  }

  // Switch the number on for the Cloud API (error 133010 "Account not registered" until this is done).
  // The 6-digit PIN becomes the number's two-step verification PIN.
  async function register(pin) {
    return call(`/${phoneId}/register`, { method: "POST", body: { messaging_product: "whatsapp", pin: String(pin) } });
  }
  async function numberInfo() {
    return call(`/${phoneId}?fields=display_phone_number,verified_name,name_status,status,quality_rating,code_verification_status,platform_type`);
  }

  return { refresh, ensureTemplates, approved, sendTemplate, sendHello, register, numberInfo, status: () => status };
}

async function mountWhatsApp(app, pool, { wrap, fetchImpl, adminKey: adminKeyOpt, wa: waOverride } = {}) {
  const wa = waOverride !== undefined ? waOverride : makeWhatsApp({ fetchImpl });
  const adminKey = () => (adminKeyOpt != null ? adminKeyOpt : process.env.ADMIN_KEY || "");
  console.log("WhatsApp: " + (wa ? "on" : "off (needs WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_WABA_ID)"));

  await pool.query(`CREATE TABLE IF NOT EXISTS wa_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    phone VARCHAR(16) NOT NULL,
    template VARCHAR(40) NOT NULL,
    ok TINYINT(1) NOT NULL DEFAULT 0,
    error VARCHAR(300) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_wa_user (user_id, created_at),
    INDEX idx_wa_phone (phone, created_at)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  // Check / submit templates shortly after start, then every 30 min until all are approved
  if (wa) {
    const tick = async () => {
      try {
        const sent = await wa.ensureTemplates();
        if (sent.length) console.log("WhatsApp templates submitted to Meta:", sent.join(", "));
      } catch (e) { console.error("WhatsApp templates:", e.message); }
    };
    setTimeout(tick, 15 * 1000).unref();
    setInterval(() => {
      const left = Object.keys(TEMPLATES).some((k) => !wa.approved(k));
      if (left) tick();
    }, 30 * 60 * 1000).unref();
  }

  // Sends one template and logs it. Returns true/false, never throws.
  async function send(phone, key, opts = {}, userId = null) {
    if (!wa || !phone) return false;
    if (!wa.approved(key)) {
      // Status may be stale: refresh at most once a minute
      if (Date.now() - wa.status().at > 60e3) await wa.refresh().catch(() => {});
      if (!wa.approved(key)) return false;
    }
    try {
      await wa.sendTemplate(phone, key, opts);
      await pool.query("INSERT INTO wa_log (user_id, phone, template, ok) VALUES (?, ?, ?, 1)", [userId, phone, TEMPLATES[key].name]);
      return true;
    } catch (e) {
      console.error("WhatsApp send failed:", TEMPLATES[key].name, e.message);
      await pool.query("INSERT INTO wa_log (user_id, phone, template, ok, error) VALUES (?, ?, ?, 0, ?)",
        [userId, phone, TEMPLATES[key].name, String(e.message).slice(0, 300)]).catch(() => {});
      return false;
    }
  }

  // Plan messages to an app user (only with a verified number and WhatsApp updates on).
  // At most 8 a day per person, so a busy group can't run up the bill.
  async function sendToUser(userId, key, opts) {
    if (!wa) return false;
    const [[u]] = await pool.query("SELECT phone, wa_updates FROM users WHERE id = ? AND phone_verified_at IS NOT NULL", [userId]);
    if (!u || !u.phone || !u.wa_updates) return false;
    const [[c]] = await pool.query("SELECT COUNT(*) AS n FROM wa_log WHERE user_id = ? AND ok = 1 AND template <> ? AND created_at > (NOW() - INTERVAL 1 DAY)",
      [userId, TEMPLATES.login.name]);
    if (Number(c.n) >= 8) return false;
    return send(u.phone, key, opts, userId);
  }

  // ---------- admin page ----------
  const isAdmin = (req) => !!adminKey() && ((req.body && req.body.key) || req.query.key) === adminKey();
  function form(req, res, next) {
    if (req.body && Object.keys(req.body).length) return next();
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { data += c; if (data.length > 5000) req.destroy(); });
    req.on("end", () => { req.body = Object.fromEntries(new URLSearchParams(data)); next(); });
    req.on("error", () => res.status(400).end());
  }

  app.post(
    "/admin/whatsapp",
    form,
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const back = (m) => res.redirect(`/admin/whatsapp?key=${encodeURIComponent(adminKey())}&msg=${encodeURIComponent(m)}`);
      if (!wa) return back("WhatsApp set nahi hai (Hostinger env vars).");
      const b = req.body || {};
      if (b.action === "templates") {
        try {
          const sent = await wa.ensureTemplates();
          return back(sent.length ? `${sent.length} template Meta ko bheje ✓ Approval mein thora waqt lagta hai.` : "Status update ho gaya ✓");
        } catch (e) { return back("Meta se baat nahi hui: " + e.message); }
      }
      if (b.action === "register") {
        const pin = String(b.pin || "").trim();
        if (!/^\d{6}$/.test(pin)) return back("6 digit ka PIN dalo");
        try {
          await wa.register(pin);
          return back("Number register ho gaya ✓ Ab neeche test message bhejo. PIN yaad rakhna (number move karne ke liye chahiye hoga).");
        } catch (e) { return back("Register nahi hua: " + e.message); }
      }
      if (b.action === "test") {
        const { normalisePK } = require("./access");
        const phone = normalisePK(b.phone);
        if (!phone) return back("Sahi number dalo (03xx xxxxxxx)");
        // Real business numbers can't send Meta's hello_world: send a sample sign-in code instead
        if (Date.now() - wa.status().at > 60e3) await wa.refresh().catch(() => {});
        if (!wa.approved("login")) return back("Test ke liye \"WhatsApp sign-in code\" template ka approve hona zaroori hai. Abhi review mein hai, thori der baad try karo.");
        const code = String(require("crypto").randomInt(0, 1000000)).padStart(6, "0");
        try {
          await wa.sendTemplate(phone, "login", { code });
          await pool.query("INSERT INTO wa_log (phone, template, ok) VALUES (?, ?, 1)", [phone, TEMPLATES.login.name]);
          return back(`Test bhej diya ✓ WhatsApp check karo: code ${code} wala message aana chahiye.`);
        } catch (e) {
          await pool.query("INSERT INTO wa_log (phone, template, ok, error) VALUES (?, ?, 0, ?)", [phone, TEMPLATES.login.name, String(e.message).slice(0, 300)]);
          return back("Nahi gaya: " + e.message);
        }
      }
      back("");
    })
  );

  app.get(
    "/admin/whatsapp",
    wrap(async (req, res) => {
      if (!isAdmin(req)) return res.status(404).send("Not found");
      const key = esc(adminKey());
      const msg = String(req.query.msg || "").slice(0, 300);
      if (wa && Date.now() - wa.status().at > 60e3) await wa.refresh().catch((e) => { wa.status().error = e.message; });
      const st = wa ? wa.status() : { list: {}, error: "" };
      let num = null;
      if (wa) num = await wa.numberInfo().catch((e) => ({ error: e.message }));
      const badge = (s) => ({ APPROVED: "✅ Approved", PENDING: "⏳ Review mein", REJECTED: "❌ Rejected", PAUSED: "⏸ Paused", DISABLED: "⛔ Disabled", ERROR: "⚠️ Bhej nahi sake" }[s] || (s ? esc(s) : "— Abhi bheja nahi"));
      const use = { login: "WhatsApp sign-in code", nudge: "Nudge (😅)", locked: "Plan pakka 🔒", remind: "2 ghante baaki ⏳", bill: "Bill ka hissa 🧾", payremind: "Paise yaad dilana 💸", gate: "Gate khul gaya 🎉" };
      const rows = Object.entries(TEMPLATES).map(([k, t]) => {
        const s = st.list[t.name] || {};
        return `<tr><td><b>${use[k]}</b><br><span class="muted small">${t.name} · ${s.category || t.category}</span></td><td>${badge(s.status)}${s.reason && s.reason !== "NONE" ? `<div class="muted small">${esc(s.reason)}</div>` : ""}</td></tr>`;
      }).join("");
      const [log] = await pool.query("SELECT phone, template, ok, error, created_at FROM wa_log ORDER BY id DESC LIMIT 25");
      const [[today]] = await pool.query("SELECT COUNT(*) AS n FROM wa_log WHERE ok = 1 AND created_at > (NOW() - INTERVAL 1 DAY)");
      const fmt = (d) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Karachi" });
      const logRows = log.map((l) => `<tr><td class="small">${fmt(l.created_at)}</td><td class="small">${esc(String(l.phone).replace(/^\+92/, "0").replace(/(\d{4})\d{4}(\d{3})/, "$1••••$2"))}</td><td class="small">${esc(l.template)}</td><td class="small">${l.ok ? "✅" : "❌ " + esc(l.error)}</td></tr>`).join("");
      res.send(page("chalo · WhatsApp", `
${logo()}
<h1 style="margin-top:14px">WhatsApp 💬</h1>
<p class="muted">chalo ke WhatsApp messages: sign-in codes, nudges, reminders aur gate khul gaya.</p>
${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
${!wa ? `<div class="card"><h2>Set nahi hai</h2><p class="muted">Hostinger mein WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID aur WHATSAPP_WABA_ID dalo.</p></div>` : `
${st.error ? `<div class="card" style="border-color:#B91C1C"><b>Meta se baat nahi ho rahi:</b> ${esc(st.error)}<p class="muted small">Token, IDs ya payment method check karo.</p></div>` : ""}
<div class="stats" style="grid-template-columns:repeat(2,1fr)"><div class="stat"><b>${Number(today.n)}</b><span>messages (24 ghante)</span></div><div class="stat"><b>${Object.keys(TEMPLATES).filter((k) => wa.approved(k)).length}/${Object.keys(TEMPLATES).length}</b><span>templates approved</span></div></div>
<div class="card"><h2>Templates</h2>
<p class="muted small" style="margin-top:6px">Meta har template ko approve karta hai (aksar minutes, kabhi 1 din). Jo approved nahi, woh message nahi jata: phir email/app notification jati hai.</p>
<table style="margin-top:10px">${rows}</table>
<form method="post" action="/admin/whatsapp" style="margin-top:12px"><input type="hidden" name="key" value="${key}"><input type="hidden" name="action" value="templates"><button class="btn ghost">Status refresh / baqi templates bhejo</button></form></div>
<div class="card"><h2>Number</h2>
${num && !num.error ? `<p style="margin-top:8px"><b>${esc(num.display_phone_number || "")}</b> · ${esc(num.verified_name || "")}</p>
<p class="muted small">Number: <b>${esc(num.status || "?")}</b> · Display name: <b>${esc(num.name_status || "?")}</b>${num.quality_rating ? " · Quality: " + esc(num.quality_rating) : ""}</p>` : `<p class="muted small" style="margin-top:8px">${esc((num && num.error) || "")}</p>`}
<p class="muted small" style="margin-top:10px">Test message pe <b>"Account not registered"</b> aaye to yahan ek baar register karo. Apna 6 digit PIN chuno aur kahin safe likh lo.</p>
<form method="post" action="/admin/whatsapp" onsubmit="return confirm('Yeh PIN number ka two-step PIN ban jayega. Likh liya?')"><input type="hidden" name="key" value="${key}"><input type="hidden" name="action" value="register">
<div class="row"><div><input name="pin" placeholder="6 digit PIN" inputmode="numeric" maxlength="6" autocomplete="off"></div><div style="flex:0 0 auto"><button class="btn ghost">Register karo</button></div></div></form></div>
<div class="card"><h2>Test message</h2>
<p class="muted small" style="margin-top:6px">Apne number pe ek sample sign-in code bhejta hai, check karne ke liye ke sab theek hai. ("WhatsApp sign-in code" approve hone ke baad chalega.)</p>
<form method="post" action="/admin/whatsapp"><input type="hidden" name="key" value="${key}"><input type="hidden" name="action" value="test">
<div class="row"><div><input name="phone" placeholder="03xx xxxxxxx" inputmode="tel"></div><div style="flex:0 0 auto"><button class="btn">Bhejo</button></div></div></form></div>
<div class="card"><h2>Recent messages</h2>${log.length ? `<table style="margin-top:8px">${logRows}</table>` : '<p class="muted" style="margin-top:8px">Abhi koi nahi.</p>'}</div>`}
`, { wide: true }));
    })
  );

  return { wa, send, sendToUser, enabled: !!wa, approved: (k) => !!wa && wa.approved(k) };
}

module.exports = { mountWhatsApp, makeWhatsApp, TEMPLATES, firstName, param };
