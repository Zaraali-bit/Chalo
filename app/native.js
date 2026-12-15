// chalo store apps (App Store + Play Store) — server side.
//
// 1) Phone notifications for the native app:
//    - Android through Firebase Cloud Messaging (FCM HTTP v1)
//    - iPhone straight through Apple (APNs, HTTP/2)
//    Unlike web push, the text travels inside the notification, so the phone can show it
//    even when chalo is closed.
// 2) Sign in with Apple: checks the identity token Apple gives the iPhone app.
// 3) App links: /.well-known files so getchalo.pk/app/... links open the app.
//
// Everything is optional: with no env vars set, nothing here sends anything and the
// website keeps working exactly as before.
//
// Env vars (Hostinger):
//   FCM_SERVICE_ACCOUNT   Firebase service account JSON (raw JSON or base64 of it)
//   APNS_KEY              Apple .p8 key file contents (newlines may be written as \n), or base64 of it
//   APNS_KEY_ID           10-character key ID of that .p8 key
//   APPLE_TEAM_ID         10-character Apple Developer Team ID
//   APP_BUNDLE_ID         defaults to pk.getchalo.app
//   ANDROID_CERT_SHA256   SHA-256 fingerprint(s) of the Play signing key, comma separated
const crypto = require("crypto");
const http2 = require("http2");

const BUNDLE_ID = process.env.APP_BUNDLE_ID || "pk.getchalo.app";
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

// Env values pasted into a hosting panel lose their newlines; accept raw, \n-escaped or base64.
function readSecret(v) {
  let s = String(v || "").trim();
  if (!s) return "";
  if (!s.includes("-----BEGIN") && !s.startsWith("{")) {
    try {
      const d = Buffer.from(s, "base64").toString("utf8");
      if (d.includes("-----BEGIN") || d.trim().startsWith("{")) s = d.trim();
    } catch (e) { /* not base64 */ }
  }
  // JSON keeps its own \n escapes (JSON.parse handles them); a bare PEM needs real newlines
  return s.startsWith("{") ? s : s.replace(/\\n/g, "\n");
}

function decodeJwt(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")),
      payload: JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")),
      signed: parts[0] + "." + parts[1],
      sig: Buffer.from(parts[2], "base64url"),
    };
  } catch (e) {
    return null;
  }
}

// ---------- Sign in with Apple ----------
let appleKeys = { at: 0, keys: [] };
async function appleJwks(fetchImpl, force) {
  if (!force && appleKeys.keys.length && Date.now() - appleKeys.at < 6 * 3600e3) return appleKeys.keys;
  const r = await fetchImpl("https://appleid.apple.com/auth/keys");
  if (!r.ok) throw new Error("Apple keys " + r.status);
  const d = await r.json();
  appleKeys = { at: Date.now(), keys: d.keys || [] };
  return appleKeys.keys;
}

// Returns the token's claims, or null. audiences: the bundle ID(s) allowed.
async function verifyAppleToken(idToken, { audiences = [BUNDLE_ID], fetchImpl = fetch, now = Date.now() } = {}) {
  const t = decodeJwt(idToken);
  if (!t || t.header.alg !== "RS256" || !t.header.kid) return null;
  let keys;
  try {
    keys = await appleJwks(fetchImpl);
    if (!keys.find((k) => k.kid === t.header.kid)) keys = await appleJwks(fetchImpl, true); // Apple rotated keys
  } catch (e) {
    console.error("Apple sign-in keys:", e.message);
    return null;
  }
  const jwk = keys.find((k) => k.kid === t.header.kid);
  if (!jwk) return null;
  const ok = crypto.verify("RSA-SHA256", Buffer.from(t.signed), crypto.createPublicKey({ key: jwk, format: "jwk" }), t.sig);
  if (!ok) return null;
  const p = t.payload;
  if (p.iss !== "https://appleid.apple.com") return null;
  if (!audiences.includes(p.aud)) return null;
  if (!p.exp || Number(p.exp) * 1000 < now) return null;
  if (!p.sub) return null;
  return p;
}

// ---------- Android: Firebase Cloud Messaging ----------
function makeFcm(fetchImpl) {
  const raw = readSecret(process.env.FCM_SERVICE_ACCOUNT);
  if (!raw) return null;
  let sa;
  try { sa = JSON.parse(raw); } catch (e) { console.error("FCM_SERVICE_ACCOUNT is not valid JSON"); return null; }
  if (!sa.client_email || !sa.private_key || !sa.project_id) { console.error("FCM_SERVICE_ACCOUNT is missing fields"); return null; }
  let token = { value: "", exp: 0 };

  async function accessToken() {
    if (token.value && Date.now() < token.exp - 60e3) return token.value;
    const iat = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({
      iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600,
    }));
    const sig = crypto.sign("RSA-SHA256", Buffer.from(head + "." + claims), sa.private_key);
    const r = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + head + "." + claims + "." + b64url(sig),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) throw new Error("FCM auth " + r.status + " " + (d.error || ""));
    token = { value: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
    return token.value;
  }

  // Returns "ok", "gone" (token no longer valid) or "fail"
  async function send(deviceToken, n) {
    const r = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: "POST",
      headers: { Authorization: "Bearer " + (await accessToken()), "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          token: deviceToken,
          notification: { title: n.title, body: n.body || "" },
          data: { url: n.url || "/app/" },
          android: {
            priority: "high",
            ttl: "86400s",
            notification: { channel_id: "chalo", icon: "ic_stat_chalo", color: "#7C3AED", tag: n.tag || undefined },
          },
        },
      }),
    });
    if (r.ok) return "ok";
    const d = await r.json().catch(() => ({}));
    const code = d && d.error && (d.error.status || "");
    const detail = JSON.stringify((d && d.error && d.error.details) || []);
    if (r.status === 404 || code === "NOT_FOUND" || /UNREGISTERED/.test(detail)) return "gone";
    if (r.status === 400 && /registration token/i.test(JSON.stringify(d))) return "gone";
    console.error("FCM send failed", r.status, code);
    return "fail";
  }
  return { send };
}

// ---------- iPhone: Apple Push Notification service ----------
function makeApns() {
  const key = readSecret(process.env.APNS_KEY);
  const keyId = String(process.env.APNS_KEY_ID || "").trim();
  const teamId = String(process.env.APPLE_TEAM_ID || "").trim();
  if (!key || !keyId || !teamId) return null;
  let privateKey;
  try { privateKey = crypto.createPrivateKey(key); } catch (e) { console.error("APNS_KEY could not be read:", e.message); return null; }
  let jwt = { value: "", at: 0 };
  const sessions = {};

  function bearer() {
    // Apple wants a fresh token at most once every 20 min and at least once an hour
    if (jwt.value && Date.now() - jwt.at < 40 * 60e3) return jwt.value;
    const iat = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
    const claims = b64url(JSON.stringify({ iss: teamId, iat }));
    const sig = crypto.sign("sha256", Buffer.from(head + "." + claims), { key: privateKey, dsaEncoding: "ieee-p1363" });
    jwt = { value: head + "." + claims + "." + b64url(sig), at: Date.now() };
    return jwt.value;
  }
  function session(host) {
    const s = sessions[host];
    if (s && !s.closed && !s.destroyed) return s;
    const c = http2.connect("https://" + host);
    c.on("error", (e) => { console.error("APNs connection:", e.message); });
    c.on("goaway", () => c.close());
    c.setTimeout(5 * 60e3, () => c.close());
    sessions[host] = c;
    return c;
  }
  function post(host, deviceToken, payload) {
    return new Promise((resolve) => {
      let req;
      try {
        req = session(host).request({
          ":method": "POST",
          ":path": "/3/device/" + deviceToken,
          authorization: "bearer " + bearer(),
          "apns-topic": BUNDLE_ID,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 86400),
          "content-type": "application/json",
        });
      } catch (e) {
        return resolve({ status: 0, reason: e.message });
      }
      let status = 0, body = "";
      req.setTimeout(15000, () => { req.close(); resolve({ status: 0, reason: "timeout" }); });
      req.on("response", (h) => { status = h[":status"]; });
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let reason = "";
        try { reason = JSON.parse(body).reason || ""; } catch (e) { /* empty body on success */ }
        resolve({ status, reason });
      });
      req.on("error", (e) => resolve({ status: 0, reason: e.message }));
      req.end(JSON.stringify(payload));
    });
  }
  // Store and TestFlight builds use Apple's production servers; builds run straight from
  // Xcode use the sandbox. A sandbox token is "BadDeviceToken" on production, so try both.
  async function send(deviceToken, n) {
    const payload = { aps: { alert: { title: n.title, body: n.body || "" }, sound: "default", "thread-id": n.tag || "chalo" }, url: n.url || "/app/" };
    let r = await post("api.push.apple.com", deviceToken, payload);
    if (r.status === 400 && r.reason === "BadDeviceToken") r = await post("api.sandbox.push.apple.com", deviceToken, payload);
    if (r.status === 200) return "ok";
    if (r.status === 410 || r.reason === "Unregistered" || r.reason === "BadDeviceToken") return "gone";
    console.error("APNs send failed", r.status, r.reason);
    return "fail";
  }
  return { send };
}

// ---------- mount ----------
async function mountNative(app, pool, { currentUser, wrap, fetchImpl, fcm: fcmOverride, apns: apnsOverride }) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const fcm = fcmOverride !== undefined ? fcmOverride : makeFcm(doFetch);
  const apns = apnsOverride !== undefined ? apnsOverride : makeApns();
  console.log("Store app notifications: Android " + (fcm ? "on" : "off") + ", iPhone " + (apns ? "on" : "off"));

  await pool.query(`CREATE TABLE IF NOT EXISTS native_push (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    platform VARCHAR(8) NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    token VARCHAR(400) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_native_user (user_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  // Send to every phone app this person is signed in on. Returns true if any phone got it.
  async function sendNative(userId, n) {
    const [rows] = await pool.query("SELECT id, platform, token FROM native_push WHERE user_id = ?", [userId]);
    let ok = 0;
    for (const t of rows) {
      const svc = t.platform === "ios" ? apns : t.platform === "android" ? fcm : null;
      if (!svc) continue;
      try {
        const r = await svc.send(t.token, n);
        if (r === "ok") ok++;
        else if (r === "gone") await pool.query("DELETE FROM native_push WHERE id = ?", [t.id]);
      } catch (e) {
        console.error("Native push error:", e.message);
      }
    }
    return ok > 0;
  }

  app.post(
    "/api/push/native",
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Pehle sign in karo" });
      const b = req.body || {};
      const platform = b.platform === "ios" || b.platform === "android" ? b.platform : null;
      const token = String(b.token || "").trim();
      if (!platform || !/^[A-Za-z0-9_:\-.]{20,400}$/.test(token)) return res.status(400).json({ error: "Yeh notification token sahi nahi hai" });
      const h = sha256(token);
      // One phone belongs to whoever is signed in on it now
      await pool.query(
        `INSERT INTO native_push (user_id, platform, token_hash, token) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), platform = VALUES(platform)`,
        [u.id, platform, h, token]
      );
      res.json({ ok: true });
    })
  );

  app.post(
    "/api/push/native/remove",
    wrap(async (req, res) => {
      const token = String((req.body || {}).token || "").trim();
      if (token) await pool.query("DELETE FROM native_push WHERE token_hash = ?", [sha256(token)]);
      res.json({ ok: true });
    })
  );

  return { sendNative, enabled: !!(fcm || apns) };
}

// App links: these two files let getchalo.pk/app/... and /i/... links open the installed app.
function mountWellKnown(app) {
  app.get("/.well-known/apple-app-site-association", (req, res) => {
    const team = String(process.env.APPLE_TEAM_ID || "").trim();
    if (!team) return res.status(404).send("Not found");
    res.setHeader("Content-Type", "application/json");
    res.send(JSON.stringify({
      applinks: {
        details: [{
          appIDs: [team + "." + BUNDLE_ID],
          components: [
            { "/": "/app/*", comment: "plans, chat, deals" },
            { "/": "/app", comment: "app home" },
            { "/": "/i/*", comment: "early access invites" },
          ],
        }],
      },
    }));
  });
  app.get("/.well-known/assetlinks.json", (req, res) => {
    const prints = String(process.env.ANDROID_CERT_SHA256 || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (!prints.length) return res.status(404).send("Not found");
    res.json([{
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: BUNDLE_ID, sha256_cert_fingerprints: prints },
    }]);
  });
}

module.exports = { mountNative, mountWellKnown, verifyAppleToken, makeFcm, makeApns, readSecret, decodeJwt, BUNDLE_ID };
