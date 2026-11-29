// একদিনের কল mConnex আর আমাদের ডেটাবেসে মিলিয়ে দেখা:
//   node scripts/check-day.js                 → আজকের হিসাব
//   node scripts/check-day.js 2026-11-29      → নির্দিষ্ট দিনের হিসাব
//   node scripts/check-day.js 2026-11-29 --save → যা বাদ পড়েছে সেগুলো ডেটাবেসে তুলে রাখা (শুধু রেকর্ড, কোনো SMS বা কল যাবে না)
// শেষে [সাইট-আইডি] দেওয়া যায়, না দিলে প্রথম সাইট। পাসওয়ার্ড বা টোকেন দেখায় না।
require('dotenv').config();
require('dns').setDefaultResultOrder('ipv4first');
const dbm = require('../src/db');
const mconnex = require('../src/mconnex');
const sms = require('../src/sms');
const time = require('../src/time');

(async () => {
  const args = process.argv.slice(2);
  const save = args.includes('--save');
  const day = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || time.now().slice(0, 10);
  const siteId = Number(args.find((a) => /^\d+$/.test(a))) || null;
  const db = dbm.init();
  const site = siteId ? db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId) : db.prepare('SELECT * FROM sites ORDER BY id LIMIT 1').get();
  if (!site) return console.log('কোনো সাইট নেই');

  const start = `${day} 00:00:00`;
  const end = day === time.now().slice(0, 10) ? time.now() : `${day} 23:59:59`;
  console.log(`সাইট: ${site.name} (id ${site.id})`);
  console.log(`সময়: ${start} থেকে ${end}`);
  console.log(`প্রতি পেজে চাওয়া হচ্ছে: ${site.page_limit}টা — mConnex ধীর, কয়েক মিনিট লাগতে পারে...\n`);

  const t0 = Date.now();
  let rows;
  try {
    rows = await mconnex.fetchCalls(site, start, end, {
      onPage: ({ page, rows: n, total, got }) =>
        console.log(`  পেজ ${page}: ${n}টা কল এলো (mConnex বলছে মোট ${total || '?'}টা, এ পর্যন্ত ${got}টা) — ${Math.round((Date.now() - t0) / 1000)}s`),
    });
  } catch (e) {
    return console.log(`\n✗ mConnex থেকে আনা যায়নি: ${e.message}`);
  }

  const by = (list) => list.reduce((m, r) => ((m[String(r.status || '?').toUpperCase()] = (m[String(r.status || '?').toUpperCase()] || 0) + 1), m), {});
  console.log(`\nmConnex-এ এই দিনে মোট ${rows.length}টা কল:`);
  for (const [k, v] of Object.entries(by(rows))) console.log(`  ${k}: ${v}`);
  if (rows[0]) console.log(`  (তারিখ দেখতে এমন: "${rows[0].date}")`);

  const have = new Set(db.prepare('SELECT linked_id FROM calls WHERE site_id = ?').all(site.id).map((r) => r.linked_id));
  const missing = rows.filter((r) => r && r.linkedId && !have.has(String(r.linkedId)));
  const dbDay = db.prepare('SELECT UPPER(status) s, COUNT(*) c FROM calls WHERE site_id = ? AND call_date >= ? AND call_date <= ? GROUP BY UPPER(status)').all(site.id, start, end);
  console.log(`\nআমাদের ডেটাবেসে এই দিনের কল:`);
  for (const r of dbDay) console.log(`  ${r.s}: ${r.c}`);
  console.log(`\nবাদ পড়েছে: ${missing.length}টা কল`);
  for (const [k, v] of Object.entries(by(missing))) console.log(`  ${k}: ${v}`);

  if (missing.length) {
    // কোন ঘণ্টায় বেশি বাদ পড়েছে
    const hours = {};
    for (const r of missing) {
      const h = String(r.date).slice(11, 13) || '?';
      hours[h] = (hours[h] || 0) + 1;
    }
    console.log('\nকোন ঘণ্টায় কতটা বাদ:');
    console.log('  ' + Object.keys(hours).sort().map((h) => `${h}টা: ${hours[h]}`).join(' · '));
  }

  if (save && missing.length) {
    const ins = db.prepare(
      `INSERT OR IGNORE INTO calls (site_id, linked_id, call_date, caller, called, status, answered_duration, total_duration, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let n = 0;
    db.transaction(() => {
      for (const r of missing) {
        if (!r.caller) continue;
        n += ins.run(site.id, String(r.linkedId), String(r.date), sms.localNumber(r.caller), String(r.called || ''), String(r.status || ''), Number(r.answeredDuration) || 0, Number(r.totalDuration) || 0, time.now()).changes;
      }
    })();
    dbm.logEvent(site.id, 'info', `check-day: ${day}-এর বাদ পড়া ${n}টি কল রেকর্ড করা হলো (SMS যায়নি)`);
    console.log(`\n✓ ${n}টা বাদ পড়া কল ডেটাবেসে তোলা হলো (কোনো SMS বা ভয়েস কল যায়নি)`);
  } else if (missing.length) {
    console.log('\nএগুলো ডেটাবেসে তুলতে একই কমান্ডের শেষে --save দিন (কোনো SMS যাবে না)');
  }
})();
