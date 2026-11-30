// একদিনের কল ঘণ্টা ধরে ধরে দেখা, আর কোন সময় এখনো mConnex থেকে আনা বাকি:
//   node scripts/check-day.js                 → আজকের হিসাব
//   node scripts/check-day.js 2026-11-29      → নির্দিষ্ট দিনের হিসাব
//   node scripts/check-day.js 2026-11-29 --fill → পুরো দিনটা ছোট ছোট অংশে আবার mConnex থেকে আনার লাইনে দেওয়া
//        (পেছনে ধীরে ধীরে চলে; নতুন পাওয়া পুরনো মিসড কলে SMS যায় না — শুধু "কত মিনিট পুরনো পর্যন্ত SMS" সীমার ভেতরেরগুলোতে যায়)
// শেষে [সাইট-আইডি] দেওয়া যায়, না দিলে প্রথম সাইট। ডেটাবেস থেকে পড়ে — mConnex-এ কোনো অনুরোধ যায় না।
require('dotenv').config();
const dbm = require('../src/db');
const engine = require('../src/engine');
const time = require('../src/time');

const args = process.argv.slice(2);
const fill = args.includes('--fill');
const day = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || time.now().slice(0, 10);
const siteId = Number(args.find((a) => /^\d+$/.test(a))) || null;
const db = dbm.init();
const site = siteId ? db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId) : db.prepare('SELECT * FROM sites ORDER BY id LIMIT 1').get();
if (!site) {
  console.log('কোনো সাইট নেই');
  process.exit(0);
}
const start = `${day} 00:00:00`;
const end = day === time.now().slice(0, 10) ? time.now() : `${day} 23:59:59`;
console.log(`সাইট: ${site.name} (id ${site.id}) — ${day}\n`);

const rows = db
  .prepare(
    `SELECT substr(call_date, 12, 2) h, COUNT(*) total, SUM(UPPER(status) = 'MISSED CALL') missed, SUM(UPPER(status) = 'ANSWERED') answered
     FROM calls WHERE site_id = ? AND call_date >= ? AND call_date <= ? GROUP BY h ORDER BY h`
  )
  .all(site.id, start, end);
const pend = db.prepare('SELECT start_at, end_at, verified_min, tries FROM fetch_jobs WHERE site_id = ? AND done = 0 AND end_at > ? AND start_at < ?').all(site.id, start, end);
const byHour = new Map(rows.map((r) => [r.h, r]));
console.log('ঘণ্টা   মোট  মিসড  রিসিভ  অবস্থা');
let tm = 0;
let tt = 0;
const lastHour = Number(end.slice(11, 13));
for (let i = 0; i <= lastHour; i++) {
  const h = String(i).padStart(2, '0');
  const r = byHour.get(h) || { total: 0, missed: 0, answered: 0 };
  tm += r.missed;
  tt += r.total;
  const hs = `${day} ${h}:00:00`;
  const he = `${day} ${h}:59:59`;
  const mine = pend.filter((p) => p.end_at > hs && p.start_at < he);
  const never = mine.filter((p) => p.verified_min < 0).length;
  const failing = mine.filter((p) => p.tries > 0).length;
  const note = never ? `এখনো আনা বাকি (${never}টি অংশ)${failing ? `, ${failing}টি ব্যর্থ হয়ে আবার চেষ্টার অপেক্ষায়` : ''}` : mine.length ? 'আনা হয়েছে, আবার দেখা বাকি' : r.total ? 'ঠিক আছে' : 'কোনো কল নেই';
  console.log(`${h}:00  ${String(r.total).padStart(4)}  ${String(r.missed).padStart(4)}  ${String(r.answered).padStart(5)}  ${note}`);
}
console.log(`\nমোট: ${tt}টি কল, ${tm}টি মিসড কল`);
const d = engine.arrivalDelay(site.id);
if (d) console.log(`কল আমাদের কাছে পৌঁছাতে দেরি (শেষ ২৪ ঘণ্টা): অর্ধেক ${d.p50} মিনিটের মধ্যে, ৯০% ${d.p90} মিনিটের মধ্যে, সবচেয়ে দেরি ${d.max} মিনিট`);

if (fill) {
  const n = engine.queueRange(site, start, end, 'gap');
  dbm.logEvent(site.id, 'info', `check-day: ${day}-এর পুরো দিন আবার আনার লাইনে দেওয়া হলো (${n}টি অংশ)`);
  console.log(`\n✓ ${day}-এর পুরো দিন ${n}টি ছোট অংশে আবার আনার লাইনে দেওয়া হলো। সার্ভার চালু থাকলে পেছনে একে একে আসবে।`);
  console.log('  প্যানেলের সারাংশে "পিছনের চেক" অংশে অগ্রগতি দেখা যাবে। একই কল দুবার জমা হয় না।');
} else {
  console.log('\nপুরো দিনটা আবার mConnex থেকে আনতে শেষে --fill দিন');
}
