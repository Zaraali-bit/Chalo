// chalo app — Plans: create a plan, share one link, friends join.
// Mounted from app/routes.js (needs MySQL and a signed-in user).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const AREAS = [
  "F-6 / F-7",
  "F-10 / F-11",
  "E-11",
  "Blue Area",
  "G-9 / G-10 / G-11",
  "Bahria Town",
  "DHA",
  "Saddar (Pindi)",
  "Commercial Market (Pindi)",
  "Kahin bhi",
];
const MAX_TIMES = 4;
const MAX_PLANS_PER_DAY = 20;
const CODE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l/i

function makeCode(len = 6) {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
}

// "2026-12-12T19:00" in Pakistan time, kept as text so time zones never shift it.
function cleanTime(v) {
  const s = String(v || "").trim().slice(0, 16);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return null;
  const [d, t] = s.split("T");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  return s;
}

function nowPkt() {
  // Current Pakistan time (UTC+5, no daylight saving) as "YYYY-MM-DDTHH:MM"
  return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 16);
}

const escapeHtml = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function firstName(name) {
  return String(name || "").trim().split(" ")[0] || "Koi";
}

async function mountPlans(app, pool, { currentUser, wrap }) {
  await pool.query(`CREATE TABLE IF NOT EXISTS plans (
    id INT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(12) NOT NULL UNIQUE,
    creator_id INT NOT NULL,
    title VARCHAR(60) NOT NULL,
    area VARCHAR(40) NOT NULL DEFAULT '',
    status VARCHAR(12) NOT NULL DEFAULT 'open',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_plans_creator (creator_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS plan_times (
    id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NOT NULL,
    starts_at CHAR(16) NOT NULL,
    INDEX idx_times_plan (plan_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS plan_members (
    plan_id INT NOT NULL,
    user_id INT NOT NULL,
    role VARCHAR(12) NOT NULL DEFAULT 'member',
    joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (plan_id, user_id),
    INDEX idx_members_user (user_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

  async function loadPlan(code) {
    const [[plan]] = await pool.query("SELECT * FROM plans WHERE code = ? LIMIT 1", [String(code || "").toLowerCase()]);
    return plan || null;
  }

  async function planDetail(plan, viewer) {
    const [times] = await pool.query("SELECT starts_at FROM plan_times WHERE plan_id = ? ORDER BY starts_at", [plan.id]);
    const [members] = await pool.query(
      `SELECT u.id, u.name, u.photo_url, m.role FROM plan_members m JOIN users u ON u.id = m.user_id
       WHERE m.plan_id = ? ORDER BY m.joined_at, u.id`,
      [plan.id]
    );
    const creator = members.find((m) => m.role === "creator");
    const isMember = !!(viewer && members.some((m) => m.id === viewer.id));
    return {
      code: plan.code,
      title: plan.title,
      area: plan.area,
      status: plan.status,
      times: times.map((t) => t.starts_at),
      creatorName: creator ? creator.name : "",
      isCreator: !!(viewer && plan.creator_id === viewer.id),
      isMember,
      memberCount: members.length,
      // Only people in the plan see who else is in it
      members: isMember ? members.map((m) => ({ name: m.name, photoUrl: m.photo_url, role: m.role })) : [],
    };
  }

  const needUser = (handler) =>
    wrap(async (req, res) => {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: "Pehle sign in karo" });
      if (!u.profile_done) return res.status(403).json({ error: "Pehle profile complete karo" });
      return handler(req, res, u);
    });

  app.get("/api/plans/areas", (req, res) => res.json({ areas: AREAS, maxTimes: MAX_TIMES }));

  // Create a plan
  app.post(
    "/api/plans",
    needUser(async (req, res, u) => {
      const b = req.body || {};
      const title = cleanText(b.title, 60);
      const area = cleanText(b.area, 40);
      const raw = Array.isArray(b.times) ? b.times.slice(0, MAX_TIMES) : [];
      const now = nowPkt();
      const times = [...new Set(raw.map(cleanTime).filter(Boolean))].filter((t) => t >= now).sort();
      if (title.length < 2) return res.status(400).json({ error: "Plan ka naam likho" });
      if (!AREAS.includes(area)) return res.status(400).json({ error: "Area choose karo" });
      if (!times.length) return res.status(400).json({ error: "Kam az kam ek aane wala time choose karo" });

      const [[{ n }]] = await pool.query(
        "SELECT COUNT(*) AS n FROM plans WHERE creator_id = ? AND created_at > (NOW() - INTERVAL 1 DAY)",
        [u.id]
      );
      if (n >= MAX_PLANS_PER_DAY) return res.status(429).json({ error: "Aaj ke liye kaafi plans ban gaye. Kal try karo 🙂" });

      let code = null;
      for (let i = 0; i < 5 && !code; i++) {
        const c = makeCode();
        try {
          await pool.query("INSERT INTO plans (code, creator_id, title, area) VALUES (?, ?, ?, ?)", [c, u.id, title, area]);
          code = c;
        } catch (e) {
          if (e && e.code !== "ER_DUP_ENTRY") throw e;
        }
      }
      if (!code) return res.status(500).json({ error: "Kuch gadbad ho gayi, dobara try karo 🙏" });
      const plan = await loadPlan(code);
      for (const t of times) await pool.query("INSERT INTO plan_times (plan_id, starts_at) VALUES (?, ?)", [plan.id, t]);
      await pool.query("INSERT INTO plan_members (plan_id, user_id, role) VALUES (?, ?, 'creator')", [plan.id, u.id]);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  // My plans
  app.get(
    "/api/plans",
    needUser(async (req, res, u) => {
      const [rows] = await pool.query(
        `SELECT p.code, p.title, p.area, p.status, p.creator_id,
           (SELECT MIN(starts_at) FROM plan_times t WHERE t.plan_id = p.id) AS first_time,
           (SELECT COUNT(*) FROM plan_members x WHERE x.plan_id = p.id) AS member_count
         FROM plans p JOIN plan_members m ON m.plan_id = p.id
         WHERE m.user_id = ? ORDER BY p.created_at DESC, p.id DESC LIMIT 50`,
        [u.id]
      );
      res.json({
        plans: rows.map((r) => ({
          code: r.code,
          title: r.title,
          area: r.area,
          status: r.status,
          firstTime: r.first_time,
          memberCount: Number(r.member_count),
          isCreator: r.creator_id === u.id,
        })),
      });
    })
  );

  // One plan. Signed-out visitors get a short preview so they know what they're joining.
  app.get(
    "/api/plans/:code",
    wrap(async (req, res) => {
      const plan = await loadPlan(req.params.code);
      if (!plan) return res.status(404).json({ error: "Yeh plan nahi mila" });
      const u = await currentUser(req);
      const d = await planDetail(plan, u);
      if (!u) {
        return res.json({
          plan: { code: d.code, title: d.title, area: d.area, creatorName: firstName(d.creatorName), memberCount: d.memberCount, isMember: false, preview: true },
        });
      }
      res.json({ plan: d });
    })
  );

  app.post(
    "/api/plans/:code/join",
    needUser(async (req, res, u) => {
      const plan = await loadPlan(req.params.code);
      if (!plan) return res.status(404).json({ error: "Yeh plan nahi mila" });
      await pool.query("INSERT IGNORE INTO plan_members (plan_id, user_id, role) VALUES (?, ?, 'member')", [plan.id, u.id]);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  app.post(
    "/api/plans/:code/leave",
    needUser(async (req, res, u) => {
      const plan = await loadPlan(req.params.code);
      if (!plan) return res.status(404).json({ error: "Yeh plan nahi mila" });
      if (plan.creator_id === u.id) return res.status(400).json({ error: "Plan banane wala leave nahi kar sakta. Delete kar sakte ho." });
      await pool.query("DELETE FROM plan_members WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
      res.json({ ok: true });
    })
  );

  app.delete(
    "/api/plans/:code",
    needUser(async (req, res, u) => {
      const plan = await loadPlan(req.params.code);
      if (!plan) return res.status(404).json({ error: "Yeh plan nahi mila" });
      if (plan.creator_id !== u.id) return res.status(403).json({ error: "Sirf plan banane wala delete kar sakta hai" });
      await pool.query("DELETE FROM plan_members WHERE plan_id = ?", [plan.id]);
      await pool.query("DELETE FROM plan_times WHERE plan_id = ?", [plan.id]);
      await pool.query("DELETE FROM plans WHERE id = ?", [plan.id]);
      res.json({ ok: true });
    })
  );

  // Plan link: same app page, but with a WhatsApp/Instagram preview made for this plan.
  const appHtmlPath = path.join(__dirname, "..", "public", "app", "index.html");
  let appHtml = null;
  app.get(
    "/app/p/:code",
    wrap(async (req, res) => {
      if (!appHtml) appHtml = fs.readFileSync(appHtmlPath, "utf8");
      const plan = await loadPlan(req.params.code);
      let html = appHtml;
      if (plan) {
        const [[c]] = await pool.query("SELECT u.name FROM users u WHERE u.id = ?", [plan.creator_id]);
        const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM plan_members WHERE plan_id = ?", [plan.id]);
        const title = `${firstName(c && c.name)} ne plan banaya: ${plan.title}`;
        const desc = `${n} log join kar chuke hain${plan.area ? " · " + plan.area : ""}. Tum bhi aao, chalo!`;
        const url = `https://getchalo.pk/app/p/${plan.code}`;
        const tags = [
          `<meta property="og:title" content="${escapeHtml(title)}">`,
          `<meta property="og:description" content="${escapeHtml(desc)}">`,
          `<meta property="og:url" content="${url}">`,
          `<meta property="og:type" content="website">`,
          `<meta property="og:image" content="https://getchalo.pk/og-image.png">`,
          `<meta property="og:image:width" content="1200">`,
          `<meta property="og:image:height" content="630">`,
          `<meta name="twitter:card" content="summary_large_image">`,
        ].join("\n");
        html = html
          .replace("<title>chalo? — app</title>", `<title>${escapeHtml(plan.title)} · chalo?</title>\n${tags}`);
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
    })
  );
}

module.exports = { mountPlans, cleanTime, makeCode, AREAS };
