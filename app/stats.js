// chalo app — Stats page for Zara: /admin/stats?key=ADMIN_KEY
// Read-only numbers from the database: people, plans, cafés, top spots.
// Time windows are "last 7 days" style, so they don't depend on the server's clock zone.
const { page, logo, esc } = require("./partners");

const WEEKS = 8;

function pct(a, b) {
  return b ? Math.round((a / b) * 100) : 0;
}
function change(now, before) {
  if (!before && !now) return { text: "–", cls: "muted" };
  if (!before) return { text: "nayi shuruat", cls: "up" };
  const p = Math.round(((now - before) / before) * 100);
  if (p === 0) return { text: "same", cls: "muted" };
  return { text: (p > 0 ? "▲ " : "▼ ") + Math.abs(p) + "%", cls: p > 0 ? "up" : "down" };
}
const fmt = (n) => Number(n || 0).toLocaleString("en-US");

async function mountStats(app, pool, opts = {}) {
  const { wrap } = opts;
  const adminKey = () => (opts.adminKey != null ? opts.adminKey : process.env.ADMIN_KEY || "");

  // One number from a query that returns a row with "n"
  async function n(sql, a = []) {
    try {
      const [rows] = await pool.query(sql, a);
      return Number((rows[0] && rows[0].n) || 0);
    } catch (e) {
      return 0; // a table may not exist yet (e.g. no partners)
    }
  }
  async function rows(sql, a = []) {
    try { return (await pool.query(sql, a))[0]; } catch (e) { return []; }
  }
  // Counts per week for the last WEEKS weeks (index 0 = this week)
  async function weekly(table, col) {
    const out = new Array(WEEKS).fill(0);
    const r = await rows(
      `SELECT FLOOR(TIMESTAMPDIFF(DAY, ${col}, NOW()) / 7) AS w, COUNT(*) AS n FROM ${table}
       WHERE ${col} >= NOW() - INTERVAL ${WEEKS * 7} DAY GROUP BY w`
    );
    r.forEach((x) => { const w = Number(x.w); if (w >= 0 && w < WEEKS) out[w] = Number(x.n); });
    return out;
  }

  async function collect() {
    const s = {};
    // People
    s.waitlist = await n("SELECT COUNT(*) AS n FROM waitlist");
    s.waitlist3 = await n("SELECT COUNT(*) AS n FROM (SELECT referred_by FROM waitlist WHERE referred_by IS NOT NULL GROUP BY referred_by HAVING COUNT(*) >= 3) t");
    s.referred = await n("SELECT COUNT(*) AS n FROM waitlist WHERE referred_by IS NOT NULL");
    s.users = await n("SELECT COUNT(*) AS n FROM users");
    s.inside = await n("SELECT COUNT(*) AS n FROM users WHERE access_via IS NOT NULL");
    s.profiles = await n("SELECT COUNT(*) AS n FROM users WHERE profile_done = 1");
    s.active7 = await n("SELECT COUNT(*) AS n FROM users WHERE last_seen_at >= NOW() - INTERVAL 7 DAY");
    // Plans
    s.plans = await n("SELECT COUNT(*) AS n FROM plans");
    s.locked = await n("SELECT COUNT(*) AS n FROM plans WHERE status = 'locked'");
    s.groupPlans = await n("SELECT COUNT(*) AS n FROM (SELECT plan_id FROM plan_members GROUP BY plan_id HAVING COUNT(*) >= 2) t");
    s.avgGroup = await n("SELECT ROUND(AVG(c), 1) AS n FROM (SELECT COUNT(*) AS c FROM plan_members m JOIN plans p ON p.id = m.plan_id WHERE p.status = 'locked' GROUP BY m.plan_id) t");
    s.billPlans = await n("SELECT COUNT(DISTINCT plan_id) AS n FROM plan_bills");
    s.chatPlans = await n("SELECT COUNT(DISTINCT plan_id) AS n FROM plan_messages WHERE user_id IS NOT NULL");
    s.messages = await n("SELECT COUNT(*) AS n FROM plan_messages WHERE user_id IS NOT NULL");
    // This week vs last week
    const two = async (table, col, extra = "") => [
      await n(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} >= NOW() - INTERVAL 7 DAY ${extra}`),
      await n(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} >= NOW() - INTERVAL 14 DAY AND ${col} < NOW() - INTERVAL 7 DAY ${extra}`),
    ];
    s.week = {
      waitlist: await two("waitlist", "joined_at"),
      users: await two("users", "created_at"),
      plans: await two("plans", "created_at"),
      locked: await two("plans", "locked_at"),
      visits: await two("partner_visits", "created_at"),
    };
    s.weekly = { users: await weekly("users", "created_at"), plans: await weekly("plans", "created_at"), waitlist: await weekly("waitlist", "joined_at") };
    // Cafés
    s.visits = await n("SELECT COUNT(*) AS n FROM partner_visits");
    s.visitPeople = await n("SELECT COALESCE(SUM(people), 0) AS n FROM partner_visits");
    s.cafes = await rows(
      `SELECT p.name, p.area, p.active, p.counter_scans,
         (SELECT COUNT(*) FROM partner_visits v WHERE v.partner_id = p.id) AS g_all,
         (SELECT COALESCE(SUM(people), 0) FROM partner_visits v WHERE v.partner_id = p.id) AS p_all,
         (SELECT COUNT(*) FROM partner_visits v WHERE v.partner_id = p.id AND v.created_at >= NOW() - INTERVAL 30 DAY) AS g30,
         (SELECT COALESCE(SUM(people), 0) FROM partner_visits v WHERE v.partner_id = p.id AND v.created_at >= NOW() - INTERVAL 30 DAY) AS p30
       FROM partners p ORDER BY g_all DESC, p.name`
    );
    // Spots
    s.topPicked = await rows(
      `SELECT sp.name, MAX(sp.area) AS area, COUNT(*) AS n FROM plans p JOIN plan_spots sp ON sp.id = p.final_spot_id
       WHERE p.status = 'locked' GROUP BY sp.name ORDER BY n DESC, sp.name LIMIT 10`
    );
    s.topSuggested = await rows(
      "SELECT name, MAX(area) AS area, COUNT(DISTINCT plan_id) AS n FROM plan_spots GROUP BY name ORDER BY n DESC, name LIMIT 10"
    );
    s.areas = await rows("SELECT area, COUNT(*) AS n FROM plans WHERE area <> '' GROUP BY area ORDER BY n DESC LIMIT 8");
    // Who
    s.cities = await rows("SELECT city, COUNT(*) AS n FROM users WHERE city <> '' GROUP BY city ORDER BY n DESC");
    s.unis = await rows("SELECT university, COUNT(*) AS n FROM users WHERE university <> '' GROUP BY university ORDER BY n DESC LIMIT 8");
    s.wlCities = await rows("SELECT city, COUNT(*) AS n FROM waitlist WHERE city <> '' GROUP BY city ORDER BY n DESC LIMIT 5");
    return s;
  }

  function bars(list, label, valueKey = "n") {
    if (!list.length) return '<p class="muted small" style="margin-top:8px">Abhi data nahi.</p>';
    const max = Math.max(...list.map((r) => Number(r[valueKey]) || 0), 1);
    return `<div class="bl">${list.map((r) => {
      const v = Number(r[valueKey]) || 0;
      return `<div class="br"><div class="bn">${esc(label(r))}</div><div class="bt"><i style="width:${Math.max(4, Math.round((v / max) * 100))}%"></i></div><b>${fmt(v)}</b></div>`;
    }).join("")}</div>`;
  }

  function weekChart(s) {
    const series = [["Waitlist", s.weekly.waitlist, "#D4FF3A"], ["App users", s.weekly.users, "#7C3AED"], ["Plans", s.weekly.plans, "#111014"]];
    const max = Math.max(1, ...series.flatMap((x) => x[1]));
    const label = (i) => (i === 0 ? "Is hafte" : i === 1 ? "Pichle" : i + " hafte pehle");
    const cols = [];
    for (let i = WEEKS - 1; i >= 0; i--) {
      cols.push(`<div class="wc"><div class="wbars">${series.map(([name, v, c]) => `<i title="${name}: ${v[i]}" style="height:${Math.round((v[i] / max) * 100)}%;background:${c}"></i>`).join("")}</div><span>${label(i)}</span></div>`);
    }
    return `<div class="wk">${cols.join("")}</div>
<div class="legend">${series.map(([name, , c]) => `<span><i style="background:${c}"></i>${name}</span>`).join("")}</div>`;
  }

  app.get(
    "/admin/stats",
    wrap(async (req, res) => {
      const k = adminKey();
      if (!k || req.query.key !== k) return res.status(404).send("Not found");
      const s = await collect();
      const key = encodeURIComponent(k);
      const tile = (v, l, sub) => `<div class="stat"><b>${v}</b><span>${l}</span>${sub ? `<em>${sub}</em>` : ""}</div>`;
      const wk = (name, pair) => {
        const c = change(pair[0], pair[1]);
        return `<tr><td>${name}</td><td><b>${fmt(pair[0])}</b></td><td class="muted">${fmt(pair[1])}</td><td class="${c.cls}">${c.text}</td></tr>`;
      };
      const pitch = [
        `${fmt(s.waitlist)} log chalo ki waitlist pe hain`,
        s.referred ? ` (${fmt(s.referred)} doston ke invite se aaye)` : "",
        s.users ? `. ${fmt(s.users)} log app pe sign up kar chuke hain` : "",
        s.plans ? `, ${fmt(s.plans)} plans bane aur ${fmt(s.locked)} pakka hue` : "",
        s.visits ? `. Partner cafés pe ${fmt(s.visits)} groups (${fmt(s.visitPeople)} log) aaye` : "",
        ".",
      ].join("").replace(" .", ".");
      const pitchEn = [
        `${fmt(s.waitlist)} people on the chalo waitlist`,
        s.referred ? ` (${fmt(s.referred)} joined through a friend's invite)` : "",
        s.users ? `, ${fmt(s.users)} app sign-ups` : "",
        s.plans ? `, ${fmt(s.plans)} plans made and ${fmt(s.locked)} confirmed` : "",
        s.visits ? `, and ${fmt(s.visits)} groups (${fmt(s.visitPeople)} people) sent to partner cafés` : "",
        ".",
      ].join("");

      const cafeRows = s.cafes.map((c) => `<tr><td><b>${esc(c.name)}</b>${c.active ? "" : ' <span class="muted small">(off)</span>'}<br><span class="muted small">${esc(c.area || "")}</span></td>
<td><b>${fmt(c.g30)}</b> groups<br><span class="muted small">${fmt(c.p30)} log</span></td><td>${fmt(c.g_all)} groups<br><span class="muted small">${fmt(c.p_all)} log</span></td><td>${fmt(c.counter_scans)}</td></tr>`).join("");

      res.setHeader("Cache-Control", "no-store");
      res.send(page("chalo · Stats", `
<style>
.stats{grid-template-columns:repeat(3,1fr)}
.stat em{display:block;font-style:normal;font-size:12px;color:var(--muted);margin-top:2px}
.up{color:var(--green);font-weight:700}.down{color:var(--red);font-weight:700}
.bl{margin-top:10px}.br{display:grid;grid-template-columns:minmax(90px,38%) 1fr 44px;gap:10px;align-items:center;padding:5px 0;font-size:14px}
.bn{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bt{height:12px;background:var(--cream);border-radius:99px;overflow:hidden}
.bt i{display:block;height:100%;background:var(--pur);border-radius:99px}.br b{text-align:right}
.wk{display:flex;gap:8px;align-items:flex-end;height:170px;margin-top:14px;padding-bottom:22px}
.wc{flex:1;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;position:relative}
.wbars{display:flex;gap:2px;align-items:flex-end;height:100%;width:100%;justify-content:center}
.wbars i{width:28%;max-width:14px;border:1.5px solid var(--ink);border-radius:4px 4px 0 0;min-height:2px}
.wc span{position:absolute;bottom:-22px;font-size:11px;color:var(--muted);white-space:nowrap}
.legend{display:flex;gap:14px;font-size:13px;margin-top:8px}.legend i{display:inline-block;width:11px;height:11px;border:1.5px solid var(--ink);border-radius:3px;margin-right:5px;vertical-align:-1px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.pitch{background:var(--cream);border-radius:14px;padding:12px 14px;font-size:15px;line-height:1.5;margin-top:10px}
.funnel .br{grid-template-columns:minmax(120px,42%) 1fr 70px}
@media(max-width:640px){.stats{grid-template-columns:repeat(2,1fr)}.two{grid-template-columns:1fr}}
</style>
${logo()}
<h1 style="margin-top:14px">chalo stats 📊</h1>
<p class="muted">Asli numbers, seedha database se. Page kholte hi taaza hote hain.
<a href="/admin/access?key=${key}">Gate</a> · <a href="/admin/partners?key=${key}">Cafés</a></p>

<div class="stats">
${tile(fmt(s.waitlist), "waitlist", `${fmt(s.waitlist3)} ne 3+ dost bulaye`)}
${tile(fmt(s.users), "app users", `${fmt(s.inside)} andar · ${fmt(s.active7)} is hafte active`)}
${tile(fmt(s.plans), "plans bane", `${fmt(s.groupPlans)} mein 2+ log`)}
${tile(fmt(s.locked), "plans pakka", `${pct(s.locked, s.plans)}% plans lock hue`)}
${tile(s.avgGroup ? String(s.avgGroup) : "–", "log per pakka plan", "average group")}
${tile(fmt(s.visits), "café visits", `${fmt(s.visitPeople)} log`)}
</div>

<div class="card"><h2>Pitch ke liye ek line ✍️</h2>
<p class="muted small" style="margin-top:6px">Café, NIC ya Startup Pakistan ko bhejne ke liye. Numbers khud update hote hain.</p>
<div class="pitch">${esc(pitchEn)}</div>
<div class="pitch">${esc(pitch)}</div></div>

<div class="card"><h2>Is hafte vs pichle hafte</h2>
<table style="margin-top:8px"><tr><th></th><th>Last 7 din</th><th>Us se pehle 7 din</th><th>Farq</th></tr>
${wk("Waitlist sign-ups", s.week.waitlist)}${wk("Naye app users", s.week.users)}${wk("Plans bane", s.week.plans)}${wk("Plans pakka", s.week.locked)}${wk("Café visits", s.week.visits)}
</table></div>

<div class="card"><h2>Pichle ${WEEKS} hafte</h2>${weekChart(s)}</div>

<div class="card funnel"><h2>Plan ka safar</h2>
<p class="muted small" style="margin-top:6px">Kitne plans har step tak pohanche.</p>
${bars([
  { k: "Plan bana", n: s.plans },
  { k: "2+ log join hue", n: s.groupPlans },
  { k: "Chat mein baat hui", n: s.chatPlans },
  { k: "Pakka (lock) hua", n: s.locked },
  { k: "Bill split hua", n: s.billPlans },
], (r) => r.k)}
<p class="muted small" style="margin-top:8px">${fmt(s.messages)} chat messages total.</p></div>

<div class="card"><h2>Partner cafés 🎁</h2>
${s.cafes.length ? `<table style="margin-top:8px"><tr><th>Café</th><th>Last 30 din</th><th>Total</th><th>QR scans</th></tr>${cafeRows}</table>` : '<p class="muted" style="margin-top:8px">Abhi koi partner café nahi.</p>'}</div>

<div class="two">
<div class="card"><h2>Sab se zyada chuni gayi jagah</h2><p class="muted small" style="margin-top:6px">Pakka plans mein jeetne wale spots</p>${bars(s.topPicked, (r) => r.name)}</div>
<div class="card"><h2>Sab se zyada suggest hui</h2><p class="muted small" style="margin-top:6px">Kitne plans mein naam aaya</p>${bars(s.topSuggested, (r) => r.name)}</div>
</div>

<div class="two">
<div class="card"><h2>Areas</h2>${bars(s.areas, (r) => r.area)}</div>
<div class="card"><h2>Universities</h2>${bars(s.unis, (r) => r.university)}</div>
</div>

<div class="two">
<div class="card"><h2>App users: city</h2>${bars(s.cities, (r) => r.city)}</div>
<div class="card"><h2>Waitlist: city</h2>${bars(s.wlCities, (r) => r.city)}</div>
</div>
`, { wide: true }));
    })
  );

  return { collect };
}

module.exports = { mountStats, change, pct };
