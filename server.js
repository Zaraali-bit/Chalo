// chalo — coming soon + waitlist
// Run: npm install && npm start
// Storage: MySQL when DB_HOST/DB_USER/DB_PASSWORD/DB_NAME are set (safe from redeploys),
// otherwise falls back to data/waitlist.json like before.
const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const FILE = path.join(DATA_DIR, "waitlist.json");
const ADMIN_KEY = process.env.ADMIN_KEY || ""; // set this in Hostinger to download the list
const REF_GOAL = 3; // friends to bring for early access
const REF_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
function makeRefCode() {
  const b = require("crypto").randomBytes(6);
  let s = "";
  for (let i = 0; i < 6; i++) s += REF_CHARS[b[i] % REF_CHARS.length];
  return s;
}
const cleanRef = (v) => (/^[a-z2-9]{6}$/.test(String(v || "").toLowerCase()) ? String(v).toLowerCase() : null);

// ---------- JSON file storage (fallback) ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const loadFile = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return []; } };
const saveFile = (list) => fs.writeFileSync(FILE, JSON.stringify(list, null, 2));

const fileStore = {
  name: "file",
  async count() { return loadFile().length; },
  async all() { return loadFile(); },
  async status() { return null; },
  async top() { return []; },
  async add({ name, phone, city }) {
    const list = loadFile();
    const i = list.findIndex((p) => p.phone === phone);
    if (i !== -1) return { position: i + 1, already: true };
    list.push({ name, phone, city, at: new Date().toISOString() });
    saveFile(list);
    return { position: list.length, already: false };
  },
};

// ---------- MySQL storage ----------
function makeMysqlStore() {
  const mysql = require("mysql2/promise");
  const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 5,
    charset: "utf8mb4",
  });

  async function setCode(id) {
    for (let i = 0; i < 6; i++) {
      try {
        const code = makeRefCode();
        await pool.query("UPDATE waitlist SET ref_code = ? WHERE id = ? AND ref_code IS NULL", [code, id]);
        return;
      } catch (e) {
        if (!(e && e.code === "ER_DUP_ENTRY")) throw e;
      }
    }
  }
  async function info(id) {
    const [[row]] = await pool.query(
      `SELECT w.id, w.name, w.ref_code,
         (SELECT COUNT(*) FROM waitlist x WHERE x.id <= w.id) AS position,
         (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs
       FROM waitlist w WHERE w.id = ?`,
      [id]
    );
    return row;
  }

  return {
    name: "mysql",
    pool,
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS waitlist (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(60) NOT NULL,
        phone VARCHAR(16) NOT NULL UNIQUE,
        city VARCHAR(40) NOT NULL DEFAULT '',
        joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      // One-time import of anyone already in data/waitlist.json, in their original order
      const old = loadFile();
      for (const p of old) {
        await pool.query(
          "INSERT IGNORE INTO waitlist (name, phone, city, joined_at) VALUES (?, ?, ?, ?)",
          [p.name, p.phone, p.city || "", new Date(p.at || Date.now())]
        );
      }
      if (old.length) console.log(`Imported ${old.length} people from waitlist.json`);
      // Referrals: each person gets their own link code
      for (const col of ["ref_code VARCHAR(12) NULL UNIQUE", "referred_by INT NULL"]) {
        try { await pool.query("ALTER TABLE waitlist ADD COLUMN " + col); }
        catch (e) { if (!(e && (e.code === "ER_DUP_FIELDNAME" || e.errno === 1060))) throw e; }
      }
      const [missing] = await pool.query("SELECT id FROM waitlist WHERE ref_code IS NULL");
      for (const r of missing) await setCode(r.id);
    },
    async count() {
      const [rows] = await pool.query("SELECT COUNT(*) AS n FROM waitlist");
      return rows[0].n;
    },
    async all() {
      const [rows] = await pool.query(
        `SELECT w.name, w.phone, w.city, w.joined_at, w.ref_code, i.name AS invited_by,
           (SELECT COUNT(*) FROM waitlist r WHERE r.referred_by = w.id) AS refs
         FROM waitlist w LEFT JOIN waitlist i ON i.id = w.referred_by ORDER BY w.id`
      );
      return rows.map((r) => ({ name: r.name, phone: r.phone, city: r.city, at: new Date(r.joined_at).toISOString(),
        refCode: r.ref_code || "", invitedBy: r.invited_by || "", refs: Number(r.refs) }));
    },
    async add({ name, phone, city, ref }) {
      let referrer = null;
      if (ref) {
        const [[r]] = await pool.query("SELECT id, phone, name FROM waitlist WHERE ref_code = ?", [ref]);
        if (r && r.phone !== phone) referrer = r;
      }
      const [res] = await pool.query(
        "INSERT IGNORE INTO waitlist (name, phone, city, referred_by) VALUES (?, ?, ?, ?)",
        [name, phone, city, referrer ? referrer.id : null]
      );
      const [[row]] = await pool.query("SELECT id, ref_code FROM waitlist WHERE phone = ?", [phone]);
      if (!row.ref_code) await setCode(row.id);
      const me = await info(row.id);
      return {
        position: Number(me.position), already: res.affectedRows === 0,
        refCode: me.ref_code, refCount: Number(me.refs), refGoal: REF_GOAL,
        invitedBy: res.affectedRows && referrer ? referrer.name : null,
      };
    },
    // Public status for someone's own link: first name and how many friends they brought
    async status(code) {
      const [[row]] = await pool.query("SELECT id FROM waitlist WHERE ref_code = ?", [code]);
      if (!row) return null;
      const me = await info(row.id);
      return { firstName: String(me.name).trim().split(/\s+/)[0], position: Number(me.position), refCount: Number(me.refs), refGoal: REF_GOAL };
    },
    async top(n = 10) {
      const [rows] = await pool.query(
        `SELECT w.name, w.phone, COUNT(r.id) AS refs FROM waitlist w JOIN waitlist r ON r.referred_by = w.id
         GROUP BY w.id ORDER BY refs DESC, w.id LIMIT ?`,
        [n]
      );
      return rows.map((r) => ({ name: r.name, phone: r.phone, friends: Number(r.refs) }));
    },
  };
}

// ---------- New sign-up email alerts ----------
// Set SMTP_USER (e.g. support@getchalo.pk) and SMTP_PASS in Hostinger to turn this on.
// Optional: NOTIFY_TO = where alerts go (defaults to SMTP_USER). SMTP_HOST/SMTP_PORT default to Hostinger's.
let mailer = null;
if (process.env.SMTP_USER && process.env.SMTP_PASS) {
  try {
    const nodemailer = require("nodemailer");
    const port = Number(process.env.SMTP_PORT || 465);
    mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.hostinger.com",
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    console.log("Sign-up email alerts: on");
  } catch (e) {
    console.error("Sign-up email alerts could not start:", e.message);
  }
}

function notifySignup({ name, phone, city, position, invitedBy }) {
  if (!mailer) return;
  const to = process.env.NOTIFY_TO || process.env.SMTP_USER;
  const wa = "https://wa.me/" + phone.replace("+", "");
  const when = new Date().toLocaleString("en-GB", { timeZone: "Asia/Karachi" });
  const html = `
  <div style="font-family:Arial,sans-serif;max-width:480px;border:3px solid #111014;border-radius:16px;overflow:hidden">
    <div style="background:#7C3AED;color:#fff;padding:18px 22px;font-size:20px;font-weight:bold">
      🎉 Naya banda line mein! <span style="color:#D4FF3A">#${position}</span>
    </div>
    <div style="padding:18px 22px;font-size:15px;line-height:1.7;color:#111014">
      <b>Name:</b> ${escapeHtml(name)}<br>
      <b>WhatsApp:</b> <a href="${wa}">${phone}</a><br>
      ${city ? `<b>City:</b> ${escapeHtml(city)}<br>` : ""}
      ${invitedBy ? `<b>Invited by:</b> ${escapeHtml(invitedBy)} 🙌<br>` : ""}
      <b>Joined:</b> ${when} (PKT)<br><br>
      Total on the waitlist: <b>${position}</b>
    </div>
  </div>`;
  mailer
    .sendMail({
      from: `"chalo · Plans that actually happen" <${process.env.SMTP_USER}>`,
      to,
      subject: `🎉 New waitlist sign-up #${position}: ${name}`,
      text: `New sign-up #${position}\nName: ${name}\nWhatsApp: ${phone}\nCity: ${city || "-"}${invitedBy ? "\nInvited by: " + invitedBy : ""}\nJoined: ${when} (PKT)`,
      html,
    })
    .catch((e) => console.error("Sign-up email failed:", e.message));
}

function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const useMysql = !!(process.env.DB_HOST && process.env.DB_USER && process.env.DB_NAME);
let store = fileStore;
let appStatus = "off (needs MySQL)";

// Accepts 03xxxxxxxxx, 3xxxxxxxxx, +923xxxxxxxxx, 00923xxxxxxxxx
function normalisePK(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+92")) d = d.slice(3);
  else if (d.startsWith("0092")) d = d.slice(4);
  else if (d.startsWith("92") && d.length === 12) d = d.slice(2);
  else if (d.startsWith("0")) d = d.slice(1);
  return /^3\d{9}$/.test(d) ? "+92" + d : null;
}

app.use(express.json({ limit: "10kb" }));
// App links for the store apps (getchalo.pk/app/... opens the installed app)
require("./app/native").mountWellKnown(app);
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/api/count", async (req, res) => {
  try { res.json({ count: await store.count() }); }
  catch (e) { console.error(e); res.json({ count: 0 }); }
});

app.post("/api/waitlist", async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60);
  const phone = normalisePK(req.body.phone);
  const city = String(req.body.city || "").trim().slice(0, 40);
  const ref = cleanRef(req.body.ref);
  if (name.length < 2) return res.status(400).json({ error: "Naam to batao 🙂" });
  if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
  try {
    const result = await store.add({ name, phone, city, ref });
    const { invitedBy, ...out } = result;
    res.json(out);
    if (!result.already) notifySignup({ name, phone, city, position: result.position, invitedBy });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Kuch gadbad ho gayi, dobara try karo 🙏" });
  }
});

// Someone's own referral link status (first name + friends brought)
app.get("/api/waitlist/status", async (req, res) => {
  const code = cleanRef(req.query.code);
  if (!code) return res.status(404).json({ error: "Not found" });
  try {
    const st = await store.status(code);
    if (!st) return res.status(404).json({ error: "Not found" });
    res.setHeader("Cache-Control", "no-store");
    res.json(st);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Kuch gadbad ho gayi" });
  }
});

// Download the list as CSV: https://getchalo.pk/admin/waitlist.csv?key=YOUR_ADMIN_KEY
app.get("/admin/waitlist.csv", async (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(404).send("Not found");
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const list = await store.all();
  const rows = [["#", "Name", "WhatsApp", "City", "Joined", "Friends brought", "Invited by", "Ref code"]].concat(
    list.map((p, i) => [i + 1, p.name, p.phone, p.city, p.at, p.refs || 0, p.invitedBy || "", p.refCode || ""])
  );
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", "attachment; filename=chalo-waitlist.csv");
  res.send(rows.map((r) => r.map(esc).join(",")).join("\n"));
});

// Quick check of which storage is in use: /admin/status?key=YOUR_ADMIN_KEY
app.get("/admin/status", async (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(404).send("Not found");
  res.json({ storage: store.name, count: await store.count(), emailAlerts: mailer ? "on" : "off", app: appStatus, topInviters: await store.top(10) });
});

(async () => {
  if (useMysql) {
    try {
      const m = makeMysqlStore();
      await m.init();
      store = m;
      console.log("Waitlist storage: MySQL");
      // The app (sign up + profile) lives at /app and only runs with MySQL.
      // If it fails to start, the coming-soon page and waitlist keep working.
      try {
        await require("./app/routes").mountApp(app, m.pool);
        appStatus = process.env.GOOGLE_CLIENT_ID ? "on" : "on (GOOGLE_CLIENT_ID missing)";
        console.log("App: " + appStatus);
      } catch (e) {
        appStatus = "error: " + e.message;
        console.error("App could not start:", e);
      }
    } catch (e) {
      console.error("MySQL not reachable, using waitlist.json instead:", e.message);
    }
  } else {
    console.log("Waitlist storage: waitlist.json (set DB_* variables to use MySQL)");
  }
  if (!appStatus.startsWith("on")) {
    app.use(["/api/me", "/api/auth", "/api/app"], (req, res) =>
      res.status(503).json({ error: "App abhi available nahi hai." })
    );
  }
  app.listen(PORT, () => console.log(`chalo is live on port ${PORT}`));
})();
