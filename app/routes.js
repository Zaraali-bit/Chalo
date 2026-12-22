// chalo app — sign up (Google, or Apple in the iPhone app) and profile
// Mounted by server.js only when MySQL is connected.
// Needs the environment variable GOOGLE_CLIENT_ID (from Google Cloud Console).
// Store apps: GOOGLE_IOS_CLIENT_ID (iPhone Google sign-in), and Sign in with Apple
// works with no setup beyond the app's bundle ID (see app/native.js).
// WhatsApp sign-in (code on WhatsApp) needs the WHATSAPP_* env vars (see app/whatsapp.js).
const crypto = require("crypto");
const native = require("./native");

const SESSION_COOKIE = "chalo_sid";
const SESSION_DAYS = 60;
const CITIES = ["Islamabad", "Rawalpindi"];

function parseCookies(header) {
  const out = {};
  String(header || "")
    .split(";")
    .forEach((part) => {
      const i = part.indexOf("=");
      if (i === -1) return;
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k) {
        try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
      }
    });
  return out;
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function isHttps(req) {
  return req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

function setSessionCookie(req, res, token) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_DAYS * 24 * 60 * 60}`,
  ];
  if (isHttps(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(req, res) {
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttps(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

// Checks a Google sign-in token with Google. Returns the token's details, or null.
// clientId can be one ID or a list (website + iPhone app + Android app).
async function verifyGoogleToken(idToken, clientId, fetchImpl = fetch) {
  const allowed = [].concat(clientId || []).filter(Boolean);
  if (!idToken || !allowed.length) return null;
  let r;
  try {
    r = await fetchImpl("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken));
  } catch {
    return null;
  }
  if (!r.ok) return null;
  const t = await r.json();
  if (!allowed.includes(t.aud)) return null;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(t.iss)) return null;
  if (!t.exp || Number(t.exp) * 1000 < Date.now()) return null;
  if (!(t.email_verified === true || t.email_verified === "true")) return null;
  if (!t.sub) return null;
  return t;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    photoUrl: u.photo_url,
    university: u.university,
    city: u.city,
    profileDone: !!u.profile_done,
    welcomed: !!u.welcomed_at,
    signin: u.google_sub ? "google" : u.apple_sub ? "apple" : u.phone ? "whatsapp" : "",
    phone: u.phone && u.phone_verified_at ? u.phone : "",
    waUpdates: !!(u.phone && u.phone_verified_at && u.wa_updates),
  };
}

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
}

async function mountApp(app, pool, opts = {}) {
  const clientId = opts.googleClientId !== undefined ? opts.googleClientId : process.env.GOOGLE_CLIENT_ID || "";
  const iosClientId = opts.googleIosClientId !== undefined ? opts.googleIosClientId : process.env.GOOGLE_IOS_CLIENT_ID || "";
  // Tokens from the phone apps' native Google sign-in may name the iPhone/Android client instead of the web one
  const googleAudiences = [clientId, iosClientId]
    .concat(String(process.env.GOOGLE_EXTRA_CLIENT_IDS || "").split(","))
    .map((s) => String(s).trim()).filter(Boolean);
  const verify = opts.verifyGoogleToken || ((tok) => verifyGoogleToken(tok, googleAudiences));
  const appleAudiences = [native.BUNDLE_ID].concat(String(process.env.APPLE_SERVICE_ID || "").split(",")).map((s) => s.trim()).filter(Boolean);
  const verifyApple = opts.verifyAppleToken || ((tok) => native.verifyAppleToken(tok, { audiences: appleAudiences }));

  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    google_sub VARCHAR(64) NULL UNIQUE,
    phone VARCHAR(16) NULL UNIQUE,
    email VARCHAR(190) NOT NULL DEFAULT '',
    name VARCHAR(60) NOT NULL DEFAULT '',
    photo_url VARCHAR(500) NOT NULL DEFAULT '',
    university VARCHAR(80) NOT NULL DEFAULT '',
    city VARCHAR(40) NOT NULL DEFAULT '',
    profile_done TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME NULL
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    INDEX idx_sessions_user (user_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  // When someone finished (or skipped) the welcome screens
  try { await pool.query("ALTER TABLE users ADD COLUMN welcomed_at DATETIME NULL"); } catch (e) { /* already there */ }
  // Sign in with Apple (iPhone app) and account deletion
  try { await pool.query("ALTER TABLE users ADD COLUMN apple_sub VARCHAR(64) NULL UNIQUE"); } catch (e) { /* already there */ }
  try { await pool.query("ALTER TABLE users ADD COLUMN deleted_at DATETIME NULL"); } catch (e) { /* already there */ }
  // WhatsApp: users.phone is only ever set after the person typed the code we sent there
  try { await pool.query("ALTER TABLE users ADD COLUMN phone_verified_at DATETIME NULL"); } catch (e) { /* already there */ }
  try { await pool.query("ALTER TABLE users ADD COLUMN wa_updates TINYINT(1) NOT NULL DEFAULT 1"); } catch (e) { /* already there */ }
  await pool.query(`CREATE TABLE IF NOT EXISTS phone_codes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    phone VARCHAR(16) NOT NULL,
    code_hash CHAR(64) NOT NULL,
    purpose VARCHAR(8) NOT NULL DEFAULT 'signin',
    user_id INT NULL,
    attempts INT NOT NULL DEFAULT 0,
    used_at DATETIME NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_codes_phone (phone, created_at)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  async function currentUser(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token || token.length < 20) return null;
    const [rows] = await pool.query(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > NOW() LIMIT 1`,
      [sha256(token)]
    );
    return rows[0] || null;
  }

  let access = null; // early access gate, mounted below
  const withAccess = async (u) => Object.assign(publicUser(u), { access: access ? access.has(u) : true });

  const wrap = (fn) => (req, res) =>
    fn(req, res).catch((e) => {
      console.error("App error:", e);
      res.status(500).json({ error: "Kuch gadbad ho gayi, dobara try karo 🙏" });
    });

  // WhatsApp messages (sign-in codes, nudges, reminders, gate khul gaya)
  const whatsapp = await require("./whatsapp").mountWhatsApp(app, pool, { wrap, wa: opts.whatsapp });

  app.get("/api/app/config", (req, res) => {
    res.json({ googleClientId: clientId, googleIosClientId: iosClientId, cities: CITIES, whatsappLogin: whatsapp.approved("login") });
  });

  async function startSession(req, res, user) {
    const token = crypto.randomBytes(32).toString("hex");
    await pool.query(
      "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))",
      [sha256(token), user.id, SESSION_DAYS]
    );
    await pool.query("UPDATE users SET last_seen_at = NOW() WHERE id = ?", [user.id]);
    setSessionCookie(req, res, token);
  }

  // Same person, other sign-in: link by verified email if that account has no such sign-in yet
  async function linkByEmail(column, sub, email) {
    if (!email) return;
    const [[hit]] = await pool.query(
      `SELECT id FROM users WHERE email = ? AND ${column} IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1`,
      [email]
    );
    if (hit) await pool.query(`UPDATE users SET ${column} = ? WHERE id = ? AND ${column} IS NULL`, [sub, hit.id]);
  }

  app.post(
    "/api/auth/google",
    wrap(async (req, res) => {
      if (!clientId) return res.status(503).json({ error: "Google sign-in abhi set up nahi hua." });
      const t = await verify(req.body && req.body.credential);
      if (!t) return res.status(401).json({ error: "Google sign-in fail ho gaya, dobara try karo." });

      const email = cleanText(t.email, 190);
      const googleName = cleanText(t.name || t.given_name || "", 60);
      const picture = cleanText(t.picture || "", 500);

      const [[known]] = await pool.query("SELECT id FROM users WHERE google_sub = ?", [t.sub]);
      if (!known) await linkByEmail("google_sub", t.sub, email);

      await pool.query(
        `INSERT INTO users (google_sub, email, name, photo_url) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE email = VALUES(email),
           photo_url = IF(photo_url = '', VALUES(photo_url), photo_url)`,
        [t.sub, email, googleName, picture]
      );
      const [[user]] = await pool.query("SELECT * FROM users WHERE google_sub = ?", [t.sub]);
      await startSession(req, res, user);
      res.json({ user: await withAccess(user) });
    })
  );

  // Sign in with Apple (iPhone app). Apple shares the name only the very first time,
  // so the app sends it along with the token.
  app.post(
    "/api/auth/apple",
    wrap(async (req, res) => {
      const b = req.body || {};
      const t = await verifyApple(b.idToken);
      if (!t) return res.status(401).json({ error: "Apple sign-in fail ho gaya, dobara try karo." });
      const verified = t.email_verified === true || t.email_verified === "true";
      const email = verified ? cleanText(t.email, 190) : "";
      const name = cleanText([b.givenName, b.familyName].filter(Boolean).join(" "), 60);

      const [[known]] = await pool.query("SELECT id FROM users WHERE apple_sub = ?", [t.sub]);
      if (!known) await linkByEmail("apple_sub", t.sub, email);
      await pool.query(
        `INSERT INTO users (apple_sub, email, name) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE email = IF(email = '', VALUES(email), email), name = IF(name = '', VALUES(name), name)`,
        [t.sub, email, name]
      );
      const [[user]] = await pool.query("SELECT * FROM users WHERE apple_sub = ?", [t.sub]);
      await startSession(req, res, user);
      res.json({ user: await withAccess(user) });
    })
  );

  app.get(
    "/api/me",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      res.json({ user: await withAccess(u) });
    })
  );

  app.put(
    "/api/me",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      const b = req.body || {};
      const name = cleanText(b.name, 60);
      const university = cleanText(b.university, 80);
      const city = cleanText(b.city, 40);
      if (name.length < 2) return res.status(400).json({ error: "Naam to batao 🙂" });
      if (!CITIES.includes(city)) return res.status(400).json({ error: "City choose karo" });
      await pool.query(
        "UPDATE users SET name = ?, university = ?, city = ?, profile_done = 1, last_seen_at = NOW() WHERE id = ?",
        [name, university, city, u.id]
      );
      const [[fresh]] = await pool.query("SELECT * FROM users WHERE id = ?", [u.id]);
      res.json({ user: await withAccess(fresh) });
    })
  );

  app.post(
    "/api/me/welcomed",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      await pool.query("UPDATE users SET welcomed_at = NOW() WHERE id = ? AND welcomed_at IS NULL", [u.id]);
      res.json({ ok: true });
    })
  );

  // ---------- WhatsApp code: sign in, or add a number to your account ----------
  const { normalisePK } = require("./access");
  const ipHits = new Map(); // ip → [timestamps] (code requests)
  const codeHash = (phone, code) => sha256("chalo-otp:" + phone + ":" + code);

  async function sendCode(req, res, phone, purpose, userId) {
    if (!whatsapp.approved("login")) return res.status(503).json({ error: "WhatsApp sign-in abhi set up ho raha hai. Thori der mein try karo." });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    const now = Date.now();
    const hits = (ipHits.get(ip) || []).filter((t) => now - t < 3600e3);
    if (hits.length >= 15) return res.status(429).json({ error: "Bohat zyada try ho gaye. Thori der baad karo." });
    const [[c]] = await pool.query(
      `SELECT SUM(created_at > (NOW() - INTERVAL 1 MINUTE)) AS minute, COUNT(*) AS hour
       FROM phone_codes WHERE phone = ? AND created_at > (NOW() - INTERVAL 1 HOUR)`, [phone]);
    if (Number(c.minute) > 0) return res.status(429).json({ error: "Code abhi bheja hai. 1 minute ruko, phir dobara mangwao." });
    if (Number(c.hour) >= 5) return res.status(429).json({ error: "Is number pe bohat code ja chuke. 1 ghante baad try karo." });
    hits.push(now); ipHits.set(ip, hits);
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    await pool.query(
      "INSERT INTO phone_codes (phone, code_hash, purpose, user_id, expires_at) VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))",
      [phone, codeHash(phone, code), purpose, userId || null]);
    const ok = await whatsapp.send(phone, "login", { code }, userId || null);
    if (!ok) return res.status(502).json({ error: "WhatsApp pe code nahi ja saka. Number check karo (is pe WhatsApp hona chahiye) aur dobara try karo." });
    res.json({ ok: true, phone });
  }

  // true, or an error message
  async function checkCode(phone, code, purpose, userId) {
    code = String(code || "").replace(/\D/g, "");
    const [[row]] = await pool.query(
      `SELECT * FROM phone_codes WHERE phone = ? AND purpose = ? AND used_at IS NULL AND expires_at > NOW()
       ${userId ? "AND user_id = ?" : ""} ORDER BY id DESC LIMIT 1`,
      userId ? [phone, purpose, userId] : [phone, purpose]);
    if (!row) return "Code expire ho gaya. Naya code mangwao.";
    if (row.attempts >= 5) return "Bohat ghalat try ho gaye. Naya code mangwao.";
    await pool.query("UPDATE phone_codes SET attempts = attempts + 1 WHERE id = ?", [row.id]);
    const a = Buffer.from(codeHash(phone, code)), b = Buffer.from(row.code_hash);
    if (code.length !== 6 || !crypto.timingSafeEqual(a, b)) return "Code ghalat hai. Dobara dekho.";
    await pool.query("UPDATE phone_codes SET used_at = NOW() WHERE id = ?", [row.id]);
    return true;
  }

  // A verified number on the waitlist = their waitlist place (gate lets them in if their step is open)
  async function afterVerified(u, phone) {
    await access.claimPhone(u.id, phone);
    await access.status(u);
  }

  app.post(
    "/api/auth/whatsapp/start",
    wrap(async (req, res) => {
      const phone = normalisePK((req.body || {}).phone);
      if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
      await sendCode(req, res, phone, "signin", null);
    })
  );

  app.post(
    "/api/auth/whatsapp/verify",
    wrap(async (req, res) => {
      const b = req.body || {};
      const phone = normalisePK(b.phone);
      if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
      const ok = await checkCode(phone, b.code, "signin", null);
      if (ok !== true) return res.status(400).json({ error: ok });
      let [[user]] = await pool.query("SELECT * FROM users WHERE phone = ? AND deleted_at IS NULL", [phone]);
      if (!user) {
        await pool.query("INSERT INTO users (phone, phone_verified_at) VALUES (?, NOW())", [phone]);
        [[user]] = await pool.query("SELECT * FROM users WHERE phone = ?", [phone]);
      } else if (!user.phone_verified_at) {
        await pool.query("UPDATE users SET phone_verified_at = NOW() WHERE id = ?", [user.id]);
        user.phone_verified_at = new Date();
      }
      await afterVerified(user, phone);
      await startSession(req, res, user);
      res.json({ user: await withAccess(user) });
    })
  );

  // Signed-in people (Google/Apple) add their WhatsApp number for nudges and reminders
  app.post(
    "/api/me/phone/start",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      const phone = normalisePK((req.body || {}).phone);
      if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
      const [[other]] = await pool.query("SELECT id FROM users WHERE phone = ? AND id <> ?", [phone, u.id]);
      if (other) return res.status(409).json({ error: "Yeh number kisi aur chalo account pe hai. Us account se WhatsApp ke zariye sign in karo." });
      await sendCode(req, res, phone, "link", u.id);
    })
  );

  app.post(
    "/api/me/phone/verify",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      const b = req.body || {};
      const phone = normalisePK(b.phone);
      if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });
      const ok = await checkCode(phone, b.code, "link", u.id);
      if (ok !== true) return res.status(400).json({ error: ok });
      const [[other]] = await pool.query("SELECT id FROM users WHERE phone = ? AND id <> ?", [phone, u.id]);
      if (other) return res.status(409).json({ error: "Yeh number kisi aur chalo account pe hai." });
      await pool.query("UPDATE users SET phone = ?, phone_verified_at = NOW(), wa_updates = 1 WHERE id = ?", [phone, u.id]);
      const [[fresh]] = await pool.query("SELECT * FROM users WHERE id = ?", [u.id]);
      await afterVerified(fresh, phone);
      res.json({ user: await withAccess(fresh) });
    })
  );

  // WhatsApp updates on/off (sign-in codes always work)
  app.post(
    "/api/me/whatsapp",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      await pool.query("UPDATE users SET wa_updates = ? WHERE id = ?", [(req.body || {}).on ? 1 : 0, u.id]);
      const [[fresh]] = await pool.query("SELECT * FROM users WHERE id = ?", [u.id]);
      res.json({ user: await withAccess(fresh) });
    })
  );

  // Delete account (required by the App Store and Play Store). Removes sign-in, name, email,
  // photo, phone links, notifications and the person's chat messages/photos/voice notes.
  // Plans they were part of stay for their friends, showing "Deleted user".
  app.post(
    "/api/me/delete",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Not signed in" });
      if (String((req.body || {}).confirm || "").toLowerCase() !== "delete") return res.status(400).json({ error: "Confirm karo" });
      const id = u.id;
      const run = async (sql) => { try { await pool.query(sql, [id]); } catch (e) { if (!/doesn't exist/.test(e.message)) throw e; } };
      await run("UPDATE plan_messages SET deleted_at = COALESCE(deleted_at, NOW()), body = '' WHERE user_id = ? AND kind <> 'system'");
      await run("DELETE FROM plan_media WHERE user_id = ?");
      await run("DELETE FROM message_reactions WHERE user_id = ?");
      await run("DELETE FROM notifications WHERE user_id = ?");
      await run("DELETE FROM push_subs WHERE user_id = ?");
      await run("DELETE FROM native_push WHERE user_id = ?");
      await run("DELETE FROM phone_codes WHERE user_id = ?");
      await run("UPDATE waitlist SET claimed_by = NULL WHERE claimed_by = ?");
      await pool.query(
        `UPDATE users SET google_sub = NULL, apple_sub = NULL, phone = NULL, phone_verified_at = NULL, email = '', name = 'Deleted user',
           photo_url = '', university = '', city = '', profile_done = 0, deleted_at = NOW() WHERE id = ?`,
        [id]
      );
      await pool.query("DELETE FROM sessions WHERE user_id = ?", [id]);
      clearSessionCookie(req, res);
      res.json({ ok: true });
    })
  );

  app.post(
    "/api/auth/logout",
    wrap(async (req, res) => {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (token) await pool.query("DELETE FROM sessions WHERE token_hash = ?", [sha256(token)]);
      clearSessionCookie(req, res);
      res.json({ ok: true });
    })
  );

  // Early access gate: app features below only work for people who are inside
  access = await require("./access").mountAccess(app, pool, { currentUser, wrap, whatsapp });
  const inside = access.insideUser;

  // Phone notifications for the store apps (needs FCM/APNs env vars; otherwise does nothing)
  const { sendNative } = await native.mountNative(app, pool, { currentUser: inside, wrap });

  // Plans (create, share link, join)
  const { notify, mailAdmin } = await require("./push").mountPush(app, pool, { currentUser: inside, wrap, sendNative, whatsapp });
  const { system } = await require("./chat").mountChat(app, pool, { currentUser: inside, wrap, notify, mailAdmin });
  const partners = await require("./partners").mountPartners(app, pool, { currentUser: inside, wrap, system });
  await require("./plans").mountPlans(app, pool, { currentUser: inside, wrap, notify, system, partners });

  // Admin: numbers for Zara (/admin/stats?key=ADMIN_KEY)
  await require("./stats").mountStats(app, pool, { wrap });

  // Admin: how many app users (same ADMIN_KEY as the waitlist)
  app.get(
    "/admin/users.csv",
    wrap(async (req, res) => {
      const key = process.env.ADMIN_KEY || "";
      if (!key || req.query.key !== key) return res.status(404).send("Not found");
      const [rows] = await pool.query(
        "SELECT id, name, email, university, city, created_at FROM users ORDER BY id"
      );
      const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
      const lines = [["#", "Name", "Email", "University", "City", "Joined"]].concat(
        rows.map((r) => [r.id, r.name, r.email, r.university, r.city, new Date(r.created_at).toISOString()])
      );
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", "attachment; filename=chalo-users.csv");
      res.send(lines.map((r) => r.map(esc).join(",")).join("\n"));
    })
  );
}

module.exports = { mountApp, verifyGoogleToken, parseCookies, publicUser, CITIES };
