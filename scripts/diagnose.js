// কল কম আসছে কেন — এক জায়গায় সব তথ্য:
//   node scripts/diagnose.js            → ডেটাবেস থেকে অবস্থা (তাড়াতাড়ি, mConnex-এ কিছু পাঠায় না)
//   node scripts/diagnose.js --probe    → সাথে mConnex-এ একটা পরীক্ষা: ছোট সময় (১৫ মিনিট) চাইলে ঠিক ডাটা দেয় কিনা
//                                         (ধীর — ২০–৪০ মিনিট লাগতে পারে)
// পাসওয়ার্ড, টোকেন বা কাস্টমারের নাম্বার দেখায় না।
require('dotenv').config();
require('dns').setDefaultResultOrder('ipv4first');
const dbm = require('../src/db');
const mconnex = require('../src/mconnex');
const time = require('../src/time');

(async () => {
  const args = process.argv.slice(2);
  const probe = args.includes('--probe');
  const siteId = Number(args.find((a) => /^\d+$/.test(a))) || null;
  const db = dbm.init();
  const site = siteId ? db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId) : db.prepare('SELECT * FROM sites ORDER BY id LIMIT 1').get();
  if (!site) return console.log('কোনো সাইট নেই');
  const now = time.now();
  const today = now.slice(0, 10);
  console.log(`=== ${site.name} (id ${site.id}) — এখন ${now} ===`);
  console.log(`চালু: ${site.enabled ? 'হ্যাঁ' : 'না'} · টেস্ট মোড: ${site.dry_run ? 'হ্যাঁ' : 'না'} · হটলাইন: ${site.hotlines}`);
  console.log(`সেটিংস: বিরতি ${site.poll_min_minutes}-${site.poll_max_minutes} · ওভারল্যাপ ${site.overlap_min_minutes}-${site.overlap_max_minutes} · নিয়মিত সর্বোচ্চ ${site.live_window_max_minutes} · অংশ ${site.slice_minutes} · আবার দেখা ${site.recheck_minutes}মি/${site.recheck2_hours}ঘ · পেজ ${site.page_limit} · অপেক্ষা ${site.request_timeout_minutes}মি`);
  console.log(`শেষ চেক: ${site.last_poll_at || '—'} → ${site.last_poll_status || '—'}`);
  console.log(`শেষ সফল চেক পর্যন্ত: ${site.last_ok_end || '—'} · পরের চেক: ${site.next_poll_at || '—'} · প্রথম সিঙ্ক: ${site.baseline_at || '—'}`);

  console.log('\n--- আজ ঘণ্টা ধরে (ডেটাবেসে) ---');
  const hours = db
    .prepare(
      `SELECT substr(call_date, 12, 2) h, COUNT(*) t, SUM(UPPER(status) = 'MISSED CALL') m, SUM(UPPER(status) = 'ANSWERED') a
       FROM calls WHERE site_id = ? AND call_date >= ? GROUP BY h ORDER BY h`
    )
    .all(site.id, `${today} 00:00:00`);
  for (const r of hours) console.log(`  ${r.h}টা: মোট ${r.t}, মিসড ${r.m}, রিসিভ ${r.a}`);
  const tot = hours.reduce((x, r) => ({ t: x.t + r.t, m: x.m + r.m }), { t: 0, m: 0 });
  console.log(`  আজ মোট ${tot.t}টি কল, ${tot.m}টি মিসড`);
  const st = db.prepare('SELECT UPPER(status) s, COUNT(*) c FROM calls WHERE site_id = ? AND call_date >= ? GROUP BY s').all(site.id, `${today} 00:00:00`);
  console.log(`  অবস্থা অনুযায়ী: ${st.map((r) => `${r.s}=${r.c}`).join(', ') || '—'}`);
  const called = db.prepare('SELECT called, COUNT(*) c FROM calls WHERE site_id = ? AND call_date >= ? GROUP BY called ORDER BY c DESC LIMIT 8').all(site.id, `${today} 00:00:00`);
  console.log(`  কোন নাম্বারে (সবচেয়ে বেশি ৮টা): ${called.map((r) => `${r.called}=${r.c}`).join(', ') || '—'}`);

  console.log('\n--- পিছনের চেকের লাইন ---');
  const j = db
    .prepare(
      `SELECT kind, COUNT(*) total, SUM(done) done, SUM(done = 0 AND verified_min < 0) never, SUM(done = 0 AND tries > 0) failing,
              SUM(done = 0 AND due_at <= ?) due, SUM(gave_up) gave_up, COALESCE(SUM(new_rows), 0) found, MIN(CASE WHEN done = 0 AND verified_min < 0 THEN start_at END) oldest
       FROM fetch_jobs WHERE site_id = ? GROUP BY kind`
    )
    .all(now, site.id);
  if (!j.length) console.log('  (লাইন খালি — একটাও অংশ তৈরি হয়নি)');
  for (const r of j) console.log(`  ${r.kind}: মোট ${r.total}, শেষ ${r.done}, একবারও আনা হয়নি ${r.never}${r.oldest ? ` (সবচেয়ে পুরনো ${r.oldest})` : ''}, ব্যর্থ ${r.failing}, এখনই করার ${r.due}, বাদ ${r.gave_up}, নতুন কল পাওয়া ${r.found}`);

  console.log('\n--- শেষ ২৫টা অংশের ফল (সময় → কয়টা কল এলো / কয়টা নতুন / কত সেকেন্ড) ---');
  const recent = db.prepare('SELECT * FROM fetch_jobs WHERE site_id = ? AND updated_at IS NOT NULL ORDER BY updated_at DESC LIMIT 25').all(site.id);
  for (const r of recent) {
    console.log(`  ${r.updated_at.slice(11, 16)} | ${r.kind.padEnd(7)} ${r.start_at.slice(5, 16)}–${r.end_at.slice(11, 16)} | ${r.tries ? `ব্যর্থ ×${r.tries}: ${String(r.last_error).slice(0, 80)}` : `${r.rows ?? '?'}টি কল, নতুন ${r.new_rows}`} | ${r.seconds ?? '?'}s`);
  }

  console.log('\n--- শেষ ২০টা ইভেন্ট ---');
  const ev = db.prepare('SELECT * FROM events WHERE site_id = ? ORDER BY id DESC LIMIT 20').all(site.id);
  for (const e of ev) console.log(`  ${String(e.created_at).slice(5, 16)} [${e.level}] ${String(e.message).slice(0, 170)}`);

  if (!probe) return console.log('\nmConnex ছোট সময় চাইলে ঠিক ডাটা দেয় কিনা পরীক্ষা করতে: node scripts/diagnose.js --probe');

  // পরীক্ষা: একই সময়ের কল ছোট জানালায় (১৫ মিনিট) আর বড় জানালায় (৬০ মিনিট) চেয়ে মিলিয়ে দেখা
  console.log('\n--- mConnex পরীক্ষা (ধীর) ---');
  const bigStart = time.minutesAgo(180);
  const bigEnd = time.minutesAgo(120);
  const smallStart = time.minutesAgo(165);
  const smallEnd = time.minutesAgo(150);
  const timed = async (label, a, b) => {
    const t0 = Date.now();
    try {
      const rows = await mconnex.fetchCalls(site, a, b, { onPage: (p) => console.log(`    পেজ ${p.page}: ${p.rows}টি (mConnex বলছে মোট ${p.total || '?'})`) });
      console.log(`  ${label} [${a.slice(11)} – ${b.slice(11)}]: ${rows.length}টি কল, ${Math.round((Date.now() - t0) / 1000)}s`);
      return rows;
    } catch (e) {
      console.log(`  ${label}: ✗ ${e.message} (${Math.round((Date.now() - t0) / 1000)}s)`);
      return null;
    }
  };
  const small = await timed('ছোট জানালা (১৫ মিনিট)', smallStart, smallEnd);
  const big = await timed('বড় জানালা (৬০ মিনিট)', bigStart, bigEnd);
  if (small && big) {
    const inside = big.filter((r) => String(r.date) >= smallStart && String(r.date) <= smallEnd);
    const outside = big.filter((r) => String(r.date) < bigStart || String(r.date) > bigEnd).length;
    console.log(`\n  বড় জানালার কলগুলোর মধ্যে ওই ১৫ মিনিটের ভেতরে পড়ে: ${inside.length}টি; ছোট জানালায় সরাসরি এলো: ${small.length}টি`);
    console.log(`  বড় জানালায় চাওয়া সময়ের বাইরের কল এসেছে: ${outside}টি`);
    if (big[0]) console.log(`  তারিখ দেখতে এমন: "${big[0].date}" · সাজানো: ${String(big[0].date) > String(big[big.length - 1].date) ? 'নতুন আগে' : 'পুরনো আগে'}`);
    const have = new Set(db.prepare('SELECT linked_id FROM calls WHERE site_id = ?').all(site.id).map((r) => r.linked_id));
    console.log(`  বড় জানালার ${big.length}টি কলের মধ্যে আমাদের ডেটাবেসে আগে থেকে আছে: ${big.filter((r) => have.has(String(r.linkedId))).length}টি`);
    console.log(inside.length > small.length ? '  ⚠ ছোট জানালায় কম কল আসছে — mConnex ছোট সময়ের ফিল্টার ঠিকমতো মানছে না' : '  ✓ ছোট জানালা ঠিক ডাটা দিচ্ছে');
  }
})();
