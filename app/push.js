// chalo app — phone notifications (web push + store app via app/native.js) with email as the backup.
//
// How it works: a phone that said "Allow" gives us an address (endpoint) at Google/Apple/Mozilla.
// To notify, we send an empty "ping" there, signed with our VAPID key so they know it's us.
// The phone wakes /app/sw.js, which fetches the actual message from /api/notifications/latest.
// No message text travels through Google/Apple, so no extra encryption library is needed.
const crypto = require("crypto");

const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /\.push\.apple\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function allowedEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint || ""));
    return u.protocol === "https:" && PUSH_HOSTS.some((re) => re.test(u.hostname)) && String(endpoint).length < 1000;
  } catch (e) {
    return false;
  }
}

function makeVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const pub = publicKey.export({ format: "jwk" });
  return { d: jwk.d, x: pub.x, y: pub.y };
}

function vapidHeader(keys, endpoint, subject) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const key = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", d: keys.d, x: keys.x, y: keys.y }, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(header + "." + claims), { key, dsaEncoding: "ieee-p1363" });
  const jwt = header + "." + claims + "." + b64url(sig);
  return "vapid t=" + jwt + ", k=" + publicKeyB64(keys);
}
function publicKeyB64(keys) {
  // Uncompressed P-256 point: 0x04 || X || Y
  return b64url(Buffer.concat([Buffer.from([4]), Buffer.from(keys.x, "base64url"), Buffer.from(keys.y, "base64url")]));
}

function makeMailer() {
  if (!(process.env.SMTP_USER && process.env.SMTP_PASS)) return null;
  try {
    const nodemailer = require("nodemailer");
    const port = Number(process.env.SMTP_PORT || 465);
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.hostinger.com",
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  } catch (e) {
    return null;
  }
}

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function mountPush(app, pool, { currentUser, wrap, fetchImpl, mailer: mailerOverride, sendNative, whatsapp }) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const mailer = mailerOverride !== undefined ? mailerOverride : makeMailer();

  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    k VARCHAR(40) PRIMARY KEY,
    v TEXT NOT NULL
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS push_subs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    endpoint_hash CHAR(64) NOT NULL UNIQUE,
    endpoint TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_push_user (user_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS notifications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    sender_id INT NULL,
    plan_id INT NULL,
    kind VARCHAR(12) NOT NULL DEFAULT '',
    title VARCHAR(120) NOT NULL,
    body VARCHAR(300) NOT NULL DEFAULT '',
    url VARCHAR(200) NOT NULL DEFAULT '/app/',
    channel VARCHAR(8) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    seen_at DATETIME NULL,
    INDEX idx_notif_user (user_id, seen_at),
    INDEX idx_notif_pair (sender_id, user_id, plan_id, kind)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  // VAPID key: made once and kept in the database, so there's nothing to set up in Hostinger.
  let keys = null;
  const [[row]] = await pool.query("SELECT v FROM app_settings WHERE k = 'vapid'");
  if (row) keys = JSON.parse(row.v);
  else {
    keys = makeVapidKeys();
    await pool.query("INSERT IGNORE INTO app_settings (k, v) VALUES ('vapid', ?)", [JSON.stringify(keys)]);
    const [[again]] = await pool.query("SELECT v FROM app_settings WHERE k = 'vapid'");
    if (again) keys = JSON.parse(again.v);
  }
  const subject = "mailto:" + (process.env.SMTP_USER || "support@getchalo.pk");

  async function pingUser(userId) {
    const [subs] = await pool.query("SELECT id, endpoint FROM push_subs WHERE user_id = ?", [userId]);
    let ok = 0;
    for (const s of subs) {
      try {
        const r = await doFetch(s.endpoint, {
          method: "POST",
          headers: { Authorization: vapidHeader(keys, s.endpoint, subject), TTL: "86400", Urgency: "high", "Content-Length": "0" },
        });
        if (r.status === 404 || r.status === 410) await pool.query("DELETE FROM push_subs WHERE id = ?", [s.id]);
        else if (r.status >= 200 && r.status < 300) ok++;
        else console.error("Push failed", r.status);
      } catch (e) {
        console.error("Push error", e.message);
      }
    }
    return ok > 0;
  }

  async function emailUser(userId, n) {
    if (!mailer) return false;
    const [[u]] = await pool.query("SELECT email, name FROM users WHERE id = ?", [userId]);
    if (!u || !u.email) return false;
    const link = "https://getchalo.pk" + n.url;
    try {
      await mailer.sendMail({
        from: `"chalo · Plans that actually happen" <${process.env.SMTP_USER}>`,
        to: u.email,
        subject: n.title,
        text: `${n.body}\n\nKholo: ${link}\n\n— chalo? · getchalo.pk`,
        html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;border:3px solid #111014;border-radius:18px;background:#FAF7F2">
<div style="font:800 26px Arial;color:#111014">chalo<span style="color:#7C3AED">?</span></div>
<h2 style="font:800 20px Arial;color:#111014;margin:18px 0 8px">${esc(n.title)}</h2>
<p style="font:16px/1.5 Arial;color:#333">${esc(n.body)}</p>
<a href="${esc(link)}" style="display:inline-block;margin-top:12px;background:#D4FF3A;color:#111014;border:2px solid #111014;border-radius:12px;padding:12px 20px;font:800 16px Arial;text-decoration:none">Plan kholo →</a>
<p style="font:12px Arial;color:#888;margin-top:22px">Plan banta hai. Phir cancel. Ab nahi. · getchalo.pk</p></div>`,
      });
      return true;
    } catch (e) {
      console.error("Nudge email failed:", e.message);
      return false;
    }
  }

  // Save a notification and deliver it: phone notification first; if they have none, WhatsApp
  // (for plan messages that have a WhatsApp template, n.wa); then email if allowed.
  // Returns "push", "whatsapp", "email" or "none".
  async function notify(userId, n, { emailFallback = true } = {}) {
    const [r] = await pool.query(
      "INSERT INTO notifications (user_id, sender_id, plan_id, kind, title, body, url) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [userId, n.senderId || null, n.planId || null, n.kind || "", String(n.title).slice(0, 120), String(n.body || "").slice(0, 300), n.url || "/app/"]
    );
    let channel = "none";
    // Browser/PWA phones get a ping; store-app phones get the text through Google/Apple
    const web = await pingUser(userId);
    const inApp = sendNative ? await sendNative(userId, { title: n.title, body: n.body || "", url: n.url || "/app/", tag: "n" + r.insertId }).catch(() => false) : false;
    if (web || inApp) channel = "push";
    else if (n.wa && whatsapp && (await whatsapp.sendToUser(userId, n.wa.key, n.wa).catch(() => false))) channel = "whatsapp";
    else if (emailFallback && (await emailUser(userId, n))) channel = "email";
    await pool.query("UPDATE notifications SET channel = ? WHERE id = ?", [channel, r.insertId]);
    return channel;
  }

  app.get("/api/push/key", (req, res) => res.json({ publicKey: publicKeyB64(keys) }));

  app.post(
    "/api/push/subscribe",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Pehle sign in karo" });
      const endpoint = String((req.body || {}).endpoint || "");
      if (!allowedEndpoint(endpoint)) return res.status(400).json({ error: "Yeh notification address sahi nahi hai" });
      const h = sha256(endpoint);
      // One phone belongs to whoever is signed in on it now
      await pool.query("DELETE FROM push_subs WHERE endpoint_hash = ? AND user_id <> ?", [h, u.id]);
      await pool.query("INSERT IGNORE INTO push_subs (user_id, endpoint_hash, endpoint) VALUES (?, ?, ?)", [u.id, h, endpoint]);
      res.json({ ok: true });
    })
  );

  app.post(
    "/api/push/unsubscribe",
    wrap(async (req, res) => {
      const endpoint = String((req.body || {}).endpoint || "");
      if (endpoint) await pool.query("DELETE FROM push_subs WHERE endpoint_hash = ?", [sha256(endpoint)]);
      res.json({ ok: true });
    })
  );

  // The phone's helper (sw.js) asks for what to show when it gets a ping
  app.get(
    "/api/notifications/latest",
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const u = await currentUser(req);
      if (!u) return res.json({ notifications: [] });
      const [rows] = await pool.query(
        `SELECT id, title, body, url FROM notifications
         WHERE user_id = ? AND seen_at IS NULL AND created_at > (NOW() - INTERVAL 2 DAY) ORDER BY id DESC LIMIT 3`,
        [u.id]
      );
      if (rows.length) await pool.query(`UPDATE notifications SET seen_at = NOW() WHERE id IN (${rows.map(() => "?").join(",")})`, rows.map((r) => r.id));
      res.json({ notifications: rows });
    })
  );

  // Email to the chalo team (reports from PlanChat)
  async function mailAdmin(subject, text) {
    const to = process.env.NOTIFY_TO || process.env.SMTP_USER;
    if (!mailer || !to) return false;
    try {
      await mailer.sendMail({ from: `"chalo app" <${process.env.SMTP_USER}>`, to, subject, text });
      return true;
    } catch (e) {
      console.error("Admin mail failed:", e.message);
      return false;
    }
  }

  return { notify, mailAdmin };
}

module.exports = { mountPush, allowedEndpoint, vapidHeader, makeVapidKeys, publicKeyB64 };
