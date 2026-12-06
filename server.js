// chalo — coming soon + waitlist
// Run: npm install && npm start
const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const FILE = path.join(DATA_DIR, "waitlist.json");
const ADMIN_KEY = process.env.ADMIN_KEY || ""; // set this in Hostinger to download the list

fs.mkdirSync(DATA_DIR, { recursive: true });
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return []; } };
const save = (list) => fs.writeFileSync(FILE, JSON.stringify(list, null, 2));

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
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/count", (req, res) => res.json({ count: load().length }));

app.post("/api/waitlist", (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60);
  const phone = normalisePK(req.body.phone);
  const city = String(req.body.city || "").trim().slice(0, 40);
  if (name.length < 2) return res.status(400).json({ error: "Naam to batao 🙂" });
  if (!phone) return res.status(400).json({ error: "Sahi WhatsApp number dalo (03xx xxxxxxx)" });

  const list = load();
  const existing = list.findIndex((p) => p.phone === phone);
  if (existing !== -1) return res.json({ position: existing + 1, already: true });

  list.push({ name, phone, city, at: new Date().toISOString() });
  save(list);
  res.json({ position: list.length, already: false });
});

// Download the list as CSV: https://getchalo.pk/admin/waitlist.csv?key=YOUR_ADMIN_KEY
app.get("/admin/waitlist.csv", (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(404).send("Not found");
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = [["#", "Name", "WhatsApp", "City", "Joined"]].concat(
    load().map((p, i) => [i + 1, p.name, p.phone, p.city, p.at])
  );
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", "attachment; filename=chalo-waitlist.csv");
  res.send(rows.map((r) => r.map(esc).join(",")).join("\n"));
});

app.listen(PORT, () => console.log(`chalo is live on port ${PORT}`));
