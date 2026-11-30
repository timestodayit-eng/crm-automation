// mConnex থেকে পুরনো কল এনে ডেটাবেসে জমা রাখা (শুধু রেকর্ড — এগুলোতে কখনো SMS বা ভয়েস কল যায় না)
// mConnex খুব ধীর, তাই পুরো দিন একবারে না চেয়ে ১ ঘণ্টার ছোট অংশে ভাগ করে পিছনের চেকের লাইনে দেওয়া হয়।
// লাইনটা নিয়মিত কাজের পরে, একটা একটা করে, এলোমেলো বিরতিতে চলে; ব্যর্থ অংশ পরে আবার চেষ্টা হয়।
const dbm = require('./db');
const time = require('./time');

const MAX_DAYS = 120;
const SLICE_MINUTES = 60;

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// কত পর্যন্ত টানা নিরাপদ: প্রথম সিঙ্কের আগ পর্যন্ত, আর কখনোই গতকালের পরে না —
// যাতে নতুন কল আগেভাগে রেকর্ড হয়ে গিয়ে তাদের SMS বাদ না পড়ে
function safeEnd(site) {
  const yesterdayEnd = `${addDays(time.now().slice(0, 10), -1)} 23:59:59`;
  return site.baseline_at && site.baseline_at < yesterdayEnd ? site.baseline_at : yesterdayEnd;
}

function status(siteId) {
  const r = dbm
    .get()
    .prepare(
      `SELECT COUNT(*) total, SUM(done) done, SUM(done = 0) pending, SUM(done = 0 AND tries > 0) failing, SUM(gave_up) gave_up,
              COALESCE(SUM(new_rows), 0) added, COALESCE(SUM(rows), 0) seen, MIN(start_at) first, MAX(end_at) last
       FROM fetch_jobs WHERE site_id = ? AND kind = 'archive'`
    )
    .get(siteId);
  if (!r.total) return null;
  return { ...r, running: r.pending > 0, from: String(r.first).slice(0, 10), to: String(r.last).slice(0, 10) };
}

function cancel(siteId) {
  const n = dbm.get().prepare("DELETE FROM fetch_jobs WHERE site_id = ? AND kind = 'archive' AND done = 0").run(siteId).changes;
  if (n) dbm.logEvent(siteId, 'info', `পুরনো কল আনা বাতিল — ${n}টি বাকি অংশ লাইন থেকে সরানো হলো`);
  return n;
}

// from/to: "YYYY-MM-DD"
function start(siteId, from, to) {
  const engine = require('./engine');
  const db = dbm.get();
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site) return { error: 'সাইট পাওয়া যায়নি' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return { error: 'শুরু আর শেষের তারিখ দিন' };
  if (from > to) [from, to] = [to, from];
  const limit = safeEnd(site);
  const lastDay = limit.slice(0, 10);
  if (from > lastDay) return { error: `${lastDay}-এর পরের কল বট নিয়মিত নিজেই টানছে — তার আগের তারিখ দিন` };
  if (to > lastDay) to = lastDay;
  if (addDays(from, MAX_DAYS - 1) < to) to = addDays(from, MAX_DAYS - 1);
  const startAt = `${from} 00:00:00`;
  let endAt = `${addDays(to, 1)} 00:00:00`;
  if (endAt > limit) endAt = limit;
  // আগে থেকে লাইনে থাকা একই সময়ের অংশ আবার দেওয়া হয় না
  db.prepare("DELETE FROM fetch_jobs WHERE site_id = ? AND kind = 'archive' AND done = 0 AND start_at >= ? AND end_at <= ?").run(siteId, startAt, endAt);
  const parts = engine.queueRange(site, startAt, endAt, 'archive', { recordOnly: true, sliceMinutes: SLICE_MINUTES });
  const days = Math.round((time.parse(endAt) - time.parse(startAt)) / 86400000) || 1;
  dbm.logEvent(siteId, 'info', `পুরনো কল আনা লাইনে দেওয়া হলো: ${from} থেকে ${to} (${parts}টি ১ ঘণ্টার অংশ)`);
  return { started: true, days, parts, from, to };
}

module.exports = { start, status, cancel, safeEnd };
