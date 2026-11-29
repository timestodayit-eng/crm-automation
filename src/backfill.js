// mConnex থেকে পুরনো কল এনে ডেটাবেসে জমা রাখা (শুধু রেকর্ড — এগুলোতে কখনো SMS বা ভয়েস কল যায় না)
// দিন ধরে ধরে টানে, প্রতিটা দিনের মাঝে এলোমেলো বিরতি দেয়, যাতে mConnex-এ চাপ বা কোনো ছন্দ না পড়ে।
const dbm = require('./db');
const time = require('./time');
const mconnex = require('./mconnex');
const { localNumber } = require('./sms');

const jobs = new Map(); // siteId → অবস্থা
const MAX_DAYS = 120;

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
  const j = jobs.get(siteId);
  return j ? { ...j } : null;
}

function cancel(siteId) {
  const j = jobs.get(siteId);
  if (j && j.running) j.cancelled = true;
  return !!j;
}

function sleep(ms, job) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => (job.cancelled || Date.now() - t0 >= ms ? resolve() : setTimeout(tick, 500));
    tick();
  });
}

// from/to: "YYYY-MM-DD"
function start(siteId, from, to, { pauseMs = [20000, 60000] } = {}) {
  const prev = jobs.get(siteId);
  if (prev && prev.running) return { error: 'পুরনো কল আনা আগে থেকেই চলছে' };
  const db = dbm.get();
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site) return { error: 'সাইট পাওয়া যায়নি' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return { error: 'শুরু আর শেষের তারিখ দিন' };
  if (from > to) [from, to] = [to, from];
  const limit = safeEnd(site);
  const lastDay = limit.slice(0, 10);
  if (from > lastDay) return { error: `${lastDay}-এর পরের কল বট নিয়মিত নিজেই টানছে — তার আগের তারিখ দিন` };
  if (to > lastDay) to = lastDay;
  const days = [];
  for (let d = from; d <= to && days.length < MAX_DAYS; d = addDays(d, 1)) days.push(d);

  const job = { running: true, cancelled: false, from, to: days[days.length - 1], totalDays: days.length, doneDays: 0, current: null, seen: 0, added: 0, errors: [], startedAt: time.now(), finishedAt: null };
  jobs.set(siteId, job);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO calls (site_id, linked_id, call_date, caller, called, status, answered_duration, total_duration, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  (async () => {
    dbm.logEvent(siteId, 'info', `পুরনো কল আনা শুরু: ${job.from} থেকে ${job.to} (${days.length} দিন)`);
    for (const day of days) {
      if (job.cancelled) break;
      job.current = day;
      const fresh = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
      const end = `${day} 23:59:59` > limit ? limit : `${day} 23:59:59`;
      try {
        const rows = await mconnex.fetchCalls({ ...fresh, page_limit: 500 }, `${day} 00:00:00`, end);
        let added = 0;
        db.transaction(() => {
          for (const r of rows) {
            if (!r || !r.linkedId || !r.caller) continue;
            added += insert.run(siteId, String(r.linkedId), String(r.date), localNumber(r.caller), String(r.called || ''), String(r.status || ''), Number(r.answeredDuration) || 0, Number(r.totalDuration) || 0, time.now()).changes;
          }
        })();
        job.seen += rows.length;
        job.added += added;
      } catch (e) {
        job.errors.push(`${day}: ${e.message}`);
        dbm.logEvent(siteId, 'error', `পুরনো কল (${day}) আনা যায়নি: ${e.message}`);
      }
      job.doneDays++;
      if (job.doneDays < days.length && !job.cancelled) {
        await sleep(pauseMs[0] + Math.random() * (pauseMs[1] - pauseMs[0]), job);
      }
    }
    job.running = false;
    job.current = null;
    job.finishedAt = time.now();
    dbm.logEvent(
      siteId,
      job.errors.length ? 'error' : 'info',
      `পুরনো কল আনা ${job.cancelled ? 'বাতিল হলো' : 'শেষ'}: ${job.doneDays}/${job.totalDays} দিন, ${job.seen}টি কল দেখা, ${job.added}টি নতুন জমা${job.errors.length ? `, ${job.errors.length} দিনে সমস্যা` : ''}`
    );
  })();
  return { started: true, days: days.length, from: job.from, to: job.to };
}

module.exports = { start, status, cancel, safeEnd };
