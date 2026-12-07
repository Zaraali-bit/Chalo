// chalo app — PlanChat: a small group chat inside each plan.
// Text, quick replies, photos, voice notes, reactions. Plan updates appear as system messages.
// The chat closes 2 days after a pakka plan; photos and voice notes are deleted 7 days after it.
const QUICK = ["Raste mein hoon 🚗", "5 min 🙏", "Pohanch gaya ✓", "Thora late hoon 😅"];
const REACTIONS = ["😂", "🔥", "👍", "❤️", "😮"];
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const AUDIO_TYPES = ["audio/webm", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/aac", "audio/x-m4a"];
const MAX_MEDIA = 2.5 * 1024 * 1024;
const MAX_TEXT = 1000;

function pkt(hoursFromNow) {
  return new Date(Date.now() + (5 + hoursFromNow) * 3600 * 1000).toISOString().slice(0, 16);
}
// Reads the uploaded file into req.body (a Buffer), refusing anything over the limit
function rawBody(limit) {
  return (req, res, next) => {
    if (Buffer.isBuffer(req.body)) return next();
    const chunks = [];
    let size = 0, done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; res.status(413).json({ error: "File bohat bari hai" }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (done) return; done = true; req.body = Buffer.concat(chunks); next(); });
    req.on("error", (e) => { if (!done) { done = true; next(e); } });
  };
}

const first = (n) => String(n || "").trim().split(" ")[0] || "Koi";

async function mountChat(app, pool, opts) {
  const { currentUser, wrap, notify, mailAdmin } = opts;
  const rawParser = opts.rawParser || rawBody(3 * 1024 * 1024);

  await pool.query(`CREATE TABLE IF NOT EXISTS plan_messages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NOT NULL,
    user_id INT NULL,
    kind VARCHAR(8) NOT NULL,
    body VARCHAR(1000) NOT NULL DEFAULT '',
    media_id INT NULL,
    duration INT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at DATETIME NULL,
    INDEX idx_msg_plan (plan_id, id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS plan_media (
    id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NOT NULL,
    user_id INT NOT NULL,
    mime VARCHAR(40) NOT NULL,
    size INT NOT NULL,
    data MEDIUMBLOB NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_media_plan (plan_id)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS message_reactions (
    message_id INT NOT NULL,
    user_id INT NOT NULL,
    emoji VARCHAR(16) NOT NULL,
    PRIMARY KEY (message_id, user_id)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS chat_reports (
    id INT AUTO_INCREMENT PRIMARY KEY,
    message_id INT NOT NULL,
    reporter_id INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_report (message_id, reporter_id)
  )`);
  for (const col of ["chat_read_id INT NOT NULL DEFAULT 0", "chat_muted TINYINT NOT NULL DEFAULT 0"]) {
    try { await pool.query("ALTER TABLE plan_members ADD COLUMN " + col); }
    catch (e) { if (!(e && (e.code === "ER_DUP_FIELDNAME" || e.errno === 1060))) throw e; }
  }

  // System line in a plan's chat ("🔒 Plan pakka: …")
  async function system(planId, text) {
    await pool.query("INSERT INTO plan_messages (plan_id, user_id, kind, body) VALUES (?, NULL, 'system', ?)", [planId, String(text).slice(0, MAX_TEXT)]);
  }

  async function finalTime(plan) {
    if (plan.status !== "locked" || !plan.final_time_id) return null;
    const [[t]] = await pool.query("SELECT starts_at FROM plan_times WHERE id = ?", [plan.final_time_id]);
    return t ? t.starts_at : null;
  }
  async function isClosed(plan) {
    const at = await finalTime(plan);
    return !!(at && at < pkt(-48)); // 2 days after the plan
  }

  async function access(req, res) {
    const u = await currentUser(req);
    if (!u) { res.status(401).json({ error: "Pehle sign in karo" }); return null; }
    const [[plan]] = await pool.query("SELECT * FROM plans WHERE code = ? LIMIT 1", [String(req.params.code || "").toLowerCase()]);
    if (!plan) { res.status(404).json({ error: "Yeh plan nahi mila" }); return null; }
    const [[m]] = await pool.query("SELECT role, chat_read_id, chat_muted FROM plan_members WHERE plan_id = ? AND user_id = ?", [plan.id, u.id]);
    if (!m) { res.status(403).json({ error: "Pehle plan join karo" }); return null; }
    return { u, plan, member: m };
  }

  // Per-user send limit: 20 messages a minute
  const sent = new Map();
  function tooFast(userId) {
    const now = Date.now();
    const list = (sent.get(userId) || []).filter((t) => now - t < 60000);
    if (list.length >= 20) return true;
    list.push(now); sent.set(userId, list);
    return false;
  }

  // Tell everyone else, but at most one chat notification per person per plan every 2 minutes
  async function fanOut(plan, u, preview) {
    const [others] = await pool.query(
      "SELECT user_id FROM plan_members WHERE plan_id = ? AND user_id <> ? AND chat_muted = 0", [plan.id, u.id]);
    for (const o of others) {
      const [[recent]] = await pool.query(
        `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND plan_id = ? AND kind = 'chat'
         AND created_at > (NOW() - INTERVAL 2 MINUTE)`, [o.user_id, plan.id]);
      if (Number(recent.n) > 0) continue;
      await notify(o.user_id, {
        senderId: u.id, planId: plan.id, kind: "chat",
        title: `💬 ${plan.title}`, body: `${first(u.name)}: ${preview}`.slice(0, 280),
        url: `/app/p/${plan.code}/chat`,
      }, { emailFallback: false }).catch(() => {});
    }
  }

  async function messages(plan, viewer, isHost) {
    const [rows] = await pool.query(
      `SELECT m.id, m.user_id, m.kind, m.body, m.media_id, m.duration, m.created_at, m.deleted_at, u.name, u.photo_url
       FROM plan_messages m LEFT JOIN users u ON u.id = m.user_id
       WHERE m.plan_id = ? ORDER BY m.id DESC LIMIT 80`, [plan.id]);
    rows.reverse();
    const ids = rows.map((r) => r.id);
    let reacts = [];
    if (ids.length) {
      [reacts] = await pool.query(
        `SELECT message_id, user_id, emoji FROM message_reactions WHERE message_id IN (${ids.map(() => "?").join(",")})`, ids);
    }
    return rows.map((r) => {
      const mine = r.user_id === viewer.id;
      const out = {
        id: r.id, kind: r.kind, at: new Date(r.created_at).toISOString(),
        from: r.user_id ? { name: r.name || "", photoUrl: r.photo_url || "", isMe: mine } : null,
        deleted: !!r.deleted_at,
        canDelete: !r.deleted_at && r.kind !== "system" && (mine || isHost),
      };
      if (!r.deleted_at) {
        out.body = r.body;
        if (r.media_id) out.mediaUrl = `/api/media/${r.media_id}`;
        if (r.duration) out.duration = r.duration;
        const rs = reacts.filter((x) => x.message_id === r.id);
        const counts = {};
        rs.forEach((x) => { counts[x.emoji] = (counts[x.emoji] || 0) + 1; });
        out.reactions = Object.keys(counts).map((e) => ({ emoji: e, count: counts[e], mine: rs.some((x) => x.emoji === e && x.user_id === viewer.id) }));
      }
      return out;
    });
  }

  app.get("/api/plans/:code/chat", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    const list = await messages(a.plan, a.u, a.member.role === "creator");
    const last = list.length ? list[list.length - 1].id : 0;
    if (last > a.member.chat_read_id) {
      await pool.query("UPDATE plan_members SET chat_read_id = ? WHERE plan_id = ? AND user_id = ?", [last, a.plan.id, a.u.id]);
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ messages: list, closed: await isClosed(a.plan), muted: !!a.member.chat_muted, quick: QUICK, reactions: REACTIONS,
      plan: { code: a.plan.code, title: a.plan.title, isHost: a.member.role === "creator" } });
  }));

  app.post("/api/plans/:code/chat", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    if (await isClosed(a.plan)) return res.status(409).json({ error: "Yeh chat band ho chuki hai" });
    const b = req.body || {};
    const body = String(b.body || "").replace(/\s+$/g, "").slice(0, MAX_TEXT);
    const kind = b.kind === "quick" ? "quick" : "text";
    if (kind === "quick" && !QUICK.includes(body)) return res.status(400).json({ error: "Galat quick reply" });
    if (!body.trim()) return res.status(400).json({ error: "Kuch likho to sahi 🙂" });
    if (tooFast(a.u.id)) return res.status(429).json({ error: "Thora aaram se 😅" });
    await pool.query("INSERT INTO plan_messages (plan_id, user_id, kind, body) VALUES (?, ?, ?, ?)", [a.plan.id, a.u.id, kind, body]);
    fanOut(a.plan, a.u, body).catch(() => {});
    res.json({ messages: await messages(a.plan, a.u, a.member.role === "creator") });
  }));

  // Photo or voice note: the raw file is the request body
  app.post("/api/plans/:code/chat/media", rawParser, wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    if (await isClosed(a.plan)) return res.status(409).json({ error: "Yeh chat band ho chuki hai" });
    const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const isImage = IMAGE_TYPES.includes(mime), isAudio = AUDIO_TYPES.includes(mime);
    if (!isImage && !isAudio) return res.status(400).json({ error: "Sirf photo ya voice note" });
    const data = req.body;
    if (!Buffer.isBuffer(data) || !data.length) return res.status(400).json({ error: "File khaali hai" });
    if (data.length > MAX_MEDIA) return res.status(413).json({ error: "File bohat bari hai" });
    let duration = null;
    if (isAudio) {
      duration = Math.round(Number(req.query.duration) || 0);
      if (duration < 1 || duration > 60) return res.status(400).json({ error: "Voice note 1 minute tak" });
    }
    if (tooFast(a.u.id)) return res.status(429).json({ error: "Thora aaram se 😅" });
    const [m] = await pool.query("INSERT INTO plan_media (plan_id, user_id, mime, size, data) VALUES (?, ?, ?, ?, ?)",
      [a.plan.id, a.u.id, mime, data.length, data]);
    await pool.query("INSERT INTO plan_messages (plan_id, user_id, kind, body, media_id, duration) VALUES (?, ?, ?, '', ?, ?)",
      [a.plan.id, a.u.id, isImage ? "image" : "voice", m.insertId, duration]);
    fanOut(a.plan, a.u, isImage ? "📷 Photo" : "🎤 Voice note").catch(() => {});
    res.json({ messages: await messages(a.plan, a.u, a.member.role === "creator") });
  }));

  // Only members of that plan can open a photo or voice note
  app.get("/api/media/:id", wrap(async (req, res) => {
    const u = await currentUser(req);
    if (!u) return res.status(401).end();
    const [[f]] = await pool.query("SELECT id, plan_id, mime, data FROM plan_media WHERE id = ?", [Number(req.params.id)]);
    if (!f) return res.status(404).end();
    const [[m]] = await pool.query("SELECT 1 AS x FROM plan_members WHERE plan_id = ? AND user_id = ?", [f.plan_id, u.id]);
    if (!m) return res.status(403).end();
    res.setHeader("Content-Type", f.mime);
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", "inline");
    res.send(f.data);
  }));

  async function loadMsg(plan, id) {
    const [[msg]] = await pool.query("SELECT * FROM plan_messages WHERE id = ? AND plan_id = ?", [Number(id), plan.id]);
    return msg || null;
  }

  app.post("/api/plans/:code/chat/:id/react", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    const msg = await loadMsg(a.plan, req.params.id);
    if (!msg || msg.deleted_at || msg.kind === "system") return res.status(404).json({ error: "Message nahi mila" });
    const emoji = String((req.body || {}).emoji || "");
    if (!REACTIONS.includes(emoji)) return res.status(400).json({ error: "Galat reaction" });
    const [[had]] = await pool.query("SELECT emoji FROM message_reactions WHERE message_id = ? AND user_id = ?", [msg.id, a.u.id]);
    if (had && had.emoji === emoji) await pool.query("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?", [msg.id, a.u.id]);
    else await pool.query("REPLACE INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)", [msg.id, a.u.id, emoji]);
    res.json({ messages: await messages(a.plan, a.u, a.member.role === "creator") });
  }));

  app.delete("/api/plans/:code/chat/:id", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    const msg = await loadMsg(a.plan, req.params.id);
    if (!msg || msg.deleted_at || msg.kind === "system") return res.status(404).json({ error: "Message nahi mila" });
    if (msg.user_id !== a.u.id && a.member.role !== "creator") return res.status(403).json({ error: "Sirf apna message delete kar sakte ho" });
    await pool.query("UPDATE plan_messages SET deleted_at = NOW(), body = '' WHERE id = ?", [msg.id]);
    if (msg.media_id) await pool.query("DELETE FROM plan_media WHERE id = ?", [msg.media_id]);
    await pool.query("DELETE FROM message_reactions WHERE message_id = ?", [msg.id]);
    res.json({ messages: await messages(a.plan, a.u, a.member.role === "creator") });
  }));

  app.post("/api/plans/:code/chat/:id/report", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    const msg = await loadMsg(a.plan, req.params.id);
    if (!msg || msg.kind === "system") return res.status(404).json({ error: "Message nahi mila" });
    if (msg.user_id === a.u.id) return res.status(400).json({ error: "Apna message report nahi kar sakte" });
    await pool.query("INSERT IGNORE INTO chat_reports (message_id, reporter_id) VALUES (?, ?)", [msg.id, a.u.id]);
    const [[who]] = await pool.query("SELECT name, email FROM users WHERE id = ?", [msg.user_id]);
    mailAdmin && mailAdmin(
      `PlanChat report: "${a.plan.title}" (${a.plan.code})`,
      `Reported by: ${a.u.name} (${a.u.email || "-"})\nMessage by: ${who ? who.name + " (" + (who.email || "-") + ")" : "-"}\n` +
      `Type: ${msg.kind}\nText: ${msg.body || "(photo or voice note)"}\nMessage id: ${msg.id}\nPlan: https://getchalo.pk/app/p/${a.plan.code}`
    ).catch(() => {});
    res.json({ ok: true });
  }));

  app.post("/api/plans/:code/chat/mute", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    const muted = !!(req.body || {}).muted;
    await pool.query("UPDATE plan_members SET chat_muted = ? WHERE plan_id = ? AND user_id = ?", [muted ? 1 : 0, a.plan.id, a.u.id]);
    res.json({ muted });
  }));

  // Host removes someone from the plan (and its chat)
  app.post("/api/plans/:code/remove", wrap(async (req, res) => {
    const a = await access(req, res); if (!a) return;
    if (a.member.role !== "creator") return res.status(403).json({ error: "Sirf host kisi ko nikal sakta hai" });
    const target = Number((req.body || {}).userId);
    if (!Number.isInteger(target) || target === a.u.id) return res.status(400).json({ error: "Kisko nikalna hai?" });
    const [[who]] = await pool.query("SELECT u.name FROM plan_members m JOIN users u ON u.id = m.user_id WHERE m.plan_id = ? AND m.user_id = ?", [a.plan.id, target]);
    if (!who) return res.status(404).json({ error: "Yeh banda plan mein nahi hai" });
    await pool.query("DELETE FROM plan_members WHERE plan_id = ? AND user_id = ?", [a.plan.id, target]);
    await pool.query("DELETE FROM plan_votes WHERE plan_id = ? AND user_id = ?", [a.plan.id, target]);
    await system(a.plan.id, `${first(who.name)} ko plan se nikal diya gaya`);
    res.json({ ok: true });
  }));

  // Clean-up: photos and voice notes go 7 days after a pakka plan, or 30 days after upload
  async function cleanup() {
    const [old] = await pool.query(
      `SELECT f.id FROM plan_media f JOIN plans p ON p.id = f.plan_id LEFT JOIN plan_times t ON t.id = p.final_time_id
       WHERE (p.status = 'locked' AND t.starts_at IS NOT NULL AND t.starts_at < ?) OR f.created_at < (NOW() - INTERVAL 30 DAY)`,
      [pkt(-24 * 7)]);
    for (const f of old) {
      await pool.query("DELETE FROM plan_media WHERE id = ?", [f.id]);
      await pool.query("UPDATE plan_messages SET deleted_at = NOW() WHERE media_id = ? AND deleted_at IS NULL", [f.id]);
    }
    return old.length;
  }
  if (opts.timers !== false) {
    const tick = () => cleanup().catch((e) => console.error("Chat cleanup:", e.message));
    setTimeout(tick, 60 * 1000).unref();
    setInterval(tick, 6 * 3600 * 1000).unref();
  }

  return { system, cleanup };
}

module.exports = { mountChat, QUICK, REACTIONS };
