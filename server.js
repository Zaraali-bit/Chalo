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

// ---------- JSON file storage (fallback) ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const loadFile = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return []; } };
const saveFile = (list) => fs.writeFileSync(FILE, JSON.stringify(list, null, 2));

const fileStore = {
  name: "file",
  async count() { return loadFile().length; },
  async all() { return loadFile(); },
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
    },
    async count() {
      const [rows] = await pool.query("SELECT COUNT(*) AS n FROM waitlist");
      return rows[0].n;
    },
    async all() {
      const [rows] = await pool.query("SELECT name, phone, city, joined_at FROM waitlist ORDER BY id");
      return rows.map((r) => ({ name: r.name, phone: r.phone, city: r.city, at: new Date(r.joined_at).toISOString() }));
    },
    async add({ name, phone, city }) {
      const [res] = await pool.query(
        "INSERT IGNORE INTO waitlist (name, phone, city) VALUES (?, ?, ?)",
        [name, phone, city]
      );
      const [[row]] = await pool.query("SELECT id FROM waitlist WHERE phone = ?", [phone]);
      const [[pos]] = await pool.query("SELECT COUNT(*) AS n FROM waitlist WHERE id <= ?", [row.id]);
      return { position: pos.n, already: res.affectedRows === 0 };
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

function notifySignup({ name, phone, city, position }) {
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
      <b>Joined:</b> ${when} (PKT)<br><br>
      Total on the waitlist: <b>${position}</b>
    </div>
  </div>`;
  mailer
    .sendMail({
      from: `"chalo · Plans that actually happen" <${process.env.SMTP_USER}>`,
      to,
      subject: `🎉 New waitlist sign-up #${position}: ${name}`,
      text: `New sign-up #${position}\nName: ${name}\nWhatsApp: ${phone}\nCity: ${city || "-"}\nJoined: ${when} (PKT)`,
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
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/api/count", async (req, res) => {
  try { res.json({ count: await store.count() }); }
  catch (e) { console.error(e); res.json({ count: 0 }); }
});

app.post("/api/waitlist", async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60);
  const phone = normalisePK(req.body.phone);
  const city = String(req.body.city || "").trim().slice(0, 40);
  if (name.length < 2) return res.status(400).json({ error: "Naam to batao 🙂" });
  if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
  try {
    const result = await store.add({ name, phone, city });
    res.json(result);
    if (!result.already) notifySignup({ name, phone, city, position: result.position });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Kuch gadbad ho gayi, dobara try karo 🙏" });
  }
});

// Download the list as CSV: https://getchalo.pk/admin/waitlist.csv?key=YOUR_ADMIN_KEY
app.get("/admin/waitlist.csv", async (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(404).send("Not found");
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const list = await store.all();
  const rows = [["#", "Name", "WhatsApp", "City", "Joined"]].concat(
    list.map((p, i) => [i + 1, p.name, p.phone, p.city, p.at])
  );
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", "attachment; filename=chalo-waitlist.csv");
  res.send(rows.map((r) => r.map(esc).join(",")).join("\n"));
});

// Quick check of which storage is in use: /admin/status?key=YOUR_ADMIN_KEY
app.get("/admin/status", async (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(404).send("Not found");
  res.json({ storage: store.name, count: await store.count(), emailAlerts: mailer ? "on" : "off", app: appStatus });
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
