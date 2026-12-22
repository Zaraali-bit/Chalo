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
const MAX_SPOTS = 10;
const SPOTS = JSON.parse(fs.readFileSync(path.join(__dirname, "spots.json"), "utf8"));
const SPOT_BY_ID = new Map(SPOTS.map((x) => [x.id, x]));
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

function pktIn(hours) {
  return new Date(Date.now() + (5 + hours) * 3600 * 1000).toISOString().slice(0, 16);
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

function fmtWhen(at) {
  if (!at) return "";
  const [d, t] = at.split("T");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, da));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][dt.getUTCDay()];
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo - 1];
  const hh = h % 12 || 12;
  return `${day} ${da} ${mon}, ${hh}:${String(mi).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

async function mountPlans(app, pool, opts) {
  let { currentUser, wrap, notify } = opts;
  const partners = opts.partners || { byRef: () => null, spotEntries: (x) => x, spotById: () => null, dealOf: () => null };
  const dealFor = (ref) => { const pr = partners.byRef(ref); return pr ? partners.dealOf(pr) : null; };
  const sys = (planId, text) => (opts.system ? opts.system(planId, text).catch(() => {}) : Promise.resolve());
  notify = notify || (async () => "none");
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

  await pool.query(`CREATE TABLE IF NOT EXISTS plan_spots (
    id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NOT NULL,
    spot_ref VARCHAR(12) NOT NULL DEFAULT '',
    name VARCHAR(60) NOT NULL,
    area VARCHAR(60) NOT NULL DEFAULT '',
    maps_url VARCHAR(400) NOT NULL DEFAULT '',
    added_by INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_spots_plan (plan_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS plan_votes (
    plan_id INT NOT NULL,
    user_id INT NOT NULL,
    kind VARCHAR(5) NOT NULL,
    option_id INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (plan_id, user_id, kind, option_id),
    INDEX idx_votes_option (plan_id, kind, option_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS plan_bills (
    id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NOT NULL,
    title VARCHAR(60) NOT NULL DEFAULT 'Bill',
    total INT NOT NULL,
    payer_id INT NOT NULL,
    pay_note VARCHAR(120) NOT NULL DEFAULT '',
    created_by INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_bills_plan (plan_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS bill_shares (
    bill_id INT NOT NULL,
    user_id INT NOT NULL,
    amount INT NOT NULL,
    status VARCHAR(8) NOT NULL DEFAULT 'owed',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (bill_id, user_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const addCols = [
    ["plans", "final_time_id INT NULL"], ["plans", "final_spot_id INT NULL"], ["plans", "locked_at DATETIME NULL"],
    ["plans", "activity_at DATETIME NULL"], ["plans", "reminded_at DATETIME NULL"],
    ["plan_members", "last_seen_at DATETIME NULL"], ["plan_members", "rsvp VARCHAR(8) NULL"], ["plan_members", "nudges INT NOT NULL DEFAULT 0"],
  ];
  for (const [table, col] of addCols) {
    try {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN ` + col);
    } catch (e) {
      if (!(e && (e.code === "ER_DUP_FIELDNAME" || e.errno === 1060))) throw e;
    }
  }

  async function loadPlan(code) {
    const [[plan]] = await pool.query("SELECT * FROM plans WHERE code = ? LIMIT 1", [String(code || "").toLowerCase()]);
    return plan || null;
  }

  async function planDetail(plan, viewer) {
    const [times] = await pool.query("SELECT id, starts_at FROM plan_times WHERE plan_id = ? ORDER BY starts_at, id", [plan.id]);
    const [spots] = await pool.query(
      "SELECT id, spot_ref, name, area, maps_url, added_by FROM plan_spots WHERE plan_id = ? ORDER BY id",
      [plan.id]
    );
    const [members] = await pool.query(
      `SELECT u.id, u.name, u.photo_url, m.role, m.last_seen_at, m.rsvp, m.nudges FROM plan_members m JOIN users u ON u.id = m.user_id
       WHERE m.plan_id = ? ORDER BY m.joined_at, u.id`,
      [plan.id]
    );
    const [votes] = await pool.query(
      "SELECT v.user_id, v.kind, v.option_id FROM plan_votes v WHERE v.plan_id = ? ORDER BY v.created_at, v.user_id",
      [plan.id]
    );
    const creator = members.find((m) => m.role === "creator");
    const isMember = !!(viewer && members.some((m) => m.id === viewer.id));
    let chatUnread = 0;
    if (isMember && opts.system) {
      const [[r]] = await pool.query(
        `SELECT COUNT(*) AS n FROM plan_messages m JOIN plan_members pm ON pm.plan_id = m.plan_id AND pm.user_id = ?
         WHERE m.plan_id = ? AND m.id > pm.chat_read_id AND (m.user_id IS NULL OR m.user_id <> ?) AND m.deleted_at IS NULL`,
        [viewer.id, plan.id, viewer.id]);
      chatUnread = Number(r && r.n) || 0;
    }
    let bills = [];
    if (isMember) {
      const [brows] = await pool.query(
        "SELECT id, title, total, payer_id, pay_note, created_by, created_at FROM plan_bills WHERE plan_id = ? ORDER BY id",
        [plan.id]
      );
      if (brows.length) {
        const [srows] = await pool.query(
          `SELECT s.bill_id, s.user_id, s.amount, s.status, u.name, u.photo_url FROM bill_shares s JOIN users u ON u.id = s.user_id
           WHERE s.bill_id IN (${brows.map(() => "?").join(",")}) ORDER BY s.bill_id, u.id`,
          brows.map((b) => b.id)
        );
        const [prows] = await pool.query(
          `SELECT id, name, photo_url FROM users WHERE id IN (${brows.map(() => "?").join(",")})`,
          brows.map((b) => b.payer_id)
        );
        bills = brows.map((b) => {
          const payer = prows.find((x) => x.id === b.payer_id) || { name: "", photo_url: "" };
          return {
            id: b.id,
            title: b.title,
            total: b.total,
            payNote: b.pay_note,
            payer: { id: b.payer_id, name: payer.name, photoUrl: payer.photo_url, isMe: b.payer_id === viewer.id },
            canDelete: b.created_by === viewer.id || b.payer_id === viewer.id,
            shares: srows.filter((x) => x.bill_id === b.id).map((x) => ({
              userId: x.user_id, name: x.name, photoUrl: x.photo_url, amount: x.amount,
              status: x.user_id === b.payer_id ? "settled" : x.status, isMe: x.user_id === viewer.id, isPayer: x.user_id === b.payer_id,
            })),
          };
        });
      }
    }
    const byId = new Map(members.map((m) => [m.id, m]));
    const voters = (kind, id) =>
      votes
        .filter((v) => v.kind === kind && v.option_id === id && byId.has(v.user_id))
        .map((v) => byId.get(v.user_id));
    const face = (m) => ({ name: m.name, photoUrl: m.photo_url, isMe: !!(viewer && m.id === viewer.id) });
    const voted = new Set(votes.filter((v) => byId.has(v.user_id)).map((v) => v.user_id));
    const timeOpts = times.map((t) => {
      const vs = voters("time", t.id);
      return { id: t.id, at: t.starts_at, voteCount: vs.length, votes: isMember ? vs.map(face) : [] };
    });
    const spotOpts = spots.map((x) => {
      const vs = voters("spot", x.id);
      const adder = byId.get(x.added_by);
      return {
        id: x.id, name: x.name, area: x.area, maps: x.maps_url,
        deal: dealFor(x.spot_ref),
        addedBy: adder ? firstName(adder.name) : "",
        canRemove: !!(viewer && (x.added_by === viewer.id || plan.creator_id === viewer.id)),
        voteCount: vs.length, votes: isMember ? vs.map(face) : [],
      };
    });
    let final = null;
    if (plan.status === "locked") {
      const t = times.find((x) => x.id === plan.final_time_id);
      const sp = spots.find((x) => x.id === plan.final_spot_id);
      final = {
        time: t ? t.starts_at : null,
        spot: sp ? { name: sp.name, area: sp.area, maps: sp.maps_url } : null,
        // Partner deal: the ticket shows the offer and a code for the counter (members only)
        deal: sp && isMember ? dealFor(sp.spot_ref) : null,
      };
    }
    return {
      code: plan.code,
      title: plan.title,
      area: plan.area,
      status: plan.status,
      times: timeOpts,
      spots: spotOpts,
      final,
      creatorName: creator ? creator.name : "",
      isCreator: !!(viewer && plan.creator_id === viewer.id),
      isMember,
      memberCount: members.length,
      bills,
      chatUnread,
      // Only people in the plan see who else is in it
      members: isMember
        ? members.map((m) => {
            // "seen" = opened the plan since the last change (new spot, lock, etc.)
            const changed = new Date(plan.activity_at || plan.created_at || 0).getTime();
            const seenAt = m.last_seen_at ? new Date(m.last_seen_at).getTime() : 0;
            return {
              id: m.id, name: m.name, photoUrl: m.photo_url, role: m.role,
              hasVoted: voted.has(m.id),
              seen: seenAt >= changed - 1000,
              rsvp: plan.status === "locked" ? m.rsvp || null : null,
              nudges: Number(m.nudges) || 0,
              isMe: !!(viewer && m.id === viewer.id),
            };
          })
        : [],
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
      await pool.query("INSERT INTO plan_members (plan_id, user_id, role, last_seen_at) VALUES (?, ?, 'creator', NOW())", [plan.id, u.id]);
      await pool.query("UPDATE plans SET activity_at = NOW() WHERE id = ?", [plan.id]);
      await sys(plan.id, `🎉 ${firstName(u.name)} ne plan banaya`);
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
           (SELECT starts_at FROM plan_times t2 WHERE t2.id = p.final_time_id) AS final_time,
           (SELECT name FROM plan_spots s WHERE s.id = p.final_spot_id) AS final_spot,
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
          finalTime: r.status === "locked" ? r.final_time || null : null,
          finalSpot: r.status === "locked" ? r.final_spot || null : null,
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
      if (u) {
        await pool.query(
          `UPDATE plan_members SET last_seen_at = NOW() WHERE plan_id = ? AND user_id = ?
             AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL 20 SECOND OR last_seen_at < ?)`,
          [plan.id, u.id, plan.activity_at || plan.created_at]
        );
      }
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
      const [[already]] = await pool.query("SELECT joined_at FROM plan_members WHERE plan_id = ? AND user_id = ? AND last_seen_at IS NULL", [plan.id, u.id]);
      await pool.query("UPDATE plan_members SET last_seen_at = NOW() WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
      if (already) await sys(plan.id, `👋 ${firstName(u.name)} plan mein aa gaya`);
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
      await pool.query("DELETE FROM plan_votes WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
      await sys(plan.id, `${firstName(u.name)} plan se nikal gaya`);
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
      await pool.query("DELETE FROM plan_spots WHERE plan_id = ?", [plan.id]);
      await pool.query("DELETE FROM plan_votes WHERE plan_id = ?", [plan.id]);
      const [pb] = await pool.query("SELECT id FROM plan_bills WHERE plan_id = ?", [plan.id]);
      for (const x of pb) await pool.query("DELETE FROM bill_shares WHERE bill_id = ?", [x.id]);
      await pool.query("DELETE FROM plan_bills WHERE plan_id = ?", [plan.id]);
      if (opts.system) {
        await pool.query("DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM plan_messages WHERE plan_id = ?)", [plan.id]);
        await pool.query("DELETE FROM plan_messages WHERE plan_id = ?", [plan.id]);
        await pool.query("DELETE FROM plan_media WHERE plan_id = ?", [plan.id]);
      }
      await pool.query("DELETE FROM plans WHERE id = ?", [plan.id]);
      res.json({ ok: true });
    })
  );

  app.get("/api/spots", (req, res) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    const base = SPOTS.map(({ id, name, area, city, bucket, budget, vibes }) => ({ id, name, area, city, bucket, budget, vibes }));
    res.json({ spots: partners.spotEntries(base) });
  });

  // Loads the plan and checks the viewer is in it (and, if asked, that it's still open)
  async function memberPlan(req, res, u, { open = true } = {}) {
    const plan = await loadPlan(req.params.code);
    if (!plan) { res.status(404).json({ error: "Yeh plan nahi mila" }); return null; }
    const [[m]] = await pool.query("SELECT role FROM plan_members WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
    if (!m) { res.status(403).json({ error: "Pehle plan join karo" }); return null; }
    if (open && plan.status === "locked") { res.status(409).json({ error: "Plan pakka ho chuka hai 🔒" }); return null; }
    return plan;
  }

  // Something changed that everyone should see; the person who changed it has seen it.
  async function touch(plan, u) {
    await pool.query("UPDATE plans SET activity_at = NOW() WHERE id = ?", [plan.id]);
    await pool.query("UPDATE plan_members SET last_seen_at = NOW() WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
  }

  // After a plan is pakka: "aa raha hoon" or "nahi aa paunga"
  app.post(
    "/api/plans/:code/rsvp",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      if (plan.status !== "locked") return res.status(400).json({ error: "Plan abhi pakka nahi hua" });
      const going = (req.body || {}).going;
      if (going !== true && going !== false) return res.status(400).json({ error: "Haan ya na?" });
      await pool.query("UPDATE plan_members SET rsvp = ? WHERE plan_id = ? AND user_id = ?", [going ? "yes" : "no", plan.id, u.id]);
      await sys(plan.id, going ? `✅ ${firstName(u.name)} pakka aa raha hai` : `🫠 ${firstName(u.name)} nahi aa paayega`);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  // Nudge someone: phone notification if they allowed it, otherwise email
  app.post(
    "/api/plans/:code/nudge",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      const target = Number((req.body || {}).userId);
      if (!Number.isInteger(target) || target === u.id) return res.status(400).json({ error: "Kisko nudge karna hai?" });
      const [[tm]] = await pool.query("SELECT user_id FROM plan_members WHERE plan_id = ? AND user_id = ?", [plan.id, target]);
      if (!tm) return res.status(404).json({ error: "Yeh banda plan mein nahi hai" });
      const [[recent]] = await pool.query(
        `SELECT COUNT(*) AS n FROM notifications WHERE sender_id = ? AND user_id = ? AND plan_id = ? AND kind = 'nudge'
         AND created_at > (NOW() - INTERVAL 10 MINUTE)`,
        [u.id, target, plan.id]
      );
      if (Number(recent.n) > 0) return res.status(429).json({ error: "Abhi abhi nudge kiya hai. 10 min ruko 😅" });
      const [[mailed]] = await pool.query(
        `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND plan_id = ? AND channel = 'email'
         AND created_at > (NOW() - INTERVAL 6 HOUR)`,
        [target, plan.id]
      );
      await pool.query("UPDATE plan_members SET nudges = LEAST(nudges + 1, 99) WHERE plan_id = ? AND user_id = ?", [plan.id, target]);

      let body;
      if (plan.status === "locked") {
        const [[t]] = await pool.query("SELECT starts_at FROM plan_times WHERE id = ?", [plan.final_time_id]);
        const [[sp]] = await pool.query("SELECT name FROM plan_spots WHERE id = ?", [plan.final_spot_id || 0]);
        body = `"${plan.title}" pakka hai: ${[sp && sp.name, t && fmtWhen(t.starts_at)].filter(Boolean).join(", ")}. Aa rahe ho? Confirm karo!`;
      } else {
        body = `"${plan.title}" pe sab vote kar rahe hain, tumhara vote missing hai ⏳ 10 second lagenge.`;
      }
      const delivered = await notify(
        target,
        { senderId: u.id, planId: plan.id, kind: "nudge", title: `😅 ${firstName(u.name)} ne tumhe nudge kiya!`, body, url: "/app/p/" + plan.code,
          wa: { key: "nudge", params: [firstName(u.name), plan.title], planCode: plan.code } },
        { emailFallback: Number(mailed.n) === 0 }
      );
      res.json({ plan: await planDetail(plan, u), delivered });
    })
  );

  app.post(
    "/api/plans/:code/spots",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u);
      if (!plan) return;
      const b = req.body || {};
      let name, area, maps, ref = "";
      if (b.spotId && /^p\d+$/.test(String(b.spotId))) {
        const sp = partners.spotById(b.spotId);
        if (!sp) return res.status(400).json({ error: "Yeh spot list mein nahi hai" });
        name = sp.name; area = sp.area; maps = sp.maps; ref = sp.id;
      } else if (b.spotId) {
        const sp = SPOT_BY_ID.get(String(b.spotId));
        if (!sp) return res.status(400).json({ error: "Yeh spot list mein nahi hai" });
        name = sp.name; area = sp.area || sp.city; maps = sp.maps; ref = sp.id;
      } else {
        name = cleanText(b.name, 60);
        if (name.length < 2) return res.status(400).json({ error: "Spot ka naam likho" });
        area = cleanText(b.area, 60);
        maps = "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent([name, area, u.city || "Islamabad"].filter(Boolean).join(" "));
      }
      const [existing] = await pool.query("SELECT id, name, area FROM plan_spots WHERE plan_id = ?", [plan.id]);
      const same = existing.find((x) => x.name.toLowerCase() === name.toLowerCase() && (x.area || "").toLowerCase() === (area || "").toLowerCase());
      let spotRowId;
      if (same) {
        spotRowId = same.id;
      } else {
        if (existing.length >= MAX_SPOTS) return res.status(400).json({ error: `Zyada se zyada ${MAX_SPOTS} spots. Pehle koi hatao.` });
        const [r] = await pool.query(
          "INSERT INTO plan_spots (plan_id, spot_ref, name, area, maps_url, added_by) VALUES (?, ?, ?, ?, ?, ?)",
          [plan.id, ref, name, area || "", maps, u.id]
        );
        spotRowId = r.insertId;
        await touch(plan, u);
        await sys(plan.id, `📍 ${firstName(u.name)} ne spot suggest kiya: ${name}`);
      }
      // Suggesting a spot counts as a vote for it
      await pool.query("INSERT IGNORE INTO plan_votes (plan_id, user_id, kind, option_id) VALUES (?, ?, 'spot', ?)", [plan.id, u.id, spotRowId]);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  app.delete(
    "/api/plans/:code/spots/:id",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u);
      if (!plan) return;
      const id = Number(req.params.id);
      const [[sp]] = await pool.query("SELECT id, added_by FROM plan_spots WHERE id = ? AND plan_id = ?", [id, plan.id]);
      if (!sp) return res.status(404).json({ error: "Spot nahi mila" });
      if (sp.added_by !== u.id && plan.creator_id !== u.id) return res.status(403).json({ error: "Sirf jisne add kiya ya host hata sakta hai" });
      await pool.query("DELETE FROM plan_votes WHERE plan_id = ? AND kind = 'spot' AND option_id = ?", [plan.id, id]);
      await pool.query("DELETE FROM plan_spots WHERE id = ?", [id]);
      await touch(plan, u);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  // Tap to vote, tap again to take the vote back. You can vote for as many options as suit you.
  app.post(
    "/api/plans/:code/vote",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u);
      if (!plan) return;
      const b = req.body || {};
      const kind = b.kind === "spot" ? "spot" : b.kind === "time" ? "time" : null;
      const id = Number(b.id);
      if (!kind || !Number.isInteger(id)) return res.status(400).json({ error: "Galat vote" });
      const table = kind === "spot" ? "plan_spots" : "plan_times";
      const [[opt]] = await pool.query(`SELECT id FROM ${table} WHERE id = ? AND plan_id = ?`, [id, plan.id]);
      if (!opt) return res.status(404).json({ error: "Yeh option nahi mila" });
      const [[had]] = await pool.query(
        "SELECT 1 AS x FROM plan_votes WHERE plan_id = ? AND user_id = ? AND kind = ? AND option_id = ?",
        [plan.id, u.id, kind, id]
      );
      if (had) await pool.query("DELETE FROM plan_votes WHERE plan_id = ? AND user_id = ? AND kind = ? AND option_id = ?", [plan.id, u.id, kind, id]);
      else await pool.query("INSERT IGNORE INTO plan_votes (plan_id, user_id, kind, option_id) VALUES (?, ?, ?, ?)", [plan.id, u.id, kind, id]);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  app.post(
    "/api/plans/:code/lock",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u);
      if (!plan) return;
      if (plan.creator_id !== u.id) return res.status(403).json({ error: "Sirf host plan pakka kar sakta hai" });
      const b = req.body || {};
      const [[t]] = await pool.query("SELECT id FROM plan_times WHERE id = ? AND plan_id = ?", [Number(b.timeId), plan.id]);
      if (!t) return res.status(400).json({ error: "Time choose karo" });
      let spotId = null;
      if (b.spotId != null && b.spotId !== "") {
        const [[sp]] = await pool.query("SELECT id FROM plan_spots WHERE id = ? AND plan_id = ?", [Number(b.spotId), plan.id]);
        if (!sp) return res.status(400).json({ error: "Spot nahi mila" });
        spotId = sp.id;
      } else {
        const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM plan_spots WHERE plan_id = ?", [plan.id]);
        if (Number(n) > 0) return res.status(400).json({ error: "Spot choose karo" });
      }
      await pool.query("UPDATE plans SET status = 'locked', final_time_id = ?, final_spot_id = ?, locked_at = NOW() WHERE id = ?", [t.id, spotId, plan.id]);
      await pool.query("UPDATE plan_members SET rsvp = NULL WHERE plan_id = ?", [plan.id]);
      await pool.query("UPDATE plan_members SET rsvp = 'yes' WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
      // Starting within 2 hours? The "pakka" alert is enough, skip the 2-hour reminder.
      const [[st]] = await pool.query("SELECT starts_at FROM plan_times WHERE id = ?", [t.id]);
      await pool.query("UPDATE plans SET reminded_at = ? WHERE id = ?", [st && st.starts_at <= pktIn(2) ? new Date() : null, plan.id]);
      await touch(plan, u);
      // Tell everyone else (in the background, so the host isn't kept waiting)
      const [others] = await pool.query("SELECT user_id FROM plan_members WHERE plan_id = ? AND user_id <> ?", [plan.id, u.id]);
      const [[ft]] = await pool.query("SELECT starts_at FROM plan_times WHERE id = ?", [t.id]);
      const [[fs]] = await pool.query("SELECT name FROM plan_spots WHERE id = ?", [spotId || 0]);
      const lockBody = `${[fs && fs.name, ft && fmtWhen(ft.starts_at)].filter(Boolean).join(" · ")}. Aa rahe ho? Confirm karo!`;
      await sys(plan.id, `🔒 Plan pakka: ${[fs && fs.name, ft && fmtWhen(ft.starts_at)].filter(Boolean).join(" · ")}`);
      (async () => {
        for (const o of others) {
          await notify(o.user_id, { senderId: u.id, planId: plan.id, kind: "locked", title: `🔒 Plan pakka: ${plan.title}`, body: lockBody, url: "/app/p/" + plan.code,
            wa: { key: "locked", params: [plan.title, [fs && fs.name, ft && fmtWhen(ft.starts_at)].filter(Boolean).join(", ") || "app mein dekho"], planCode: plan.code } });
        }
      })().catch((e) => console.error("Lock notify failed:", e.message));
      res.json({ plan: await planDetail(await loadPlan(plan.code), u) });
    })
  );

  app.post(
    "/api/plans/:code/unlock",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      if (plan.creator_id !== u.id) return res.status(403).json({ error: "Sirf host yeh kar sakta hai" });
      await pool.query("UPDATE plans SET status = 'open', final_time_id = NULL, final_spot_id = NULL, locked_at = NULL, reminded_at = NULL WHERE id = ?", [plan.id]);
      await pool.query("UPDATE plan_members SET rsvp = NULL WHERE plan_id = ?", [plan.id]);
      await touch(plan, u);
      await sys(plan.id, "🔓 Voting phir se khul gayi");
      res.json({ plan: await planDetail(await loadPlan(plan.code), u) });
    })
  );

  // ---------- bill split (chalo never touches money: it only keeps the hisaab) ----------
  const MAX_TOTAL = 5000000;
  app.post(
    "/api/plans/:code/bills",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      const b = req.body || {};
      const title = cleanText(b.title, 60) || "Bill";
      const total = Number(b.total);
      if (!Number.isInteger(total) || total < 1 || total > MAX_TOTAL) return res.status(400).json({ error: "Total sahi likho (poore rupay)" });
      const [mem] = await pool.query("SELECT user_id FROM plan_members WHERE plan_id = ?", [plan.id]);
      const memberIds = new Set(mem.map((m) => m.user_id));
      const payerId = b.payerId == null ? u.id : Number(b.payerId);
      if (!memberIds.has(payerId)) return res.status(400).json({ error: "Jisne pay kiya woh plan mein hona chahiye" });
      const payNote = cleanText(b.payNote, 120);
      let shares = [];
      if (b.mode === "custom") {
        const amounts = b.amounts && typeof b.amounts === "object" ? b.amounts : {};
        for (const [k, v] of Object.entries(amounts)) {
          const id = Number(k), amt = Number(v);
          if (!memberIds.has(id)) return res.status(400).json({ error: "Koi banda plan mein nahi hai" });
          if (!Number.isInteger(amt) || amt < 0) return res.status(400).json({ error: "Har amount poore rupay mein likho" });
          if (amt > 0) shares.push({ id, amt });
        }
        const sum = shares.reduce((a, x) => a + x.amt, 0);
        if (!shares.length) return res.status(400).json({ error: "Kam az kam ek banda chuno" });
        if (sum !== total) return res.status(400).json({ error: `Amounts ka total Rs ${sum} hai, bill Rs ${total} ka hai. Barabar karo.` });
      } else {
        const people = [...new Set((Array.isArray(b.people) ? b.people : []).map(Number))];
        if (!people.length) return res.status(400).json({ error: "Kam az kam ek banda chuno" });
        if (people.some((id) => !memberIds.has(id))) return res.status(400).json({ error: "Koi banda plan mein nahi hai" });
        const base = Math.floor(total / people.length);
        let rem = total - base * people.length;
        shares = people.map((id) => ({ id, amt: base }));
        // Leftover rupees: the payer keeps them if they're in the split, otherwise 1 each
        const payerShare = shares.find((x) => x.id === payerId);
        if (payerShare) payerShare.amt += rem;
        else for (let i = 0; rem > 0; i++, rem--) shares[i].amt += 1;
      }
      const [r] = await pool.query(
        "INSERT INTO plan_bills (plan_id, title, total, payer_id, pay_note, created_by) VALUES (?, ?, ?, ?, ?, ?)",
        [plan.id, title, total, payerId, payNote, u.id]
      );
      for (const x of shares) {
        await pool.query("INSERT INTO bill_shares (bill_id, user_id, amount, status) VALUES (?, ?, ?, ?)", [r.insertId, x.id, x.amt, x.id === payerId ? "settled" : "owed"]);
      }
      await sys(plan.id, `🧾 Bill add hua: ${title} · Rs ${total.toLocaleString("en-US")}`);
      // Let everyone who owes something know
      const payerName = (await pool.query("SELECT name FROM users WHERE id = ?", [payerId]))[0][0];
      (async () => {
        for (const x of shares) {
          if (x.id === payerId || x.id === u.id) continue;
          await notify(x.id, {
            senderId: u.id, planId: plan.id, kind: "bill",
            title: `🧾 ${title}: tumhara hissa Rs ${x.amt.toLocaleString("en-US")}`,
            body: `${firstName(payerName && payerName.name)} ne pay kiya. ${payNote ? "Bhejo: " + payNote : "Plan mein details dekho."}`,
            url: "/app/p/" + plan.code,
            wa: { key: "bill", params: [plan.title, x.amt.toLocaleString("en-US"), firstName(payerName && payerName.name)], planCode: plan.code },
          }, { emailFallback: false });
        }
      })().catch((e) => console.error("Bill notify failed:", e.message));
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  async function loadBill(plan, id) {
    const [[bill]] = await pool.query("SELECT * FROM plan_bills WHERE id = ? AND plan_id = ?", [Number(id), plan.id]);
    return bill || null;
  }

  app.delete(
    "/api/plans/:code/bills/:id",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      const bill = await loadBill(plan, req.params.id);
      if (!bill) return res.status(404).json({ error: "Bill nahi mila" });
      if (bill.created_by !== u.id && bill.payer_id !== u.id) return res.status(403).json({ error: "Sirf jisne bill banaya ya pay kiya, woh hata sakta hai" });
      await pool.query("DELETE FROM bill_shares WHERE bill_id = ?", [bill.id]);
      await pool.query("DELETE FROM plan_bills WHERE id = ?", [bill.id]);
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  // "Bhej diye" (by the one who owes) and "Mil gaye" (by the one who paid)
  app.post(
    "/api/plans/:code/bills/:id/status",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      const bill = await loadBill(plan, req.params.id);
      if (!bill) return res.status(404).json({ error: "Bill nahi mila" });
      const b = req.body || {};
      const who = Number(b.userId);
      const status = ["owed", "sent", "settled"].includes(b.status) ? b.status : null;
      if (!status || who === bill.payer_id) return res.status(400).json({ error: "Galat update" });
      const [[share]] = await pool.query("SELECT status FROM bill_shares WHERE bill_id = ? AND user_id = ?", [bill.id, who]);
      if (!share) return res.status(404).json({ error: "Is bande ka hissa nahi hai" });
      const isPayer = u.id === bill.payer_id, isSelf = u.id === who;
      if (!isPayer && !(isSelf && status !== "settled")) return res.status(403).json({ error: "Yeh sirf pay karne wala kar sakta hai" });
      await pool.query("UPDATE bill_shares SET status = ?, updated_at = NOW() WHERE bill_id = ? AND user_id = ?", [status, bill.id, who]);
      if (isSelf && status === "sent" && !isPayer) {
        await notify(bill.payer_id, {
          senderId: u.id, planId: plan.id, kind: "paid",
          title: `💸 ${firstName(u.name)} ne paise bhej diye`,
          body: `${bill.title}: check karo aur "Mil gaye" dabao.`,
          url: "/app/p/" + plan.code,
        }, { emailFallback: false }).catch(() => {});
      }
      res.json({ plan: await planDetail(plan, u) });
    })
  );

  // Payer reminds someone who hasn't paid yet
  app.post(
    "/api/plans/:code/bills/:id/remind",
    needUser(async (req, res, u) => {
      const plan = await memberPlan(req, res, u, { open: false });
      if (!plan) return;
      const bill = await loadBill(plan, req.params.id);
      if (!bill) return res.status(404).json({ error: "Bill nahi mila" });
      if (bill.payer_id !== u.id) return res.status(403).json({ error: "Sirf pay karne wala yaad dila sakta hai" });
      const who = Number((req.body || {}).userId);
      const [[share]] = await pool.query("SELECT amount, status FROM bill_shares WHERE bill_id = ? AND user_id = ?", [bill.id, who]);
      if (!share || who === u.id) return res.status(404).json({ error: "Is bande ka hissa nahi hai" });
      if (share.status === "settled") return res.status(400).json({ error: "Yeh to clear ho chuka ✓" });
      const [[recent]] = await pool.query(
        `SELECT COUNT(*) AS n FROM notifications WHERE sender_id = ? AND user_id = ? AND plan_id = ? AND kind = 'payremind'
         AND created_at > (NOW() - INTERVAL 1 HOUR)`,
        [u.id, who, plan.id]
      );
      if (Number(recent.n) > 0) return res.status(429).json({ error: "Abhi yaad dilaya hai. Thora sabar 😅" });
      const delivered = await notify(who, {
        senderId: u.id, planId: plan.id, kind: "payremind",
        title: `💸 ${firstName(u.name)}: Rs ${share.amount.toLocaleString("en-US")} yaad hain?`,
        body: `${bill.title} (${plan.title}). ${bill.pay_note ? "Bhejo: " + bill.pay_note : ""}`.trim(),
        url: "/app/p/" + plan.code,
        wa: { key: "payremind", params: [firstName(u.name), plan.title, share.amount.toLocaleString("en-US")], planCode: plan.code },
      });
      res.json({ plan: await planDetail(plan, u), delivered });
    })
  );

  // ---------- "2 ghante baaki ⏳" reminders ----------
  async function runReminders() {
    const [due] = await pool.query(
      `SELECT p.id, p.code, p.title, t.starts_at, s.name AS spot FROM plans p
         JOIN plan_times t ON t.id = p.final_time_id
         LEFT JOIN plan_spots s ON s.id = p.final_spot_id
       WHERE p.status = 'locked' AND p.reminded_at IS NULL AND t.starts_at > ? AND t.starts_at <= ?`,
      [nowPkt(), pktIn(2)]
    );
    for (const p of due) {
      // Claim it first so it's never sent twice
      const [claim] = await pool.query("UPDATE plans SET reminded_at = NOW() WHERE id = ? AND reminded_at IS NULL", [p.id]);
      if (!claim || !claim.affectedRows) continue;
      const [people] = await pool.query("SELECT user_id, rsvp FROM plan_members WHERE plan_id = ? AND (rsvp IS NULL OR rsvp = 'yes')", [p.id]);
      const when = fmtWhen(p.starts_at).split(", ")[1];
      for (const m of people) {
        const going = m.rsvp === "yes";
        await notify(m.user_id, {
          planId: p.id, kind: "remind",
          title: going ? `⏳ 2 ghante baaki: ${p.title}` : `⏳ ${p.title} 2 ghante mein hai! Aa rahe ho?`,
          body: going ? `${[p.spot, when].filter(Boolean).join(" · ")}. Tayyar ho jao, chalo! 🏃` : `${[p.spot, when].filter(Boolean).join(" · ")}. Group ko batao: haan ya na?`,
          url: "/app/p/" + p.code,
          wa: { key: "remind", params: [p.title, [p.spot, when].filter(Boolean).join(", ") || "app mein dekho"], planCode: p.code },
        }, { emailFallback: false }).catch((e) => console.error("Reminder failed:", e.message));
      }
    }
    return due.length;
  }
  if (!opts || opts.reminders !== false) {
    const tick = () => runReminders().catch((e) => console.error("Reminders:", e.message));
    setTimeout(tick, 30 * 1000).unref();
    setInterval(tick, 5 * 60 * 1000).unref();
  }

  // Plan link: same app page, but with a WhatsApp/Instagram preview made for this plan.
  const appHtmlPath = path.join(__dirname, "..", "public", "app", "index.html");
  let appHtml = null;
  // The chat screen is the same app page
  app.get("/app/p/:code/chat", (req, res) => {
    if (!appHtml) appHtml = fs.readFileSync(appHtmlPath, "utf8");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(appHtml);
  });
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
        const desc = plan.status === "locked"
          ? `Plan pakka! ${n} log aa rahe hain. Tum bhi aao, chalo!`
          : `${n} log join kar chuke hain${plan.area ? " · " + plan.area : ""}. Vote karo, chalo!`;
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
  return { runReminders };
}

module.exports = { mountPlans, cleanTime, makeCode, fmtWhen, pktIn, AREAS, SPOTS };
