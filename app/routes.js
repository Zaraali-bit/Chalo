// chalo app — sign up (Google) and profile
// Mounted by server.js only when MySQL is connected.
// Needs the environment variable GOOGLE_CLIENT_ID (from Google Cloud Console).
const crypto = require("crypto");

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
async function verifyGoogleToken(idToken, clientId, fetchImpl = fetch) {
  if (!idToken || !clientId) return null;
  let r;
  try {
    r = await fetchImpl("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken));
  } catch {
    return null;
  }
  if (!r.ok) return null;
  const t = await r.json();
  if (t.aud !== clientId) return null;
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
  };
}

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
}

async function mountApp(app, pool, opts = {}) {
  const clientId = opts.googleClientId !== undefined ? opts.googleClientId : process.env.GOOGLE_CLIENT_ID || "";
  const verify = opts.verifyGoogleToken || ((tok) => verifyGoogleToken(tok, clientId));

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

  app.get("/api/app/config", (req, res) => {
    res.json({ googleClientId: clientId, cities: CITIES });
  });

  app.post(
    "/api/auth/google",
    wrap(async (req, res) => {
      if (!clientId) return res.status(503).json({ error: "Google sign-in abhi set up nahi hua." });
      const t = await verify(req.body && req.body.credential);
      if (!t) return res.status(401).json({ error: "Google sign-in fail ho gaya, dobara try karo." });

      const email = cleanText(t.email, 190);
      const googleName = cleanText(t.name || t.given_name || "", 60);
      const picture = cleanText(t.picture || "", 500);

      await pool.query(
        `INSERT INTO users (google_sub, email, name, photo_url) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE email = VALUES(email),
           photo_url = IF(photo_url = '', VALUES(photo_url), photo_url)`,
        [t.sub, email, googleName, picture]
      );
      const [[user]] = await pool.query("SELECT * FROM users WHERE google_sub = ?", [t.sub]);

      const token = crypto.randomBytes(32).toString("hex");
      await pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))",
        [sha256(token), user.id, SESSION_DAYS]
      );
      await pool.query("UPDATE users SET last_seen_at = NOW() WHERE id = ?", [user.id]);
      setSessionCookie(req, res, token);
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
  access = await require("./access").mountAccess(app, pool, { currentUser, wrap });
  const inside = access.insideUser;

  // Plans (create, share link, join)
  const { notify, mailAdmin } = await require("./push").mountPush(app, pool, { currentUser: inside, wrap });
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
