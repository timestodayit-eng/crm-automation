// Google Sheet ব্যাকআপ — Sheet-এ বসানো Apps Script ওয়েব অ্যাপে নতুন/বদলানো সারি পাঠানো।
// প্রতিটা সারির একটা ID থাকে, তাই একই সারি দুবার গেলেও Sheet-এ দুবার ওঠে না (আগেরটা হালনাগাদ হয়)।
const dbm = require('./db');
const time = require('./time');

const BATCH = 500;
const MAX_BATCHES_PER_RUN = 10;
const running = new Set();

const SMS_STATUS = { queued: 'লাইনে আছে', sent: 'পাঠানো হয়েছে', dry_run: 'টেস্ট (পাঠানো হয়নি)', failed: 'ব্যর্থ', skipped: 'বাদ' };
const VOICE_STATUS = { queued: 'লাইনে আছে', called: 'কল গেছে', dry_run: 'টেস্ট (কল যায়নি)', failed: 'ব্যর্থ', skipped: 'বাদ' };
const CALL_RESULT = { initiated: 'পাঠানো হয়েছে', ringing: 'রিং হচ্ছে', in_progress: 'কথা চলছে', completed: 'ধরেছে', no_answer: 'ধরেনি', busy: 'ব্যস্ত', failed: 'যায়নি' };

async function post(site, payload) {
  const url = String(site.sheet_webhook_url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('Google Sheet-এর Web App URL সেটিংসে দেওয়া নেই');
  if (!site.sheet_secret) throw new Error('Google Sheet-এর গোপন কোড সেটিংসে দেওয়া নেই');
  let res;
  let text;
  try {
    // Google প্রথমে স্ক্রিপ্ট চালায়, তারপর ফলাফলের পাতায় পাঠায় (redirect) — fetch নিজেই সেটা অনুসরণ করে
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, secret: String(site.sheet_secret).trim() }),
      redirect: 'follow',
      signal: AbortSignal.timeout(120000),
    });
    text = await res.text();
  } catch (e) {
    throw new Error(`Google Sheet-এ পৌঁছানো যায়নি (${e.cause?.code || e.name || e.message})`);
  }
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* JSON নয় */
  }
  if (!body) {
    if (/<html/i.test(text)) throw new Error(`Google Sheet স্ক্রিপ্ট উত্তর দেয়নি (HTTP ${res.status}) — Deploy করার সময় "Who has access: Anyone" দিয়েছেন কিনা আর URL-টা /exec দিয়ে শেষ কিনা দেখুন`);
    throw new Error(`Google Sheet থেকে অপ্রত্যাশিত উত্তর (HTTP ${res.status})`);
  }
  if (!body.ok) {
    if (body.error === 'wrong secret') {
      const mine = String(site.sheet_secret).trim().length;
      let why = 'স্ক্রিপ্টের SECRET আর প্যানেলের কোড হুবহু এক হতে হবে। স্ক্রিপ্টে কোড বদলানোর পরে Deploy → Manage deployments → পেন্সিল → Version: New version → Deploy না করলে পুরনো কোডই চালু থাকে';
      if (body.placeholder) why = 'স্ক্রিপ্টে এখনো নমুনা লেখাটাই ("এখানে-নিজের-গোপন-কোড-লিখুন") চালু আছে — নিজের কোড লিখে Save করুন, তারপর Deploy → Manage deployments → পেন্সিল → Version: New version → Deploy';
      else if (body.expectedLength !== undefined) why = `চালু থাকা স্ক্রিপ্টের কোড ${body.expectedLength} অক্ষরের, প্যানেলের কোড ${mine} অক্ষরের${body.expectedLength === mine ? ' — দৈর্ঘ্য এক, কিন্তু কোনো অক্ষর আলাদা (বড়-ছোট হাতের অক্ষর, 0/O, 1/l দেখুন)' : ''}। স্ক্রিপ্টে কোড বদলে থাকলে নতুন করে Deploy (New version) করতে হবে`;
      throw new Error(`গোপন কোড মেলেনি — ${why}`);
    }
    throw new Error(`Google Sheet স্ক্রিপ্টের ত্রুটি: ${body.error || 'অজানা'}`);
  }
  return body;
}

async function ping(site) {
  const r = await post(site, { ping: true });
  return r.spreadsheet || 'Google Sheet';
}

// শেষ পাঠানো সংস্করণ (sheet_rev)
function revOf(c) {
  return Number(String(c || '').split('|')[0]) || 0;
}

const CALL_HEADERS = ['mConnex ID', 'সাইট', 'তারিখ ও সময়', 'কলার', 'কোন নাম্বারে', 'অবস্থা', 'মোট সময় (সেকেন্ড)', 'কথা (সেকেন্ড)', 'অফিসার', 'অফিসারের নাম্বার', 'অফিসারের WhatsApp'];

// কলের সারি: রিসিভড কলে যে অফিসার ধরেছেন (লাইন মিলিয়ে), মিসড কলে কলারকে যে অফিসার দেওয়া হয়েছে
function callRows(site, rows) {
  const d = dbm.get();
  const byLine = d.prepare('SELECT name, number, whatsapp FROM agents WHERE site_id = ? AND mconnex_number = ? ORDER BY active DESC, id LIMIT 1');
  const byCaller = d.prepare('SELECT a.name, a.number, a.whatsapp FROM callers c JOIN agents a ON a.id = c.agent_id WHERE c.site_id = ? AND c.number = ?');
  return rows.map((r) => {
    const missed = /missed/i.test(r.status);
    const answered = /answer/i.test(r.status);
    const line = String(r.called || '').replace(/^\+?88/, '');
    const ag = (answered && byLine.get(site.id, line)) || (missed && byCaller.get(site.id, r.caller)) || null;
    return [r.linked_id, site.name, r.call_date, r.caller, r.called, missed ? 'মিসড কল' : answered ? 'রিসিভ' : r.status, r.total_duration ?? '', r.answered_duration ?? '', ag ? ag.name : '', ag ? ag.number : '', ag ? ag.whatsapp || ag.number : ''];
  });
}

const CALL_COLS = 'rowid, call_date, caller, called, status, total_duration, answered_duration, linked_id';

async function syncCalls(site) {
  const d = dbm.get();
  let sent = 0;
  for (let b = 0; b < MAX_BATCHES_PER_RUN; b++) {
    const cur = d.prepare('SELECT sheet_calls_rowid FROM sites WHERE id = ?').get(site.id).sheet_calls_rowid || 0;
    const rows = d.prepare(`SELECT ${CALL_COLS} FROM calls WHERE site_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`).all(site.id, cur, BATCH);
    if (!rows.length) break;
    await post(site, { sheet: 'কল', key: 0, headers: CALL_HEADERS, rows: callRows(site, rows) });
    d.prepare('UPDATE sites SET sheet_calls_rowid = ? WHERE id = ?').run(rows[rows.length - 1].rowid, site.id);
    sent += rows.length;
    if (rows.length < BATCH) break;
  }
  return sent;
}

// SMS-এ অফিসার ঠিক হওয়ার পরে সেই কলের সারিটা "কল" শিটে আবার পাঠানো, যাতে অফিসারের ঘর ভরে যায়
async function refreshCalls(site, smsRows) {
  const d = dbm.get();
  const find = d.prepare(`SELECT ${CALL_COLS} FROM calls WHERE site_id = ? AND caller = ? AND call_date = ?`);
  const seen = new Set();
  const rows = [];
  for (const s of smsRows) {
    if (!s.missed_at || !s.agent_id) continue;
    for (const c of find.all(site.id, s.caller, s.missed_at)) {
      if (seen.has(c.linked_id)) continue;
      seen.add(c.linked_id);
      rows.push(c);
    }
  }
  if (rows.length) await post(site, { sheet: 'কল', key: 0, headers: CALL_HEADERS, rows: callRows(site, rows) });
  return rows.length;
}

async function syncLog(site, { table, cursorCol, sheet, headers, toRow, after }) {
  const d = dbm.get();
  let sent = 0;
  for (let b = 0; b < MAX_BATCHES_PER_RUN; b++) {
    const cur = revOf(d.prepare(`SELECT ${cursorCol} c FROM sites WHERE id = ?`).get(site.id).c);
    const rows = d
      .prepare(`SELECT * FROM ${table} WHERE site_id = ? AND sheet_rev > ? ORDER BY sheet_rev LIMIT ?`)
      .all(site.id, cur, BATCH);
    if (!rows.length) break;
    await post(site, { sheet, key: 0, headers, rows: rows.map(toRow) });
    if (after) await after(rows);
    const last = rows[rows.length - 1];
    d.prepare(`UPDATE sites SET ${cursorCol} = ? WHERE id = ?`).run(String(last.sheet_rev), site.id);
    sent += rows.length;
    if (rows.length < BATCH) break;
  }
  return sent;
}

async function syncSite(siteId, { force = false } = {}) {
  if (running.has(siteId)) return { busy: true };
  const d = dbm.get();
  const site = d.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site || (!site.sheet_enabled && !force)) return { skipped: true };
  running.add(siteId);
  try {
    const calls = await syncCalls(site);
    const smsRows = await syncLog(site, {
      table: 'sms_log',
      cursorCol: 'sheet_sms_cursor',
      sheet: 'SMS',
      headers: ['ID', 'সাইট', 'কলার', 'অবস্থা', 'এজেন্ট', 'এজেন্টের নাম্বার', 'কলের সময়', 'পাঠানো/সিদ্ধান্ত', 'মেসেজ', 'কারণ', 'ধরন'],
      toRow: (r) => [r.id, site.name, r.caller, SMS_STATUS[r.status] || r.status, r.agent_name || '', r.agent_number || '', r.missed_at || '', r.sent_at || '', r.message || '', r.reason || '', r.kind === 'received' ? 'রিসিভড কল' : 'মিসড কল'],
      after: (rows) => refreshCalls(site, rows),
    });
    const voiceRows = await syncLog(site, {
      table: 'voice_log',
      cursorCol: 'sheet_voice_cursor',
      sheet: 'ভয়েস কল',
      headers: ['ID', 'সাইট', 'কলার', 'অবস্থা', 'ফলাফল', 'শুনেছে (সেকেন্ড)', 'কলের সময়', 'কল/সিদ্ধান্ত', 'কারণ', 'ধরন', 'খরচ (টাকা)'],
      toRow: (r) => [r.id, site.name, r.caller, VOICE_STATUS[r.status] || r.status, CALL_RESULT[r.call_status] || r.call_status || '', r.duration || '', r.missed_at || '', r.sent_at || '', r.reason || '', r.kind === 'received' ? 'রিসিভড কলের ফলোআপ' : 'মিসড কল', r.cost || ''],
    });
    const msg = `ঠিক আছে — ${calls}টি কল, ${smsRows}টি SMS, ${voiceRows}টি ভয়েস কলের সারি পাঠানো হয়েছে`;
    d.prepare('UPDATE sites SET sheet_last_sync = ?, sheet_last_status = ? WHERE id = ?').run(time.now(), msg, siteId);
    return { calls, sms: smsRows, voice: voiceRows };
  } catch (e) {
    d.prepare('UPDATE sites SET sheet_last_sync = ?, sheet_last_status = ? WHERE id = ?').run(time.now(), `ত্রুটি: ${e.message}`, siteId);
    dbm.logEvent(siteId, 'error', `Google Sheet ব্যাকআপ: ${e.message}`);
    return { error: e.message };
  } finally {
    running.delete(siteId);
  }
}

// শুরু থেকে আবার সব পাঠানো (Sheet মুছে ফেললে বা নতুন Sheet দিলে)
function resetCursors(siteId) {
  dbm.get().prepare('UPDATE sites SET sheet_calls_rowid = 0, sheet_sms_cursor = NULL, sheet_voice_cursor = NULL WHERE id = ?').run(siteId);
}

function pending(siteId) {
  const d = dbm.get();
  const s = d.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  return (
    d.prepare('SELECT COUNT(*) c FROM calls WHERE site_id = ? AND rowid > ?').get(siteId, s.sheet_calls_rowid || 0).c +
    d.prepare('SELECT COUNT(*) c FROM sms_log WHERE site_id = ? AND sheet_rev > ?').get(siteId, revOf(s.sheet_sms_cursor)).c +
    d.prepare('SELECT COUNT(*) c FROM voice_log WHERE site_id = ? AND sheet_rev > ?').get(siteId, revOf(s.sheet_voice_cursor)).c
  );
}

let timer = null;
function start() {
  const tick = async () => {
    const sites = dbm.get().prepare('SELECT id FROM sites WHERE sheet_enabled = 1').all();
    for (const s of sites) await syncSite(s.id).catch(() => {});
  };
  // প্রায় প্রতি মিনিটে (এলোমেলো ৪৫–৯০ সেকেন্ড) — নতুন কিছু না থাকলে Google-এ কিছু পাঠায় না
  const loop = () => {
    timer = setTimeout(async () => {
      await tick();
      loop();
    }, (45 + Math.random() * 45) * 1000);
  };
  setTimeout(tick, 90 * 1000);
  loop();
}

module.exports = { syncSite, ping, resetCursors, pending, start };
