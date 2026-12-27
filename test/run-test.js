// নকল mConnex আর নকল BulkSMSBD সার্ভার দিয়ে পুরো সিস্টেমের টেস্ট
// চালান: npm test
const http = require('http');
const assert = require('assert');

let pass = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  pass++;
  console.log('  ✓', msg);
};

// ---------- নকল mConnex ----------
const mock = { rows: [], validToken: null, logins: 0, reportCalls: 0 };
const smsSent = [];

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function main() {
  const mconnexSrv = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/api/v1/user/login' && req.method === 'POST') {
        const b = JSON.parse(body);
        if (b.loginName === 'Test_User' && b.password === 'secret') {
          mock.logins++;
          mock.validToken = `tok${mock.logins}`;
          return res.end(JSON.stringify({ success: true, message: 'Login successfull!', token: mock.validToken, user: { companyname: 'Test Co', hotline: '01969918811' } }));
        }
        res.statusCode = 401;
        return res.end(JSON.stringify({ success: false, message: 'Invalid credentials' }));
      }
      if (url.pathname === '/api/v1/company/user-report' && mock.delay && !req.delayed) {
        req.delayed = true;
        return setTimeout(() => req.emit('end'), mock.delay); // ধীর mConnex-এর নকল
      }
      if (url.pathname === '/api/v1/company/user-report' && mock.down) {
        res.statusCode = 504;
        res.setHeader('Content-Type', 'text/html');
        return res.end('<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN"><html><head><title>504 Gateway Timeout</title></head><body><h1>Gateway Timeout</h1></body></html>');
      }
      if (url.pathname === '/api/v1/company/user-report') {
        mock.reportCalls++;
        if (req.headers.authorization !== `Bearer ${mock.validToken}`) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ message: 'Unauthenticated.' }));
        }
        const start = url.searchParams.get('startDate');
        const end = url.searchParams.get('endDate');
        const page = Number(url.searchParams.get('page'));
        // mock.maxLimit: আসল mConnex-এর মতো চাওয়ার চেয়ে কম কল দেওয়া; mock.ignorePage: পেজ নম্বর না মানা
        const limit = Math.min(Number(url.searchParams.get('limit')), mock.maxLimit || Infinity);
        const pg = mock.ignorePage ? 1 : page;
        const rows = mock.rows.filter((r) => r.date >= start && r.date <= end).sort((a, b) => b.date.localeCompare(a.date));
        return res.end(JSON.stringify({ success: true, cdr: rows.slice((pg - 1) * limit, pg * limit), total: rows.length }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  const smsSrv = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    smsSent.push(Object.fromEntries(url.searchParams));
    res.end(JSON.stringify({ response_code: 202, success_message: 'SMS Submitted Successfully' }));
  });

  // নকল Softcents: POST /send-sms (JSON), GET /check-balance
  const softSent = [];
  const softMock = { fail: null };
  const softSrv = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const goodCreds = (id, sec) => id === 'CID' && sec === 'CSECRET';
      if (url.pathname === '/api/v1/send-sms' && req.method === 'POST' && softMock.redirect) {
        res.statusCode = 301;
        res.setHeader('Location', '/api/v1/send-sms/');
        return res.end();
      }
      if (url.pathname === '/api/v1/send-sms/' && req.method === 'POST') {
        const b = JSON.parse(body || '{}');
        softSent.push({ ...b, viaRedirect: true });
        return res.end(JSON.stringify({ status: 200, code: 1000, message: 'ok', data: { successful: 1, failed: 0, details: [{ mobile: b.numbers, status: 'SENT', message_id: 'MSG_R' }] } }));
      }
      if (url.pathname === '/api/v1/send-sms' && req.method === 'POST' && softMock.dropBody) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ status: 401, code: 1001, error: 'AUTH_FAILED', message: 'Credentials required. Please provide Client Secret (or api_key) and optional Client ID.' }));
      }
      if (url.pathname === '/api/v1/send-sms' && req.method === 'POST' && softMock.postBroken) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/html');
        return res.end('<html><body><h1>404 Not Found</h1><hr>nginx</body></html>');
      }
      if (url.pathname === '/api/v1/send-sms' && (req.method === 'POST' || softMock.postBroken)) {
        const b = req.method === 'POST' ? JSON.parse(body) : Object.fromEntries(url.searchParams);
        if (req.method === 'GET') b.viaGet = true;
        softSent.push({ ...b, contentType: req.headers['content-type'], accept: req.headers.accept });
        if (!goodCreds(b.clientId, b.clientSecret)) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ status: 401, code: 1001, error: 'AUTH_FAILED', message: 'Invalid client credentials' }));
        }
        if (softMock.fail) {
          res.statusCode = softMock.failStatus || 402;
          return res.end(JSON.stringify({ status: res.statusCode, code: softMock.failCode || 1005, message: softMock.fail }));
        }
        if (softMock.oldFormat) return res.end(JSON.stringify({ status: 200, success: true, response_code: 1000, message: 'SMS sent successfully' }));
        if (softMock.numberFailed)
          return res.end(JSON.stringify({ status: 200, code: 1000, message: 'Processed', data: { batch_id: 'B1', total_numbers: 1, successful: 0, failed: 1, details: [{ mobile: b.numbers, status: 'FAILED' }] } }));
        // ডকুমেন্টের নতুন ফরম্যাট
        return res.end(JSON.stringify({ status: 200, code: 1000, message: 'Message sent successfully.', data: { batch_id: 'BATCH_1', total_numbers: 1, successful: 1, failed: 0, charge: 0.4, details: [{ mobile: b.numbers, status: 'SENT', message_id: `MSG_${softSent.length}` }] } }));
      }
      if (url.pathname === '/api/v1/check-balance') {
        if (!goodCreds(url.searchParams.get('clientId'), url.searchParams.get('clientSecret'))) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ status: 401, code: 1001, error: 'AUTH_FAILED', message: 'Invalid client credentials' }));
        }
        return res.end(JSON.stringify({ status: 200, code: 1000, message: 'Balance retrieved successfully.', data: { balance: 1250.5, currency: 'BDT', account_status: 'ACTIVE' } }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  process.env.SOFTCENTS_API_URL = `http://127.0.0.1:${softSrv.address().port}/api/v1`;

  // নকল Softcents ভয়েস (vsms): Bearer token, POST /api/calls, GET /api/calls, /account/balance, /callers, /audio
  const voiceSent = [];
  const voiceMock = { fail: null, history: new Map(), audios: [{ id: 12, name: 'Missed call sorry', duration: 18, type: 'upload', approval: 'approved', conversion_status: 'completed' }] };
  const voiceSrv = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const send = (code, obj) => {
        res.statusCode = code;
        res.end(JSON.stringify(obj));
      };
      const tokenOk = req.headers.authorization === 'Bearer VTOKEN' || url.searchParams.get('api_key') === 'VTOKEN';
      if (!tokenOk) return send(401, { status: 'error', code: 2002, message: 'Invalid or Expired API Token' });
      if (url.pathname === '/api/calls' && req.method === 'POST') {
        const b = JSON.parse(body);
        voiceSent.push({ ...b, accept: req.headers.accept });
        if (voiceMock.fail) return send(voiceMock.fail.http, { status: 'error', code: voiceMock.fail.code, message: voiceMock.fail.message });
        const id = 1000 + voiceSent.length;
        voiceMock.history.set(String(id), { status: 'initiated' });
        return send(201, { status: 'success', code: 1000, message: 'Voice Call Submitted Successfully', data: { id, uuid: `u-${id}`, caller_id: b.caller_id, audio_id: b.audio_id, phone_number: '+88' + b.phone_number, status: 'initiated' } });
      }
      if (url.pathname === '/api/calls' && req.method === 'GET') {
        // আসল API-র মতো: নতুন থেকে পুরনো, পাতায় পাতায়, meta.last_page সহ
        const all = [...voiceMock.history].map(([id, v]) => ({ id: Number(id), status: v.status, duration: v.duration || 0, bill_duration: v.duration ? 30 : 0, cost: v.cost || '0.00' })).reverse();
        const per = Number(url.searchParams.get('per_page')) || 15;
        const page = Number(url.searchParams.get('page')) || 1;
        voiceMock.pagesRead = (voiceMock.pagesRead || 0) + 1;
        return send(200, { status: 'success', code: 1003, data: all.slice((page - 1) * per, page * per), meta: { current_page: page, last_page: Math.max(1, Math.ceil(all.length / per)), total: all.length } });
      }
      if (url.pathname === '/api/account/balance') return send(200, { status: 'success', code: 1002, data: { balance: 1500.5, pulse_rate: 0.45, pulse_duration: 30 } });
      if (url.pathname === '/api/callers') return send(200, { status: 'success', data: [{ id: 1, caller_number: '09617510210', enabled: true }] });
      if (url.pathname === '/api/audio' && req.method === 'POST') {
        const ok = /multipart\/form-data/.test(req.headers['content-type'] || '') && /name="type"\r\n\r\nupload/.test(body) && /filename="[^"]+\.mp3"/.test(body) && body.includes('FAKE-MP3');
        if (/filename="[^"]+\.ogg"/.test(body)) return send(422, { status: 'error', code: 2009, message: 'Unsupported Audio Format or Size Limit', errors: { file: ['The file must be a file of type: mp3, wav.'] } });
        if (!ok) return send(422, { status: 'error', code: 2004, message: 'Validation failed', errors: { file: ['The file field is required.'] } });
        const nm = /name="name"\r\n\r\n([^\r]*)/.exec(body)[1];
        voiceMock.audios.push({ id: 13, name: nm, duration: 0, type: 'upload', approval: 'pending', conversion_status: 'processing' });
        return send(201, { status: 'success', data: { id: 13, name: nm, approval: 'pending' } });
      }
      if (url.pathname === '/api/audio') return send(200, { status: 'success', data: voiceMock.audios });
      send(404, { status: 'error', message: 'not found' });
    });
  });
  process.env.VOICE_API_URL = `http://127.0.0.1:${voiceSrv.address().port}/api`;

  // নকল Google Apps Script ওয়েব অ্যাপ: POST চালায়, তারপর Google-এর মতো 302 দিয়ে ফলাফলের পাতায় পাঠায়
  const gsheet = { tabs: {}, results: new Map(), posts: 0, html: false };
  const gsSrv = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (url.pathname === '/macros/s/TEST/exec' && req.method === 'POST') {
        if (gsheet.html) {
          res.setHeader('Content-Type', 'text/html');
          return res.end('<html><body>Sign in - Google Accounts</body></html>');
        }
        gsheet.posts++;
        const r = JSON.parse(body);
        let out;
        if (r.secret !== 'GSECRET') out = { ok: false, error: 'wrong secret' };
        else if (r.ping) out = { ok: true, spreadsheet: 'Coastal backup' };
        else {
          const tab = (gsheet.tabs[r.sheet] = gsheet.tabs[r.sheet] || { headers: r.headers, rows: new Map() });
          let appended = 0;
          let updated = 0;
          for (const row of r.rows) {
            const k = String(row[r.key]);
            if (tab.rows.has(k)) updated++;
            else appended++;
            tab.rows.set(k, row);
          }
          out = { ok: true, appended, updated };
        }
        const id = String(gsheet.results.size + 1);
        gsheet.results.set(id, out);
        res.statusCode = 302;
        res.setHeader('Location', `/macros/echo?id=${id}`);
        return res.end();
      }
      if (url.pathname === '/macros/echo' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(gsheet.results.get(url.searchParams.get('id'))));
      }
      res.statusCode = 404;
      res.end('nope');
    });
  });
  const gsUrl = `http://127.0.0.1:${gsSrv.address().port}/macros/s/TEST/exec`;

  process.env.MCONNEX_BASE_URL = `http://127.0.0.1:${mconnexSrv.address().port}/api/v1`;
  process.env.SMS_API_URL = `http://127.0.0.1:${smsSrv.address().port}/api/smsapi`;
  process.env.ADMIN_USER = 'admin';
  process.env.ADMIN_PASSWORD = 'testpass';
  process.env.SESSION_SECRET = 'x'.repeat(40);

  const dbm = require('../src/db');
  const time = require('../src/time');
  const engine = require('../src/engine');
  const db = dbm.init(':memory:');

  let seq = 1000;
  const call = (caller, status = 'MISSED CALL', minsAgo = 1, called = '01969918811') => ({
    linkedId: `17953${seq++}.1`,
    date: time.minutesAgo(minsAgo),
    caller,
    called,
    answeredDuration: status === 'ANSWERED' ? 30 : 0,
    totalDuration: '12',
    status,
  });

  const siteId = db
    .prepare(
      `INSERT INTO sites (name, enabled, dry_run, mconnex_login, mconnex_password, hotlines, sms_delay_minutes, quiet_start, quiet_end,
        cooldown_days, sms_provider, sms_api_key, sms_sender_id, page_limit, created_at)
       VALUES ('Test Site', 1, 0, 'Test_User', 'secret', '01969918811', 0, '00:00', '00:00', 7, 'bulksmsbd', 'KEY', 'SENDER', 10, ?)`
    )
    .run(time.now()).lastInsertRowid;
  // টেস্টে ওভারল্যাপ নির্দিষ্ট ৫ মিনিট (নকল কলগুলো ১–৩ মিনিট আগের তারিখে তৈরি হয়)
  db.prepare('UPDATE sites SET overlap_min_minutes = 5, overlap_max_minutes = 5, voice_after_sms_minutes = 0 WHERE id = ?').run(siteId);
  const addAgent = (name, number, order) =>
    db.prepare('INSERT INTO agents (site_id, name, number, sort_order, created_at) VALUES (?, ?, ?, ?, ?)').run(siteId, name, number, order, time.now()).lastInsertRowid;
  const A = addAgent('Agent A', '01711000001', 1);
  const B = addAgent('Agent B', '01711000002', 2);
  const C = addAgent('Agent C', '01711000003', 3);
  const minutesDiff = (x, y) => (time.parse(y) - time.parse(x)) / 60000;
  const agentOf = (n) => db.prepare('SELECT agent_id FROM callers WHERE site_id = ? AND number = ?').get(siteId, n)?.agent_id;
  const lastSms = (n) => smsSent.filter((s) => s.number === '88' + n).pop();

  console.log('\n১. প্রথম সিঙ্ক — পুরনো কলে SMS যাবে না');
  for (let i = 0; i < 25; i++) mock.rows.push(call(`0170000${String(i).padStart(4, '0')}`, 'MISSED CALL', 2 + i * 0.4)); // প্রথম চেক শেষ ২০ মিনিট দেখে
  await engine.runSite(siteId, { force: true });
  ok(db.prepare('SELECT COUNT(*) c FROM calls').get().c === 25, '২৫টি পুরনো কল রেকর্ড হয়েছে (৩ পেজ জুড়ে)');
  ok(smsSent.length === 0, 'পুরনো কলারদের কোনো SMS যায়নি');
  ok(mock.logins === 1, 'নিজে থেকে mConnex-এ লগইন করেছে');
  ok(!!db.prepare('SELECT baseline_at FROM sites WHERE id = ?').get(siteId).baseline_at, 'প্রথম সিঙ্কের সময় রেকর্ড হয়েছে');
  // টেস্টের সুবিধার জন্য প্রথম সিঙ্ক এক ঘণ্টা আগে হয়েছে ধরে নেওয়া (নইলে "৩ মিনিট আগের" নকল কলগুলো তার আগের হয়ে যায়)
  db.prepare('UPDATE sites SET baseline_at = ? WHERE id = ?').run(time.minutesAgo(60), siteId);

  console.log('\n২. নতুন মিসড কল — রাউন্ড রবিন ও একজনকে একটাই SMS');
  mock.rows.push(
    call('01810000001', 'MISSED CALL', 3),
    call('01810000001', 'MISSED CALL', 2), // একই কলার দুবার
    call('01810000002'),
    call('01810000003'),
    call('01810000004'),
    call('09639104947'), // মোবাইল নয়
    call('01810000005', 'ANSWERED'), // রিসিভ হওয়া কল
    call('01810000006', 'MISSED CALL', 1, '01958338309') // অন্য হটলাইন
  );
  await engine.runSite(siteId, { force: true });
  ok(smsSent.length === 4, `৪ জন নতুন কলার, ৪টি SMS (পাওয়া গেছে ${smsSent.length})`);
  ok(smsSent.filter((s) => s.number === '8801810000001').length === 1, 'দুবার মিসড কল দেওয়া কলার একটাই SMS পেয়েছেন');
  ok(agentOf('01810000001') === A && agentOf('01810000002') === B && agentOf('01810000003') === C && agentOf('01810000004') === A, 'এজেন্ট রাউন্ড রবিনে বণ্টন: A, B, C, আবার A');
  ok(lastSms('01810000002').message.includes('Agent B') && lastSms('01810000002').message.includes('01711000002'), 'SMS-এ সঠিক এজেন্টের নাম আর নাম্বার বসেছে');
  ok(lastSms('01810000001').senderid === 'SENDER' && lastSms('01810000001').api_key === 'KEY', 'API Key আর Sender ID ঠিকমতো গেছে');
  ok(!smsSent.some((s) => s.number.includes('9639104947')), 'ল্যান্ডলাইন/IP নাম্বারে SMS যায়নি');
  ok(!smsSent.some((s) => s.number.includes('01810000005')), 'রিসিভ হওয়া কলে SMS যায়নি');
  ok(!smsSent.some((s) => s.number.includes('01810000006')), 'অন্য হটলাইনের মিসড কলে SMS যায়নি');

  const jobsOf = (where = '1=1', ...p) => db.prepare(`SELECT * FROM fetch_jobs WHERE site_id = ? AND ${where} ORDER BY start_at`).all(siteId, ...p);
  const makeDue = (where = 'done = 0') => db.prepare(`UPDATE fetch_jobs SET due_at = ? WHERE site_id = ? AND ${where}`).run(time.minutesAgo(0.1), siteId);

  console.log('\n২ক. পিছনের অনেক সময় আবার আনলেও পুরনো মিসড কলে SMS নয়');
  db.prepare('UPDATE sites SET page_limit = 100 WHERE id = ?').run(siteId);
  for (let i = 0; i < 40; i++) mock.rows.push(call(`0175000${String(i).padStart(4, '0')}`, 'MISSED CALL', 180 + i * 10)); // ৩–৯ ঘণ্টা আগের, আগে কখনো দেখা হয়নি
  mock.rows.push(call('01750009999', 'MISSED CALL', 70)); // প্রথম সিঙ্কের আগের (৭০ মিনিট আগে)
  const siteRow = () => db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  const parts = engine.queueRange(siteRow(), time.minutesAgo(600), time.minutesAgo(15), 'gap');
  ok(parts === 39, `৯ ঘণ্টা ৪৫ মিনিট সময় ১৫ মিনিটের ${parts}টি ছোট অংশে ভাগ হয়েছে`);
  let before2 = smsSent.length;
  await engine.runSite(siteId, { force: true });
  ok(smsSent.length === before2, `৪১টি পুরনো মিসড কল নতুন ধরা পড়লেও কোনো SMS যায়নি (গেছে ${smsSent.length - before2})`);
  ok(db.prepare("SELECT COUNT(*) c FROM sms_log WHERE caller LIKE '01750%'").get().c === 0, 'পুরনো কলগুলো SMS লাইনেও ওঠেনি');
  ok(db.prepare("SELECT COUNT(*) c FROM calls WHERE caller LIKE '01750%'").get().c === 41, 'তবে কলগুলো মিসড কল তালিকায় রেকর্ড হয়েছে');
  ok(jobsOf("kind = 'gap' AND verified_min < 0").length === 0, 'সব অংশ অন্তত একবার আনা হয়েছে');
  ok(db.prepare("SELECT COUNT(*) c FROM events WHERE message LIKE '%দেরিতে পাওয়া মিসড কল%শুধু রেকর্ড%'").get().c > 0, 'ইভেন্টে "দেরিতে পাওয়া মিসড কল শুধু রেকর্ড হলো" দেখাচ্ছে');
  db.prepare('UPDATE sites SET page_limit = 10 WHERE id = ?').run(siteId);

  console.log('\n২খ. mConnex বন্ধ থাকলে ফাঁকটা ছোট অংশে লাইনে থাকে, ফিরে এলে আসে');
  await engine.runSite(siteId, { force: true }); // সফল চেক — last_ok_end এখন
  // ধরি প্রথম সিঙ্ক অনেক আগে, আর শেষ সফল চেক ১০০ মিনিট আগে
  db.prepare('UPDATE sites SET last_ok_end = ?, baseline_at = ? WHERE id = ?').run(time.minutesAgo(100), time.minutesAgo(600), siteId);
  db.prepare("DELETE FROM fetch_jobs WHERE site_id = ? AND kind = 'gap'").run(siteId);
  mock.down = true;
  await engine.runSite(siteId, { force: true });
  const downSt = db.prepare('SELECT last_poll_status FROM sites WHERE id = ?').get(siteId).last_poll_status;
  ok(/সাময়িকভাবে উত্তর দিচ্ছে না \(HTTP 504\)/.test(downSt) && !/DOCTYPE/.test(downSt), 'mConnex 504 দিলে HTML ছাড়া পরিষ্কার বাংলা ত্রুটি দেখায়');
  const gapJobs = jobsOf("kind = 'gap'");
  ok(gapJobs.length >= 6 && gapJobs.length <= 7 && gapJobs.every((j) => minutesDiff(j.start_at, j.end_at) <= 15.01), `নিয়মিত চেক শুধু শেষ ২০ মিনিট চেয়েছে; বাকি ৮৫ মিনিটের ফাঁক ${gapJobs.length}টি ১৫ মিনিটের অংশে লাইনে`);
  ok(gapJobs.every((j) => j.tries === 1 && j.last_error && j.due_at > time.now()), 'mConnex বন্ধ থাকায় অংশগুলো ব্যর্থ — মুছে যায়নি, পরে আবার চেষ্টার জন্য লাইনে আছে');
  await engine.startPoll(siteId).promise; // আবার ব্যর্থ
  ok(jobsOf("kind = 'gap'").length <= gapJobs.length + 1, 'আবার ব্যর্থ হলেও একই ফাঁক দ্বিতীয়বার লাইনে ওঠেনি');
  mock.rows.push(call('01760000001', 'MISSED CALL', 90)); // বন্ধ থাকার সময়ের কল
  mock.down = false;
  makeDue("kind = 'gap'"); // সময় পার হলো — আবার চেষ্টার পালা
  await engine.runSite(siteId, { force: true });
  ok(!!lastSms('01760000001'), 'mConnex ফিরে এলে বন্ধ থাকার সময়ের (৯০ মিনিট আগের) মিসড কলেও SMS গেছে');
  ok(db.prepare('SELECT last_ok_end FROM sites WHERE id = ?').get(siteId).last_ok_end > time.minutesAgo(1), 'শেষ সফল চেকের সময় আপডেট হয়েছে');
  ok(jobsOf("kind = 'gap' AND (tries > 0 OR verified_min < 0)").length === 0, 'ফাঁকের সব অংশ এবার আনা হয়েছে');

  console.log('\n২খ-২. mConnex চাওয়ার চেয়ে কম কল দিলে / দেরিতে কল উঠলে');
  {
    const mconnex = require('../src/mconnex');
    const bulk = [];
    for (let i = 0; i < 250; i++) bulk.push({ ...call(`0175${String(i).padStart(7, '0')}`, i % 5 ? 'MISSED CALL' : 'ANSWERED', 200 + i * 0.1), date: time.minutesAgo(600 + i) });
    const saved = mock.rows;
    mock.rows = bulk;
    const s0 = siteRow();
    mock.maxLimit = 100;
    const got = await mconnex.fetchCalls({ ...s0, page_limit: 500 }, time.minutesAgo(900), time.now());
    ok(got.length === 250, `৫০০ চাইলে mConnex ১০০ দিলেও "মোট" দেখে পরের পেজগুলো এনে সব ২৫০টা পেয়েছে (${got.length})`);
    mock.ignorePage = true;
    const before = mock.reportCalls;
    const got2 = await mconnex.fetchCalls({ ...s0, page_limit: 500 }, time.minutesAgo(900), time.now());
    ok(got2.length === 100 && mock.reportCalls - before === 2, 'mConnex পেজ নম্বর না মানলে একই কল বারবার না এনে থেমে যায়');
    mock.ignorePage = false;
    mock.maxLimit = 0;
    mock.rows = saved;
    // নিয়মিত চেকের পরে সেই সময়টা পরে আবার দেখার জন্য লাইনে ওঠে
    db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
    await engine.startPoll(siteId).promise;
    const rc = jobsOf("kind = 'recheck'");
    const rcIn = rc.length ? minutesDiff(time.now(), rc[0].due_at) : -1;
    ok(rc.length === 1 && rcIn >= 59 && rcIn <= 65, `নিয়মিত চেকের সময়টা প্রায় ১ ঘণ্টা পরে আবার দেখার জন্য লাইনে উঠেছে (${rcIn.toFixed(0)} মিনিট পরে)`);
    // অনেক দেরিতে ওঠা কল: ৩ ঘণ্টা আগের কল mConnex-এ এখন উঠল
    const late = call('01750099999', 'MISSED CALL', 180);
    mock.rows.push(late);
    await engine.startPoll(siteId).promise;
    ok(!db.prepare('SELECT 1 FROM calls WHERE linked_id = ?').get(late.linkedId), 'নিয়মিত চেকে ৩ ঘণ্টা আগের দেরিতে ওঠা কল আসে না (প্রত্যাশিত)');
    // ধরি সেই সময়ের অংশটা ১ ঘণ্টা পরে একবার দেখা হয়েছিল, এখন ৬ ঘণ্টার দ্বিতীয় দেখা — (সময় এগিয়ে নিয়ে)
    engine.queueRange(siteRow(), time.minutesAgo(190), time.minutesAgo(175), 'gap');
    db.prepare("UPDATE fetch_jobs SET verified_min = 60, passes = 1 WHERE site_id = ? AND kind = 'gap'").run(siteId);
    await engine.drainJobs(siteId);
    ok(!!db.prepare('SELECT 1 FROM calls WHERE linked_id = ?').get(late.linkedId), 'পরে আবার দেখার সময় দেরিতে ওঠা কলটা ধরা পড়েছে');
    const g = jobsOf("kind = 'gap'")[0];
    const gIn = minutesDiff(time.now(), g.due_at);
    ok(!g.done && gIn >= 180 && gIn <= 190, `তার পরে ৬ ঘণ্টার দেখা বাকি — সেই সময় শেষের ৬ ঘণ্টা পরে (${gIn.toFixed(0)} মিনিট পরে)`);
    engine.queueRange(siteRow(), time.minutesAgo(435), time.minutesAgo(420), 'gap'); // ৭ ঘণ্টা আগের অংশ — সব দেখার সময় পার
    await engine.drainJobs(siteId);
    ok(jobsOf("kind = 'gap' AND done = 1").length === 1, '৬ ঘণ্টার বেশি পরে দেখা অংশ আর লাইনে থাকে না — সব দেখা শেষ');
    ok(!lastSms('01750099999'), '২ ঘণ্টার বেশি পুরনো দেরিতে পাওয়া মিসড কলে SMS যায়নি (সীমা অনুযায়ী শুধু রেকর্ড)');
    // অনেক পুরনো অংশ বারবার ব্যর্থ হলে শেষে বাদ
    db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
    engine.queueRange(siteRow(), time.minutesAgo(80 * 60), time.minutesAgo(80 * 60 - 15), 'gap');
    db.prepare('UPDATE fetch_jobs SET tries = 4 WHERE site_id = ?').run(siteId);
    mock.down = true;
    await engine.drainJobs(siteId);
    mock.down = false;
    ok(jobsOf('gave_up = 1').length === 1, '৩ দিনের বেশি পুরনো অংশ ৫ বার ব্যর্থ হলে বাদ দেওয়া হয় (ইভেন্টে লেখা থাকে)');
    engine.queueRange(siteRow(), time.minutesAgo(120), time.minutesAgo(105), 'gap');
    db.prepare("UPDATE fetch_jobs SET tries = 9 WHERE site_id = ? AND gave_up = 0").run(siteId);
    mock.down = true;
    await engine.drainJobs(siteId);
    mock.down = false;
    ok(jobsOf('gave_up = 0 AND done = 0 AND tries = 10').length === 1, 'সাম্প্রতিক অংশ যতবারই ব্যর্থ হোক, বাদ যায় না — আবার চেষ্টা চলতে থাকে');
    db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
  }

  console.log('\n২গ. এলোমেলো বিরতি, ওভারল্যাপ আর দেরিতে ওঠা কল');
  const engineMod = engine;
  const gaps = [];
  for (let i = 0; i < 25; i++) {
    await engineMod.startPoll(siteId).promise;
    const st = db.prepare('SELECT next_poll_at, last_ok_end FROM sites WHERE id = ?').get(siteId);
    gaps.push((time.parse(st.next_poll_at) - Date.now()) / 60000);
  }
  ok(gaps.every((g) => g >= 4.9 && g <= 10.05), `পরের চেক সবসময় ৫–১০ মিনিটের মধ্যে (${Math.min(...gaps).toFixed(1)}–${Math.max(...gaps).toFixed(1)})`);
  ok(new Set(gaps.map((g) => g.toFixed(2))).size > 15, 'প্রতিবার বিরতি আলাদা — কোনো নির্দিষ্ট ছন্দ নেই');
  // সাধারণ চেকের জানালা = শেষ সফল চেকের শেষ − ওভারল্যাপ
  db.prepare('UPDATE sites SET overlap_min_minutes = 2, overlap_max_minutes = 4, last_ok_end = ? WHERE id = ?').run(time.minutesAgo(6), siteId);
  db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
  await engineMod.startPoll(siteId).promise;
  const mWin = /শেষ (\d+) মিনিটের/.exec(db.prepare('SELECT last_poll_status FROM sites WHERE id = ?').get(siteId).last_poll_status);
  ok(mWin && Number(mWin[1]) >= 8 && Number(mWin[1]) <= 10, `৬ মিনিট পরের চেক ৮–১০ মিনিট পিছনের কল টেনেছে (${mWin && mWin[1]} মিনিট)`);
  // শেষ সফল চেক ৪০ মিনিট আগে হলে: এখন শুধু ১৫ মিনিট, বাকিটা পিছনের চেকে
  db.prepare('UPDATE sites SET last_ok_end = ? WHERE id = ?').run(time.minutesAgo(40), siteId);
  await engineMod.startPoll(siteId).promise;
  const m2 = /শেষ (\d+) মিনিটের/.exec(db.prepare('SELECT last_poll_status FROM sites WHERE id = ?').get(siteId).last_poll_status);
  ok(m2 && Number(m2[1]) === 20 && jobsOf("kind = 'gap'").length === 2, `৪০ মিনিট পরে: নিয়মিত চেক ২০ মিনিট চেয়েছে, বাকি ২২–২৪ মিনিট ${jobsOf("kind = 'gap'").length}টি অংশে লাইনে`);
  // সীমার চেয়ে সামান্য বেশি হলে (২৩ মিনিট) আলাদা অংশ না বানিয়ে একবারেই
  db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
  db.prepare('UPDATE sites SET last_ok_end = ? WHERE id = ?').run(time.minutesAgo(20), siteId);
  await engineMod.startPoll(siteId).promise;
  ok(jobsOf("kind = 'gap'").length === 0, 'সীমার চেয়ে ২–৪ মিনিট বেশি হলে আলাদা ছোট অংশ বানায় না');
  // দেরিতে ওঠা কল: নিয়মিত চেকে বাদ পড়ে, ১ ঘণ্টা পরের দেখায় ধরা পড়ে
  db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
  mock.rows.push(call('01770000001', 'MISSED CALL', 25));
  await engineMod.startPoll(siteId).promise;
  ok(!db.prepare("SELECT 1 FROM calls WHERE caller = '01770000001'").get(), 'mConnex-এ দেরিতে ওঠা ২৫ মিনিট আগের কল সাধারণ চেকে আসেনি');
  // আগের চেকগুলোর সময় পরে আবার দেখার লাইনে আছে — ধরি সেই সময় এসে গেছে
  engine.queueRange(siteRow(), time.minutesAgo(30), time.minutesAgo(15), 'recheck');
  db.prepare("UPDATE fetch_jobs SET verified_min = 0, passes = 1 WHERE site_id = ? AND verified_min < 0").run(siteId);
  makeDue();
  await engineMod.runSite(siteId, { force: true });
  ok(!!db.prepare("SELECT 1 FROM calls WHERE caller = '01770000001'").get() && !!lastSms('01770000001'), 'পরে আবার দেখার সময় সেই কল ধরা পড়েছে আর SMS গেছে');
  const js = engine.jobStats(siteId);
  ok(js.found24h >= 1 && typeof js.waiting === 'number', `সারাংশের জন্য পিছনের চেকের হিসাব পাওয়া যাচ্ছে (শেষ ২৪ ঘণ্টায় ${js.found24h}টি দেরিতে পাওয়া কল)`);
  db.prepare('DELETE FROM fetch_jobs WHERE site_id = ?').run(siteId);
  db.prepare('UPDATE sites SET overlap_min_minutes = 5, overlap_max_minutes = 5 WHERE id = ?').run(siteId);

  console.log('\n৩. কুলডাউন — ৭ দিনের মধ্যে আবার SMS যাবে না');
  const beforeCool = smsSent.length;
  mock.rows.push(call('01810000002'));
  await engine.runSite(siteId, { force: true });
  ok(smsSent.length === beforeCool, 'আবার মিসড কল দিলেও কুলডাউনের মধ্যে নতুন SMS যায়নি');
  ok(agentOf('01810000002') === B, 'কলারের এজেন্ট আগের মতোই B আছে');

  console.log('\n৪. এজেন্ট বন্ধ করলে কলার নতুন এজেন্ট পান, নইলে সবসময় একই এজেন্ট');
  db.prepare('UPDATE sites SET cooldown_days = 0').run();
  mock.rows.push(call('01810000003'));
  await engine.runSite(siteId, { force: true });
  ok(lastSms('01810000003').message.includes('Agent C'), 'কুলডাউন ছাড়া আবার কল দিলেও একই এজেন্ট C-এর নাম্বার গেছে');
  db.prepare('UPDATE agents SET active = 0 WHERE id = ?').run(B);
  mock.rows.push(call('01810000002'));
  await engine.runSite(siteId, { force: true });
  ok(agentOf('01810000002') !== B && agentOf('01810000002') !== undefined, 'B বন্ধ হওয়ায় কলার নতুন সক্রিয় এজেন্ট পেয়েছেন');
  ok(!lastSms('01810000002').message.includes('Agent B'), 'নতুন SMS-এ বন্ধ এজেন্টের নাম্বার নেই');
  mock.rows.push(call('01810000009'));
  await engine.runSite(siteId, { force: true });
  ok(agentOf('01810000009') !== B, 'নতুন কলাররা বন্ধ এজেন্ট পান না');
  db.prepare('UPDATE sites SET cooldown_days = 7').run();

  console.log('\n৫. মিসড কলের পরে কথা হয়ে গেলে SMS বাদ');
  db.prepare('UPDATE sites SET sms_delay_minutes = 60').run();
  mock.rows.push(call('01810000010', 'MISSED CALL', 3));
  await engine.runSite(siteId, { force: true });
  ok(db.prepare("SELECT COUNT(*) c FROM sms_log WHERE caller = '01810000010' AND status = 'queued'").get().c === 1, 'দেরির সময় পর্যন্ত SMS লাইনে অপেক্ষা করছে');
  mock.rows.push(call('01810000010', 'ANSWERED', 1));
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01810000010'").run(time.minutesAgo(1));
  const before = smsSent.length;
  await engine.runSite(siteId, { force: true });
  ok(smsSent.length === before, 'কলারের সাথে পরে কথা হওয়ায় SMS যায়নি');
  ok(db.prepare("SELECT status FROM sms_log WHERE caller = '01810000010'").get().status === 'skipped', 'লগে "বাদ" হিসেবে দেখাচ্ছে');
  db.prepare('UPDATE sites SET sms_delay_minutes = 0').run();

  console.log('\n৬. টোকেনের মেয়াদ শেষ হলে নিজে আবার লগইন');
  mock.validToken = 'expired-elsewhere';
  const loginsBefore = mock.logins;
  mock.rows.push(call('01810000011'));
  await engine.runSite(siteId, { force: true });
  ok(mock.logins === loginsBefore + 1, 'নতুন টোকেন নিয়েছে');
  ok(!!lastSms('01810000011'), 'আবার লগইনের পর SMS ঠিকমতো গেছে');

  console.log('\n৭. চুপ থাকার সময় আর টেস্ট মোড');
  const t = time.hhmm();
  const h = Number(t.slice(0, 2));
  const pad = (x) => String((x + 24) % 24).padStart(2, '0') + ':00';
  db.prepare('UPDATE sites SET quiet_start = ?, quiet_end = ?').run(pad(h - 1), pad(h + 1));
  mock.rows.push(call('01810000012'));
  let n = smsSent.length;
  await engine.runSite(siteId, { force: true });
  ok(smsSent.length === n, 'চুপ থাকার সময়ে SMS যায়নি');
  db.prepare("UPDATE sites SET quiet_start = '00:00', quiet_end = '00:00'").run();
  await engine.runSite(siteId, { force: true });
  ok(!!lastSms('01810000012'), 'সময় শেষ হলে লাইনের SMS চলে গেছে');
  db.prepare('UPDATE sites SET dry_run = 1').run();
  mock.rows.push(call('01810000013'));
  n = smsSent.length;
  await engine.runSite(siteId, { force: true });
  ok(smsSent.length === n, 'টেস্ট মোডে আসল SMS যায়নি');
  ok(db.prepare("SELECT status FROM sms_log WHERE caller = '01810000013'").get().status === 'dry_run', 'টেস্ট মোডে লগে মেসেজ দেখাচ্ছে');
  db.prepare('UPDATE sites SET dry_run = 0').run();

  console.log('\n৮. ধীর mConnex — কল টানার সময়েও SMS আটকে থাকে না');
  mock.delay = 1500;
  mock.rows.push(call('01810000020'));
  let p = engine.startPoll(siteId);
  ok(p.started && engine.pollStatus(siteId).running, 'কল টানা ব্যাকগ্রাউন্ডে শুরু হয়েছে');
  ok(engine.startPoll(siteId).busy, 'একই সময়ে দ্বিতীয়বার কল টানা শুরু হয় না');
  db.prepare("INSERT INTO sms_log (site_id, caller, status, missed_at, due_at, created_at) VALUES (?, '01810000021', 'queued', ?, ?, ?)").run(siteId, time.minutesAgo(2), time.minutesAgo(1), time.now());
  n = smsSent.length;
  await engine.sendQueue(siteId);
  ok(smsSent.length === n + 1 && engine.pollStatus(siteId).running, 'mConnex-এর উত্তরের অপেক্ষার মধ্যেই লাইনের SMS চলে গেছে');
  await p.promise;
  await engine.sendQueue(siteId);
  ok(!engine.pollStatus(siteId).running && !!lastSms('01810000020'), 'ধীর উত্তর এলে নতুন মিসড কল ধরা পড়েছে আর SMS গেছে');
  process.env.MCONNEX_TIMEOUT_MS = '500';
  await engine.startPoll(siteId).promise;
  const stTimeout = db.prepare('SELECT last_poll_status FROM sites WHERE id = ?').get(siteId).last_poll_status;
  ok(/ত্রুটি: কল রিপোর্ট .*উত্তর দেয়নি/.test(stTimeout), 'সময়সীমা পেরোলে স্পষ্ট ত্রুটি দেখায়');
  delete process.env.MCONNEX_TIMEOUT_MS;
  mock.delay = 0;
  await new Promise((r) => setTimeout(r, 1200)); // কেটে দেওয়া অনুরোধটা নকল সার্ভারে শেষ হতে দেওয়া

  console.log('\n৯. Softcents দিয়ে SMS');
  const smsMod = require('../src/sms');
  db.prepare("UPDATE sites SET sms_provider = 'softcents', sms_client_id = 'CID', sms_client_secret = 'CSECRET', sms_sender_id = 'COASTAL'").run();
  const bulkBefore = smsSent.length;
  mock.rows.push(call('01810000030'));
  await engine.runSite(siteId, { force: true });
  const sc = softSent[softSent.length - 1];
  ok(sc && sc.numbers === '8801810000030' && sc.senderId === 'COASTAL', 'Softcents-এ সঠিক নাম্বার (88 সহ) আর Sender ID গেছে');
  ok(sc.clientId === 'CID' && sc.clientSecret === 'CSECRET', 'Client ID আর Client Secret JSON-এ গেছে');
  ok(/application\/json/.test(sc.contentType) && /application\/json/.test(sc.accept), 'Accept আর Content-Type হেডার application/json');
  ok(/Agent [A-C]/.test(sc.contents) && /0171100000\d/.test(sc.contents), 'SMS-এর লেখায় এজেন্টের নাম আর নাম্বার বসেছে');
  ok(smsSent.length === bulkBefore, 'Softcents বেছে নিলে BulkSMSBD-তে কিছু যায়নি');
  ok(db.prepare("SELECT status FROM sms_log WHERE caller = '01810000030' ORDER BY id DESC").get().status === 'sent', 'লগে "পাঠানো হয়েছে" দেখাচ্ছে');
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  const bal = await smsMod.balance(site);
  ok(bal.ok && bal.text === '1250.5 BDT', 'Softcents ব্যালেন্স দেখা যাচ্ছে');
  // ভুল Secret হলে: ব্যর্থ, আর এবারের বাকি SMS চেষ্টা বন্ধ
  db.prepare("UPDATE sites SET sms_client_secret = 'WRONG'").run();
  mock.rows.push(call('01810000031'), call('01810000032'));
  let tries = softSent.length;
  await engine.runSite(siteId, { force: true });
  ok(softSent.length === tries + 1, 'ভুল Secret-এ প্রথমটা ব্যর্থ হলে বাকিগুলো আর চেষ্টা করেনি');
  const failed = db.prepare("SELECT status, reason FROM sms_log WHERE caller = '01810000031' ORDER BY id DESC").get();
  ok(failed.status === 'failed' && /Invalid client credentials/.test(failed.reason), 'ব্যর্থ SMS-এ Softcents-এর কারণ লেখা আছে');
  ok(db.prepare("SELECT status FROM sms_log WHERE caller = '01810000032' ORDER BY id DESC").get().status === 'queued', 'বাকি SMS লাইনে অপেক্ষা করছে');
  db.prepare("UPDATE sites SET sms_client_secret = 'CSECRET'").run();
  await engine.runSite(siteId, { force: true });
  ok(!!softSent.find((s) => s.numbers === '8801810000032'), 'Secret ঠিক করার পর লাইনের SMS চলে গেছে');
  softMock.fail = 'Insufficient balance';
  mock.rows.push(call('01810000033'));
  await engine.runSite(siteId, { force: true });
  const balReason = db.prepare("SELECT reason FROM sms_log WHERE caller = '01810000033' ORDER BY id DESC").get().reason;
  ok(/ব্যালেন্স শেষ/.test(balReason) && /1005/.test(balReason), 'ব্যালেন্স শেষ হলে (কোড 1005) বাংলায় কারণ দেখাচ্ছে');
  // 1007: Sender ID-র গেটওয়ে বন্ধ — বাকিগুলো থামবে
  Object.assign(softMock, { fail: 'The SMS gateway associated with the selected sender ID is currently unavailable.', failCode: 1007, failStatus: 200 });
  mock.rows.push(call('01810000034'), call('01810000035'));
  tries = softSent.length;
  await engine.runSite(siteId, { force: true });
  const r1007 = db.prepare("SELECT status, reason FROM sms_log WHERE caller = '01810000034' ORDER BY id DESC").get();
  ok(softSent.length === tries + 1 && r1007.status === 'failed' && /Sender ID-র গেটওয়ে/.test(r1007.reason), 'কোড 1007-এ বাংলা কারণ দেখায় আর বাকি SMS থামে');
  // 1008: সাময়িক সমস্যা — ব্যর্থ নয়, লাইনে থেকে পরে আবার
  Object.assign(softMock, { fail: 'Telecom operator network temporary issue', failCode: 1008, failStatus: 500 });
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01810000035' AND status = 'queued'").run(time.minutesAgo(1));
  await engine.runSite(siteId, { force: true });
  const r1008 = db.prepare("SELECT status, reason, due_at FROM sms_log WHERE caller = '01810000035' ORDER BY id DESC").get();
  ok(r1008.status === 'queued' && /আবার চেষ্টা করবে/.test(r1008.reason) && r1008.due_at > time.now(), 'কোড 1008-এ SMS ব্যর্থ না হয়ে ১০ মিনিট পরে আবার চেষ্টার জন্য লাইনে থাকে');
  Object.assign(softMock, { fail: null, failCode: null, failStatus: null });
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01810000035' AND status = 'queued'").run(time.minutesAgo(1));
  await engine.runSite(siteId, { force: true });
  ok(db.prepare("SELECT status FROM sms_log WHERE caller = '01810000035' ORDER BY id DESC").get().status === 'sent', 'সমস্যা মিটলে সেই SMS চলে গেছে');
  // পুরনো ফরম্যাট (success + response_code) এখনো কাজ করে
  softMock.oldFormat = true;
  const oldFmt = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000050', 'x');
  softMock.oldFormat = false;
  ok(oldFmt.ok, 'Softcents-এর পুরনো উত্তরের ফরম্যাটও সফল ধরা হয়');
  const newFmt = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000051', 'x');
  ok(newFmt.ok && /^MSG_/.test(newFmt.messageId), 'ডকুমেন্টের নতুন ফরম্যাট (code 1000, data.details) সফল ধরা হয়, message_id পাওয়া যায়');
  softMock.numberFailed = true;
  const nf = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000052', 'x');
  softMock.numberFailed = false;
  ok(!nf.ok && !nf.fatal && /নাম্বারটায় SMS যায়নি/.test(nf.error), 'গৃহীত হলেও নাম্বারটা ব্যর্থ হলে (failed: 1) ব্যর্থ ধরা হয়');
  const badBal = await smsMod.balance({ ...db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), sms_client_secret: 'WRONG' });
  ok(!badBal.ok && /Client ID বা Client Secret ভুল/.test(badBal.error), 'ভুল Secret-এ ব্যালেন্স চেক স্পষ্ট বাংলা ত্রুটি দেয় (কোড 1001)');
  softMock.postBroken = true;
  const viaGet = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000040', 'বাংলা টেস্ট & Hello');
  const g = softSent[softSent.length - 1];
  ok(viaGet.ok && g.viaGet && g.numbers === '8801810000040' && g.contents === 'বাংলা টেস্ট & Hello', 'POST-এ 404 এলে GET পদ্ধতিতে পাঠিয়েছে, বাংলা লেখাও ঠিক গেছে');
  softMock.postBroken = false;
  // POST redirect হলে Secret সহ আবার POST করে
  softMock.redirect = true;
  const viaRedirect = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000043', 'x');
  softMock.redirect = false;
  const rr = softSent[softSent.length - 1];
  ok(viaRedirect.ok && rr.viaRedirect && rr.clientSecret === 'CSECRET' && rr.api_key === 'CSECRET', 'সার্ভার redirect করলেও Secret হারায় না — নতুন ঠিকানায় আবার POST করে');
  // "Credentials required" এলে GET পদ্ধতিতে আবার
  softMock.dropBody = true;
  softMock.postBroken = true; // GET গ্রহণ করে এমন নকল সার্ভার
  const viaDrop = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000044', 'x');
  softMock.dropBody = false;
  softMock.postBroken = false;
  ok(viaDrop.ok && softSent[softSent.length - 1].viaGet, '"Credentials required" এলে লিংকের ভেতরে Secret দিয়ে (GET) আবার পাঠায়');
  // ড্যাশবোর্ডের API ঠিকানা .env-এর চেয়ে আগে
  const softBase = process.env.SOFTCENTS_API_URL;
  db.prepare('UPDATE sites SET sms_api_url = ? WHERE id = ?').run('http://127.0.0.1:1/api/v1', siteId);
  const viaBad = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000041', 'x');
  ok(!viaBad.ok && /পৌঁছানো যায়নি/.test(viaBad.error), 'ড্যাশবোর্ডে দেওয়া API ঠিকানাই ব্যবহার হয় (.env-এর ঠিকানা নয়)');
  db.prepare('UPDATE sites SET sms_api_url = ? WHERE id = ?').run(`${softBase}/send-sms`, siteId);
  const viaFull = await smsMod.send(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), '01810000042', 'x');
  ok(viaFull.ok && softSent[softSent.length - 1].numbers === '8801810000042', 'পুরো .../send-sms লিংক দিলেও ঠিকমতো কাজ করে');
  ok(smsMod.providerOf({ sms_provider: 'softcents' }).sendUrl({}).startsWith(softBase), 'ড্যাশবোর্ডে খালি থাকলে আগের ঠিকানা ব্যবহার হয়');
  db.prepare("UPDATE sites SET sms_api_url = '' WHERE id = ?").run(siteId);
  db.prepare("UPDATE sites SET sms_client_id = ''").run();
  ok(/Client ID/.test(smsMod.missingConfig(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId))), 'Client ID না থাকলে কী বাকি সেটা বলে');
  db.prepare("UPDATE sites SET sms_client_id = 'CID'").run();

  console.log('\n৯ক. অটোমেটিক ভয়েস কল');
  const voiceMod = require('../src/voice');
  db.prepare("UPDATE sites SET voice_enabled = 1, voice_api_token = 'VTOKEN', voice_caller_id = '1', voice_audio_id = '12', voice_delay_minutes = 10, dry_run = 0 WHERE id = ?").run(siteId);
  mock.rows.push(call('01780000001', 'MISSED CALL', 2));
  await engine.runSite(siteId, { force: true });
  const vq = db.prepare("SELECT * FROM voice_log WHERE caller = '01780000001'").get();
  ok(vq && vq.status === 'queued' && vq.due_at > time.now(), 'নতুন মিসড কলে ভয়েস কল ১০ মিনিট দেরিতে লাইনে উঠেছে');
  ok(!!softSent.find((x) => x.numbers === '8801780000001'), 'একই সাথে SMS-ও গেছে');
  db.prepare("UPDATE voice_log SET due_at = ? WHERE caller = '01780000001'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  const vc = voiceSent[voiceSent.length - 1];
  ok(vc && vc.phone_number === '01780000001' && vc.caller_id === 1 && vc.audio_id === 12, 'ভয়েস API-তে সঠিক নাম্বার, Caller ID আর অডিও ID গেছে (সংখ্যা হিসেবে)');
  const vrow = db.prepare("SELECT * FROM voice_log WHERE caller = '01780000001'").get();
  ok(vrow.status === 'called' && vrow.provider_call_id && vrow.call_status === 'initiated', 'লগে "কল গেছে" আর কল ID রেকর্ড হয়েছে');
  // ফলাফল হালনাগাদ
  voiceMock.history.set(vrow.provider_call_id, { status: 'completed', duration: 18, cost: '0.45' });
  // অন্যদের অনেক নতুন কল জমে গেলে আমাদের কলটা ইতিহাসের ২য় পাতায় চলে যায় — তবুও খুঁজে পাওয়া চাই
  for (let i = 0; i < 120; i++) voiceMock.history.set(String(800000 + i), { status: 'completed', duration: 5 });
  voiceMock.pagesRead = 0;
  const sync = await engine.syncVoiceStatuses(siteId, { force: true });
  const vrow2 = db.prepare("SELECT * FROM voice_log WHERE caller = '01780000001'").get();
  ok(sync.updated === 1 && vrow2.call_status === 'completed' && vrow2.duration === 18, 'কল ধরেছে কিনা (completed, ১৮ সেকেন্ড) হালনাগাদ হয়েছে');
  ok(voiceMock.pagesRead === 2, 'কলটা ইতিহাসের ২য় পাতায় থাকলেও পরের পাতা দেখে খুঁজে পেয়েছে, তারপর থেমেছে');
  ok(vrow2.cost === '0.45' && vrow2.bill_duration === 30, 'কলের খরচ (০.৪৫ টাকা) আর বিল হওয়া সময় রেকর্ড হয়েছে');
  for (let i = 0; i < 120; i++) voiceMock.history.delete(String(800000 + i));
  // কুলডাউন
  let vBefore = voiceSent.length;
  mock.rows.push(call('01780000001', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE voice_log SET due_at = ? WHERE status = 'queued'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  ok(voiceSent.length === vBefore, '৭ দিনের মধ্যে আবার মিসড কল দিলেও দ্বিতীয় ভয়েস কল যায়নি');
  // পরে কথা হলে বাদ
  mock.rows.push(call('01780000002', 'MISSED CALL', 3));
  await engine.runSite(siteId, { force: true });
  mock.rows.push(call('01780000002', 'ANSWERED', 1));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE voice_log SET due_at = ? WHERE status = 'queued'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  ok(!voiceSent.find((x) => x.phone_number === '01780000002') && db.prepare("SELECT status FROM voice_log WHERE caller = '01780000002'").get().status === 'skipped', 'মিসড কলের পরে কথা হয়ে গেলে ভয়েস কল বাদ');
  // ব্যালেন্স শেষ (3000) → থামে; লাইন ব্যস্ত (4001) → পরে আবার
  voiceMock.fail = { http: 422, code: 3000, message: 'Insufficient Balance.' };
  mock.rows.push(call('01780000003', 'MISSED CALL', 1), call('01780000004', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE voice_log SET due_at = ? WHERE status = 'queued'").run(time.minutesAgo(1));
  vBefore = voiceSent.length;
  await engine.sendQueue(siteId);
  const f3 = db.prepare("SELECT status, reason FROM voice_log WHERE caller = '01780000003'").get();
  ok(voiceSent.length === vBefore + 1 && f3.status === 'failed' && /ভয়েস ব্যালেন্স শেষ/.test(f3.reason), 'ভয়েস ব্যালেন্স শেষ (কোড 3000) হলে বাংলায় কারণ দেখায় আর বাকি কল থামে');
  ok(db.prepare("SELECT status FROM voice_log WHERE caller = '01780000004'").get().status === 'queued', 'বাকি ভয়েস কল লাইনে অপেক্ষা করছে');
  voiceMock.fail = { http: 503, code: 4001, message: 'Telephony Channel Congestion' };
  await engine.sendQueue(siteId);
  const f4 = db.prepare("SELECT status, reason, due_at FROM voice_log WHERE caller = '01780000004'").get();
  ok(f4.status === 'queued' && /আবার চেষ্টা করবে/.test(f4.reason) && f4.due_at > time.now(), 'লাইন ব্যস্ত (কোড 4001) হলে ব্যর্থ না হয়ে ১০ মিনিট পরে আবার চেষ্টার জন্য থাকে');
  voiceMock.fail = null;
  // টেস্ট মোড
  db.prepare('UPDATE sites SET dry_run = 1 WHERE id = ?').run(siteId);
  mock.rows.push(call('01780000005', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE voice_log SET due_at = ? WHERE caller = '01780000005'").run(time.minutesAgo(1));
  vBefore = voiceSent.length;
  await engine.sendQueue(siteId);
  ok(voiceSent.length === vBefore && db.prepare("SELECT status FROM voice_log WHERE caller = '01780000005'").get().status === 'dry_run', 'টেস্ট মোডে আসল ভয়েস কল যায়নি, লগে দেখাচ্ছে');
  db.prepare('UPDATE sites SET dry_run = 0 WHERE id = ?').run(siteId);
  // ভুল Token
  const badTok = await voiceMod.call({ ...db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), voice_api_token: 'WRONG' }, '01780000009');
  ok(!badTok.ok && badTok.fatal && /Token ভুল/.test(badTok.error), 'ভুল Token হলে স্পষ্ট বাংলা ত্রুটি দেখায়');
  const vlists = await voiceMod.lists(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId));
  ok(vlists.ok && vlists.callers[0].includes('09617510210') && vlists.audios[0].includes('12 = Missed call sorry'), 'Caller ID আর অডিওর তালিকা আনা যায়');
  ok(/1500.5 টাকা/.test((await voiceMod.balance(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId))).text), 'ভয়েস ব্যালেন্স দেখা যায়');
  // বন্ধ থাকলে লাইনে ওঠে না
  db.prepare('UPDATE sites SET voice_enabled = 0 WHERE id = ?').run(siteId);
  mock.rows.push(call('01780000006', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  ok(!db.prepare("SELECT 1 FROM voice_log WHERE caller = '01780000006'").get(), 'ভয়েস কল বন্ধ থাকলে লাইনে ওঠে না');
  db.prepare('UPDATE sites SET voice_enabled = 1 WHERE id = ?').run(siteId);

  console.log('\n৯ক-২. ভয়েস কল সবসময় SMS-এর পরে');
  {
    const vdBefore = db.prepare('SELECT voice_delay_minutes v FROM sites WHERE id = ?').get(siteId).v;
    db.prepare('UPDATE sites SET voice_after_sms_minutes = 2, voice_delay_minutes = 0, voice_cooldown_days = 0, cooldown_days = 0 WHERE id = ?').run(siteId);
    const vCount = () => voiceSent.length;
    const v0 = vCount();
    mock.rows.push(call('01780000201', 'MISSED CALL', 3)); // ভয়েসের সময় (০ মিনিট) আগেই পার
    await engine.runSite(siteId, { force: true });
    const vr = () => db.prepare("SELECT * FROM voice_log WHERE caller = '01780000201' ORDER BY id DESC").get();
    const sr = db.prepare("SELECT * FROM sms_log WHERE caller = '01780000201' ORDER BY id DESC").get();
    const wait = (time.parse(vr().due_at) - time.parse(sr.sent_at)) / 60000;
    ok(sr.status === 'sent' && vr().status === 'queued' && vCount() === v0 && Math.abs(wait - 2) < 0.1, `SMS যাওয়ার সাথে সাথে ভয়েস কল যায়নি — SMS-এর ঠিক ২ মিনিট পরে যাওয়ার জন্য অপেক্ষায় (${wait.toFixed(1)} মিনিট)`);
    db.prepare('UPDATE sms_log SET sent_at = ? WHERE id = ?').run(time.minutesAgo(3), sr.id); // ৩ মিনিট পার
    db.prepare('UPDATE voice_log SET due_at = ? WHERE id = ?').run(time.minutesAgo(0.1), vr().id);
    await engine.sendQueue(siteId);
    ok(vr().status === 'called' && vCount() === v0 + 1, 'SMS-এর ২ মিনিট পার হলে ভয়েস কল গেছে');
    // SMS এখনো লাইনে থাকলে ভয়েস কল অপেক্ষা করে
    db.prepare("INSERT INTO sms_log (site_id, caller, status, kind, missed_at, due_at, created_at) VALUES (?, '01780000202', 'queued', 'missed', ?, ?, ?)").run(siteId, time.minutesAgo(20), time.addMinutes(time.now(), 30), time.now());
    db.prepare("INSERT INTO voice_log (site_id, caller, status, kind, missed_at, due_at, created_at) VALUES (?, '01780000202', 'queued', 'missed', ?, ?, ?)").run(siteId, time.minutesAgo(20), time.minutesAgo(5), time.now());
    await engine.sendQueue(siteId);
    ok(db.prepare("SELECT status FROM voice_log WHERE caller = '01780000202'").get().status === 'queued' && vCount() === v0 + 1, 'SMS লাইনে থাকা অবস্থায় ভয়েস কল যায় না');
    // SMS ব্যর্থ হলে ভয়েস কলও বাদ
    db.prepare("UPDATE sms_log SET status = 'failed' WHERE caller = '01780000202'").run();
    db.prepare("UPDATE voice_log SET due_at = ? WHERE caller = '01780000202'").run(time.minutesAgo(0.1));
    await engine.sendQueue(siteId);
    const v202 = db.prepare("SELECT status, reason FROM voice_log WHERE caller = '01780000202'").get();
    ok(v202.status === 'skipped' && /SMS যায়নি/.test(v202.reason) && vCount() === v0 + 1, 'SMS ব্যর্থ হলে ভয়েস কলও যায় না');
    db.prepare('UPDATE sites SET voice_after_sms_minutes = 0, voice_delay_minutes = ?, voice_cooldown_days = 7, cooldown_days = 7 WHERE id = ?').run(vdBefore, siteId);
  }

  console.log('\n৯ক-৩. যতবার কল ততবার SMS, নির্দিষ্ট দিন একই অফিসার, তারপর নতুন অফিসার');
  {
    const keepSet = db.prepare('SELECT cooldown_days c, agent_sticky_days a, voice_enabled v FROM sites WHERE id = ?').get(siteId);
    db.prepare('UPDATE sites SET cooldown_days = 0, agent_sticky_days = 7, voice_enabled = 0 WHERE id = ?').run(siteId);
    const num = '01780000301';
    const sentTo = () => db.prepare("SELECT COUNT(*) c FROM sms_log WHERE caller = ? AND status = 'sent'").get(num).c;
    const lastAgent = () => db.prepare("SELECT agent_id FROM sms_log WHERE caller = ? AND status = 'sent' ORDER BY id DESC").get(num).agent_id;
    mock.rows.push(call(num, 'MISSED CALL', 3));
    await engine.runSite(siteId, { force: true });
    const first = lastAgent();
    for (let i = 0; i < 2; i++) {
      mock.rows.push(call(num, 'MISSED CALL', 1));
      await engine.runSite(siteId, { force: true });
    }
    ok(sentTo() === 3 && lastAgent() === first, 'কুলডাউন ০ হলে ৩ বার কলে ৩টা SMS গেছে, প্রতিবার একই অফিসারের নাম্বার');
    const same = db.prepare("SELECT COUNT(DISTINCT linked_id) c, COUNT(*) n FROM calls WHERE caller = ?").get(num);
    await engine.runSite(siteId, { force: true }); // একই কল আবার এলো (ওভারল্যাপ) — নতুন কিছু না
    ok(same.c === 3 && same.n === 3 && sentTo() === 3, 'একই কল mConnex থেকে বারবার এলেও ডেটাবেসে একবারই ওঠে, বাড়তি SMS যায় না');
    // ৮ দিন পার
    db.prepare('UPDATE callers SET agent_since = ? WHERE number = ?').run(time.daysAgo(8), num);
    mock.rows.push(call(num, 'MISSED CALL', 1));
    await engine.runSite(siteId, { force: true });
    const second = lastAgent();
    ok(sentTo() === 4 && second !== first, '৭ দিন পার হওয়ার পরে আবার কল দিলে অন্য অফিসার দেওয়া হয়েছে');
    ok(db.prepare("SELECT agent_since FROM callers WHERE number = ?").get(num).agent_since > time.minutesAgo(2), 'নতুন অফিসারের দিন থেকে আবার ৭ দিন গোনা শুরু');
    mock.rows.push(call(num, 'MISSED CALL', 1));
    await engine.runSite(siteId, { force: true });
    ok(lastAgent() === second, 'নতুন ৭ দিনের ভেতরে আবার কল দিলে সেই নতুন অফিসারই');
    // ০ দিন = সবসময় একই অফিসার
    db.prepare('UPDATE sites SET agent_sticky_days = 0 WHERE id = ?').run(siteId);
    db.prepare('UPDATE callers SET agent_since = ? WHERE number = ?').run(time.daysAgo(90), num);
    mock.rows.push(call(num, 'MISSED CALL', 1));
    await engine.runSite(siteId, { force: true });
    ok(lastAgent() === second, '"কত দিন একই অফিসার" ০ দিলে যত দিনই যাক, একই অফিসার');
    db.prepare('UPDATE sites SET cooldown_days = ?, agent_sticky_days = ?, voice_enabled = ? WHERE id = ?').run(keepSet.c, keepSet.a, keepSet.v, siteId);
  }

  console.log('\n৯ক-৪. mConnex-এ মিসড কল পরে রিসিভ হয়ে গেলে');
  {
    const keepSet = db.prepare('SELECT sms_delay_minutes d, cooldown_days c FROM sites WHERE id = ?').get(siteId);
    db.prepare('UPDATE sites SET sms_delay_minutes = 30, cooldown_days = 0 WHERE id = ?').run(siteId);
    const num = '01780000401';
    const rec = call(num, 'MISSED CALL', 4);
    mock.rows.push(rec);
    await engine.runSite(siteId, { force: true });
    ok(db.prepare("SELECT status FROM sms_log WHERE caller = ? AND kind = 'missed' ORDER BY id DESC").get(num).status === 'queued', 'কল চলার সময় mConnex মিসড দেখিয়েছে — মিসড কলের SMS লাইনে');
    // একই কল (একই ID) এখন রিসিভ, সময় আর নাম্বার বদলে গেছে
    const line = db.prepare("SELECT mconnex_number FROM agents WHERE site_id = ? AND mconnex_number IS NOT NULL AND mconnex_number != '' LIMIT 1").get(siteId);
    Object.assign(rec, { status: 'ANSWERED', date: time.minutesAgo(2), called: line ? line.mconnex_number : '01958338399', answeredDuration: 90, totalDuration: '120' });
    await engine.runSite(siteId, { force: true });
    const row = db.prepare('SELECT * FROM calls WHERE linked_id = ?').get(rec.linkedId);
    ok(db.prepare('SELECT COUNT(*) c FROM calls WHERE caller = ?').get(num).c === 1 && row.status === 'ANSWERED' && row.answered_duration === 90, 'ডেটাবেসে একই কল একবারই আছে, এখন রিসিভ হিসেবে হালনাগাদ');
    const s1 = db.prepare("SELECT status, reason FROM sms_log WHERE caller = ? AND kind = 'missed' ORDER BY id DESC").get(num);
    ok(s1.status === 'skipped' && /পরে রিসিভ হয়েছে/.test(s1.reason) && !lastSms(num), 'লাইনে থাকা "মিসড কল" SMS বাতিল হয়েছে — রিসিভ হওয়া কলারকে ভুল SMS যায়নি');
    db.prepare('UPDATE sites SET sms_delay_minutes = ?, cooldown_days = ? WHERE id = ?').run(keepSet.d, keepSet.c, siteId);
  }

  console.log('\n৯খ. পুরনো কল ডেটাবেসে আনা');
  const backfillMod = require('../src/backfill');
  const dayAgo = (n) => time.daysAgo(n).slice(0, 10);
  for (let i = 0; i < 6; i++) mock.rows.push(call(`0179000000${i}`, i % 2 ? 'ANSWERED' : 'MISSED CALL', 3 * 24 * 60 + i * 30)); // ৩ দিন আগের
  for (let i = 0; i < 4; i++) mock.rows.push(call(`0179100000${i}`, 'MISSED CALL', 5 * 24 * 60 + i * 30)); // ৫ দিন আগের
  db.prepare('UPDATE sites SET baseline_at = ? WHERE id = ?').run(time.minutesAgo(60), siteId);
  const smsBeforeBf = softSent.length + smsSent.length;
  const vBeforeBf = db.prepare('SELECT COUNT(*) c FROM voice_log').get().c;
  const bf = backfillMod.start(siteId, dayAgo(6), time.now().slice(0, 10));
  ok(bf.started && bf.to === dayAgo(1) && bf.parts === 6 * 24, `আজকের দিন বাদ দিয়ে গতকাল পর্যন্ত, ১ ঘণ্টার ${bf.parts}টি ছোট অংশে লাইনে (${bf.from} → ${bf.to})`);
  backfillMod.start(siteId, dayAgo(3), dayAgo(2));
  ok(backfillMod.status(siteId).pending === 6 * 24, 'একই দিন আবার দিলেও একই অংশ দুবার লাইনে ওঠে না');
  // নতুন কলের কাজ আগে, পুরনো কল আনা তার পরে
  engine.queueRange(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), time.minutesAgo(40), time.minutesAgo(25), 'gap');
  const firstJob = engine.startJob(siteId, { ignoreGap: true });
  await firstJob.promise;
  ok(db.prepare("SELECT COUNT(*) c FROM fetch_jobs WHERE site_id = ? AND kind = 'archive' AND passes > 0").get(siteId).c === 0 && db.prepare("SELECT passes FROM fetch_jobs WHERE site_id = ? AND kind = 'gap'").get(siteId).passes === 1, 'নতুন সময়ের ফাঁক আগে আনা হয়, পুরনো কল আনা তার পরে');
  db.prepare("DELETE FROM fetch_jobs WHERE site_id = ? AND kind = 'gap'").run(siteId);
  await engine.drainJobs(siteId);
  const bst = backfillMod.status(siteId);
  ok(!bst.running && bst.done === bst.total && bst.added === 10 && !bst.failing, `সব অংশ শেষ, ১০টি পুরনো কল জমা হয়েছে (${bst.added})`);
  ok(db.prepare("SELECT COUNT(*) c FROM calls WHERE caller LIKE '0179%'").get().c === 10, 'পুরনো কলগুলো ডেটাবেসে আছে');
  ok(softSent.length + smsSent.length === smsBeforeBf && db.prepare('SELECT COUNT(*) c FROM voice_log').get().c === vBeforeBf, 'পুরনো কলে কোনো SMS বা ভয়েস কল যায়নি');
  ok(!db.prepare("SELECT 1 FROM sms_log WHERE caller LIKE '0179%'").get() && !db.prepare("SELECT 1 FROM callers WHERE number LIKE '0179%'").get(), 'পুরনো কলারদের SMS লাইনে বা এজেন্ট ভাগে তোলা হয়নি');
  const again = backfillMod.start(siteId, dayAgo(6), dayAgo(1));
  await engine.drainJobs(siteId);
  ok(again.started && backfillMod.status(siteId).added === 10 && db.prepare("SELECT COUNT(*) c FROM calls WHERE caller LIKE '0179%'").get().c === 10, 'আবার চালালে একই কল দুবার জমা হয় না');
  ok(/পরের কল বট নিয়মিত/.test(backfillMod.start(siteId, time.now().slice(0, 10), time.now().slice(0, 10)).error || ''), 'আজকের কল আনতে দেয় না (বট নিজেই টানছে)');
  backfillMod.start(siteId, dayAgo(9), dayAgo(8));
  ok(backfillMod.cancel(siteId) === 48 && !backfillMod.status(siteId).running, 'বাতিল করলে বাকি অংশগুলো লাইন থেকে সরে যায়');

  console.log('\n৯গ. Google Sheet ব্যাকআপ');
  const sheetMod = require('../src/sheet');
  db.prepare("UPDATE sites SET sheet_enabled = 1, sheet_webhook_url = ?, sheet_secret = 'WRONG' WHERE id = ?").run(gsUrl, siteId);
  let pingErr = '';
  try {
    await sheetMod.ping(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId));
  } catch (e) {
    pingErr = e.message;
  }
  ok(/গোপন কোড মেলেনি/.test(pingErr), 'ভুল গোপন কোডে স্পষ্ট বাংলা ত্রুটি');
  db.prepare("UPDATE sites SET sheet_secret = 'GSECRET' WHERE id = ?").run(siteId);
  ok((await sheetMod.ping(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId))) === 'Coastal backup', 'সংযোগ টেস্ট কাজ করে (Google-এর মতো redirect সহ)');
  db.prepare("INSERT INTO voice_log (site_id, caller, status, provider_call_id, call_status, missed_at, created_at, sent_at) VALUES (?, '01780000050', 'called', '9050', 'initiated', ?, ?, ?)").run(siteId, time.minutesAgo(20), time.now(), time.minutesAgo(10));
  const totalCalls = db.prepare('SELECT COUNT(*) c FROM calls WHERE site_id = ?').get(siteId).c;
  const totalSms = db.prepare('SELECT COUNT(*) c FROM sms_log WHERE site_id = ?').get(siteId).c;
  const totalVoice = db.prepare('SELECT COUNT(*) c FROM voice_log WHERE site_id = ?').get(siteId).c;
  ok(sheetMod.pending(siteId) === totalCalls + totalSms + totalVoice, `শুরুতে সব সারি পাঠানো বাকি (${sheetMod.pending(siteId)})`);
  const sync1 = await sheetMod.syncSite(siteId);
  ok(!sync1.error && gsheet.tabs['কল'].rows.size === totalCalls && gsheet.tabs['SMS'].rows.size === totalSms && gsheet.tabs['ভয়েস কল'].rows.size === totalVoice,
    `সব কল (${totalCalls}), SMS (${totalSms}) আর ভয়েস কল (${totalVoice}) Sheet-এ গেছে`);
  {
    const callTab = gsheet.tabs['কল'];
    const cols = callTab.headers || [];
    const rowsArr = [...callTab.rows.values()];
    const sentSms = db.prepare("SELECT s.caller, s.missed_at, s.agent_name, s.agent_number FROM sms_log s WHERE s.site_id = ? AND s.kind = 'missed' AND s.status = 'sent' AND s.agent_name IS NOT NULL ORDER BY s.id DESC LIMIT 1").get(siteId);
    const hit = rowsArr.find((r) => r[3] === sentSms.caller && r[2] === sentSms.missed_at);
    ok(cols.includes('অফিসার') && hit && hit[8] && hit[9], `"কল" শিটে মিসড কলের সারিতে যে অফিসার দেওয়া হয়েছে তাঁর নাম-নাম্বার আছে (${hit && hit[8]})`);
    const ans = db.prepare("SELECT c.linked_id, a.name FROM calls c JOIN agents a ON a.site_id = c.site_id AND a.mconnex_number = c.called WHERE c.site_id = ? AND UPPER(c.status) = 'ANSWERED' LIMIT 1").get(siteId);
    ok(!ans || callTab.rows.get(String(ans.linked_id))[8] === ans.name, '"কল" শিটে রিসিভড কলের সারিতে যে অফিসার ধরেছেন তাঁর নাম আছে');
  }
  ok(sheetMod.pending(siteId) === 0, 'সিঙ্কের পরে কিছু বাকি নেই');
  ok(gsheet.tabs['কল'].headers.includes('কলার') && gsheet.tabs['SMS'].headers.includes('এজেন্ট') && gsheet.tabs['ভয়েস কল'].headers.includes('ফলাফল'), 'প্রতিটা ট্যাবে বাংলা শিরোনাম');
  const aCall = [...gsheet.tabs['কল'].rows.values()].find((r) => r[3] === '01810000001');
  ok(aCall && aCall[3] === '01810000001' && aCall[5] === 'মিসড কল', 'নাম্বার শুরুর ০ সহ গেছে, অবস্থা বাংলায়');
  const posts1 = gsheet.posts;
  await sheetMod.syncSite(siteId);
  ok(gsheet.posts === posts1, 'নতুন কিছু না থাকলে আবার পাঠায় না');
  // বদলানো সারি হালনাগাদ হয়, দুবার ওঠে না
  const someVoice = db.prepare("SELECT id FROM voice_log WHERE site_id = ? AND caller = '01780000050'").get(siteId);
  db.prepare("UPDATE voice_log SET call_status = 'no_answer' WHERE id = ?").run(someVoice.id);
  mock.rows.push(call('01800000077', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  const sync2 = await sheetMod.syncSite(siteId);
  ok(sync2.voice >= 1 && gsheet.tabs['ভয়েস কল'].rows.get(String(someVoice.id))[4] === 'ধরেনি' && gsheet.tabs['ভয়েস কল'].rows.size === totalVoice + (db.prepare('SELECT COUNT(*) c FROM voice_log WHERE site_id = ?').get(siteId).c - totalVoice),
    'ভয়েস কলের ফলাফল বদলালে Sheet-এর সেই সারিই হালনাগাদ হয়');
  ok([...gsheet.tabs['কল'].rows.values()].some((r) => r[3] === '01800000077'), 'নতুন মিসড কল পরের সিঙ্কে Sheet-এ গেছে');
  // শুরু থেকে আবার পাঠালেও দুবার ওঠে না
  const sizeBefore = gsheet.tabs['কল'].rows.size;
  sheetMod.resetCursors(siteId);
  await sheetMod.syncSite(siteId);
  ok(gsheet.tabs['কল'].rows.size === sizeBefore, 'শুরু থেকে আবার পাঠালেও Sheet-এ কোনো সারি দুবার ওঠে না');
  // অনুমতি না থাকলে (HTML পাতা)
  gsheet.html = true;
  mock.rows.push(call('01800000078', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  const syncErr = await sheetMod.syncSite(siteId);
  ok(/Who has access: Anyone/.test(syncErr.error || '') && sheetMod.pending(siteId) > 0, 'স্ক্রিপ্টে অনুমতি না থাকলে কী করতে হবে বলে, আর ডেটা পরের বারের জন্য অপেক্ষা করে');
  gsheet.html = false;
  await sheetMod.syncSite(siteId);
  ok(sheetMod.pending(siteId) === 0, 'সমস্যা মিটলে বাকি ডেটাও চলে গেছে');

  console.log('\n৯ঘ. রিসিভড কলের SMS, অফিসারের মালিকানা আর ফলোআপ কল');
  db.prepare("UPDATE agents SET mconnex_number = '01958338301', whatsapp = '01711999001' WHERE id = ?").run(A);
  db.prepare("UPDATE agents SET mconnex_number = '01958338302' WHERE id = ?").run(B);
  db.prepare("UPDATE sites SET received_sms_enabled = 1, received_voice_enabled = 1, received_voice_audio_id = '77', dry_run = 0, cooldown_days = 7 WHERE id = ?").run(siteId);
  mock.rows.push(call('01790000100', 'ANSWERED', 1, '01958338301'));
  await engine.runSite(siteId, { force: true });
  const rq = db.prepare("SELECT * FROM sms_log WHERE caller = '01790000100' AND kind = 'received'").get();
  ok(rq && rq.status === 'queued' && rq.agent_id === A, 'রিসিভড কলে যে অফিসার ধরেছেন (A) তাঁর নামে SMS লাইনে উঠেছে');
  ok(db.prepare("SELECT agent_id FROM callers WHERE number = '01790000100'").get().agent_id === A, 'গ্রাহক এখন সেই অফিসারের নামে');
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01790000100'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  const rs = softSent.filter((x) => x.numbers === '8801790000100').pop();
  ok(rs && rs.contents.includes('Agent A') && rs.contents.includes('01711999001') && rs.contents.includes('কথা বলেছেন'), 'রিসিভড-কলের SMS-এ অফিসারের নাম আর WhatsApp নাম্বার গেছে');
  const rv = db.prepare("SELECT * FROM voice_log WHERE caller = '01790000100' AND kind = 'received'").get();
  ok(rv && rv.status === 'queued' && (time.parse(rv.due_at) - Date.now()) / 60000 > 40, 'ফলোআপ ভয়েস কল প্রায় ৪৫ মিনিট পরের জন্য লাইনে');
  db.prepare("UPDATE voice_log SET due_at = ? WHERE id = ?").run(time.minutesAgo(1), rv.id);
  let vb = voiceSent.length;
  await engine.sendQueue(siteId);
  ok(voiceSent.length === vb + 1 && voiceSent[voiceSent.length - 1].audio_id === 77, 'ফলোআপ কলে আলাদা অডিও (ID 77) বেজেছে');
  // আগে মিসড কল, পরে অফিসার B ধরলেন → মিসড কলের SMS বাদ, B-এর নামে রিসিভড SMS
  mock.rows.push(call('01790000101', 'MISSED CALL', 3), call('01790000101', 'ANSWERED', 1, '01958338302'));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01790000101'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  const m101 = db.prepare("SELECT status FROM sms_log WHERE caller = '01790000101' AND kind = 'missed'").get();
  const r101 = softSent.filter((x) => x.numbers === '8801790000101').pop();
  ok(m101 && m101.status === 'skipped' && r101 && r101.contents.includes('Agent B'), 'মিসড কলের পরে B কথা বললে মিসড SMS বাদ, B-এর তথ্যসহ রিসিভড SMS গেছে');
  ok(db.prepare("SELECT agent_id FROM callers WHERE number = '01790000101'").get().agent_id === B, 'গ্রাহক B-এর নামে চলে গেছেন');
  // পরে সেই গ্রাহক মিসড কল দিলে তাঁর অফিসারের (A) নাম্বারই যায়
  mock.rows.push(call('01790000100', 'MISSED CALL', 1));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01790000100' AND status = 'queued'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  const later = softSent.filter((x) => x.numbers === '8801790000100').pop();
  ok(later && later.contents.includes('Agent A') && later.contents.includes('দুঃখিত') === true, 'পরের মিসড কলে আগের কথা বলা অফিসার A-এর নাম্বারই গেছে');
  // কুলডাউন: ৭ দিনের মধ্যে আবার রিসিভড কলে দ্বিতীয় SMS নয়
  const before100 = softSent.filter((x) => x.numbers === '8801790000100').length;
  mock.rows.push(call('01790000100', 'ANSWERED', 1, '01958338301'));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01790000100' AND status = 'queued'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  ok(softSent.filter((x) => x.numbers === '8801790000100').length === before100, 'রিসিভড-কলের SMS-এর আলাদা কুলডাউন কাজ করছে');
  // জোড়া না লাগা লাইন
  mock.rows.push(call('01790000102', 'ANSWERED', 1, '01958338399'));
  await engine.runSite(siteId, { force: true });
  ok(!db.prepare("SELECT 1 FROM sms_log WHERE caller = '01790000102'").get(), 'অফিসার চেনা না গেলে রিসিভড SMS যায় না');
  ok(/01958338399/.test(db.prepare("SELECT message FROM events WHERE site_id = ? ORDER BY id DESC LIMIT 1").get(siteId).message), 'কোন লাইন চেনা যায়নি তা ইভেন্টে দেখায়');
  // {agent_whatsapp} না থাকলে ফোন নাম্বার
  db.prepare("UPDATE agents SET whatsapp = NULL WHERE id = ?").run(B);
  mock.rows.push(call('01790000103', 'ANSWERED', 1, '01958338302'));
  await engine.runSite(siteId, { force: true });
  db.prepare("UPDATE sms_log SET due_at = ? WHERE caller = '01790000103'").run(time.minutesAgo(1));
  await engine.sendQueue(siteId);
  ok(softSent.filter((x) => x.numbers === '8801790000103').pop().contents.includes('WhatsApp: 01711000002'), 'WhatsApp দেওয়া না থাকলে ফোন নাম্বারই WhatsApp হিসেবে বসে');
  db.prepare("UPDATE sites SET received_sms_enabled = 0, received_voice_enabled = 0 WHERE id = ?").run(siteId);

  console.log('\n১০. প্যানেল');
  const { createApp } = require('../src/server');
  const app = createApp();
  const srv = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  let cookie = '';
  const req = async (path, form) => {
    const res = await fetch(base + path, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: { cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return res;
  };
  ok((await req('/')).headers.get('location') === '/login', 'লগইন ছাড়া প্যানেলে ঢোকা যায় না');
  ok((await req('/login', { user: 'admin', password: 'wrong' })).headers.get('location') === '/login', 'ভুল পাসওয়ার্ডে লগইন হয় না');
  await req('/login', { user: 'admin', password: 'testpass' });
  const home = await (await req('/')).text();
  ok(home.includes('Test Site'), 'লগইনের পর ড্যাশবোর্ডে সাইট দেখা যাচ্ছে');
  mock.delay = 1500;
  const t0 = Date.now();
  const pollRes = await req(`/sites/${siteId}/poll`, { x: '1' });
  ok(pollRes.status === 302 && Date.now() - t0 < 1000, '"এখনই কল চেক করুন" mConnex-এর অপেক্ষা না করে সাথে সাথে ফেরে');
  ok((await (await req(`/sites/${siteId}`)).text()).includes('কল টানা চলছে'), 'সারাংশে "কল টানা চলছে" দেখাচ্ছে');
  while (engine.pollStatus(siteId).running) await new Promise((r) => setTimeout(r, 100));
  mock.delay = 0;
  for (const p of ['/voice', '/voice?status=called']) {
    ok((await req(`/sites/${siteId}${p}`)).status === 200, `পেজ খুলছে: /sites/${siteId}${p}`);
  }
  const voiceHtml = await (await req(`/sites/${siteId}/voice`)).text();
  ok(voiceHtml.includes('01780000001') && voiceHtml.includes('ধরেছে, শুনেছে'), 'ভয়েস কল ট্যাবে কল আর ফলাফল দেখা যাচ্ছে');
  const tv = await req(`/sites/${siteId}/test-voice`, { number: '01780000099' });
  ok((await (await req(tv.headers.get('location'))).text()).includes('টেস্ট ভয়েস কল পাঠানো হয়েছে'), 'প্যানেলের "টেস্ট কল করুন" কাজ করছে');
  ok((await (await req(`/sites/${siteId}/voice`)).text()).includes('টেস্ট ভয়েস কল'), 'ভয়েস কল ট্যাবেও টেস্ট কলের ঘর আছে');
  const tv2 = await req(`/sites/${siteId}/test-voice`, { number: '01780000098', from: 'voice' });
  ok(tv2.headers.get('location').endsWith('/voice') && (await (await req(tv2.headers.get('location'))).text()).includes('টেস্ট ভয়েস কল পাঠানো হয়েছে'), 'ভয়েস ট্যাব থেকে টেস্ট কল দিলে ফলাফল সেখানেই দেখায়');
  // অডিও আপলোড ও বাছাই
  const audioPage = await (await req(`/sites/${siteId}/voice-audio`)).text();
  ok(audioPage.includes('Missed call sorry') && audioPage.includes('09617510210') && audioPage.includes('ব্যবহার হচ্ছে'), 'অডিও পেজে অডিও আর Caller ID-র তালিকা, বর্তমানটা চিহ্নিত');
  const fd = new FormData();
  fd.append('name', 'মিসড কল দুঃখপ্রকাশ');
  fd.append('file', new Blob([Buffer.from('FAKE-MP3-DATA')], { type: 'audio/mpeg' }), 'sorry.mp3');
  const up = await fetch(`${base}/sites/${siteId}/voice-audio`, { method: 'POST', body: fd, headers: { cookie }, redirect: 'manual' });
  const upPage = await (await req(up.headers.get('location'))).text();
  ok(upPage.includes('আপলোড হয়েছে') && upPage.includes('অনুমোদনের অপেক্ষায়') && voiceMock.audios.length === 2, 'প্যানেল থেকে অডিও আপলোড হয়, Softcents-এ যায়, "অনুমোদনের অপেক্ষায়" দেখায়');
  const fd2 = new FormData();
  fd2.append('name', 'x');
  fd2.append('file', new Blob([Buffer.from('nope')]), 'notes.txt');
  const up2 = await fetch(`${base}/sites/${siteId}/voice-audio`, { method: 'POST', body: fd2, headers: { cookie }, redirect: 'manual' });
  ok((await (await req(up2.headers.get('location'))).text()).includes('MP3 বা WAV ফাইল বেছে নিন'), 'MP3/WAV ছাড়া অন্য ফাইল নেয় না');
  voiceMock.audios[1].approval = 'approved';
  await req(`/sites/${siteId}/voice-use`, { kind: 'audio', id: '13' });
  ok(db.prepare('SELECT voice_audio_id FROM sites WHERE id = ?').get(siteId).voice_audio_id === '13', '"এটা ব্যবহার করুন" চাপলে সেই অডিও বসে যায়');
  await req(`/sites/${siteId}/voice-use`, { kind: 'audio', id: '12' });
  const vl = await req(`/sites/${siteId}/voice-lists`, { x: '1' });
  ok((await (await req(vl.headers.get('location'))).text()).includes('09617510210'), 'প্যানেলে Caller ID ও অডিও তালিকা দেখায়');
  const sumHtml = await (await req(`/sites/${siteId}`)).text();
  ok(sumHtml.includes('আজ ভয়েস কল গেছে') && !sumHtml.includes('VTOKEN'), 'সারাংশে ভয়েস কলের হিসাব দেখায়, Token দেখায় না');
  ok(sumHtml.includes('আজ ভয়েস কলের খরচ'), 'সারাংশে আজকের ভয়েস কলের খরচ দেখায়');
  const badUp = await require('../src/voice').uploadAudio(db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId), { name: 'x', buffer: Buffer.from('x'), filename: 'x.ogg', mimetype: 'audio/ogg' });
  ok(!badUp.ok && badUp.error.includes('শুধু MP3 বা WAV') && badUp.error.includes('mp3, wav') && badUp.error.includes('2009'), 'ভুল অডিও ফরম্যাটে Softcents-এর কোড 2009 বাংলায় বোঝায়, ওদের বিস্তারিত কারণসহ');
  ok(!(await (await req(`/sites/${siteId}/settings`)).text()).includes('VTOKEN'), 'সেটিংস পেজে ভয়েস Token দেখা যায় না');
  const archHtml = await (await req(`/sites/${siteId}/calls?date=${time.daysAgo(3).slice(0, 10)}`)).text();
  ok(archHtml.includes('জমা থাকা কলের ডেটাবেস') && archHtml.includes('01790000000') && archHtml.includes('দিন অনুযায়ী'), 'মিসড কল ট্যাবে পুরনো দিনের কল আর দিন অনুযায়ী হিসাব দেখায়');
  const csvRes = await req(`/sites/${siteId}/calls.csv?view=missed`);
  const csvBuf = Buffer.from(await csvRes.arrayBuffer());
  const csv = csvBuf.toString('utf8');
  ok(/text\/csv/.test(csvRes.headers.get('content-type')) && csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf && csv.includes('তারিখ ও সময়') && csv.includes('01791000000') && !csv.includes('ANSWERED'), 'মিসড কলের CSV ডাউনলোড হয় (বাংলা শিরোনাম, শুধু মিসড কল)');
  const bfBad = await req(`/sites/${siteId}/backfill`, { from: '', to: '' });
  ok((await (await req(bfBad.headers.get('location'))).text()).includes('শুরু আর শেষের তারিখ দিন'), 'তারিখ ছাড়া পুরনো কল আনা শুরু হয় না');
  ok((await (await req(`/sites/${siteId}/sheet-guide`)).text()).includes('doPost'), 'Google Sheet সেটআপ গাইডে স্ক্রিপ্টের কোড দেখায়');
  const sheetTestRes = await req(`/sites/${siteId}/sheet-test`, { x: '1' });
  ok((await (await req(sheetTestRes.headers.get('location'))).text()).includes('সংযোগ ঠিক আছে'), 'প্যানেলের "সংযোগ টেস্ট" কাজ করছে');
  ok(!(await (await req(`/sites/${siteId}/settings`)).text()).includes('GSECRET'), 'সেটিংস পেজে Google Sheet-এর গোপন কোড দেখা যায় না');
  ok((await (await req(`/sites/${siteId}/settings`)).text()).includes(`/sites/${siteId}/sheet-guide`), 'সেটিংসের Google Sheet অংশে সেটআপ গাইডের লিংক আছে');
  const agentsHtml = await (await req(`/sites/${siteId}/agents`)).text();
  ok(agentsHtml.includes('01711999001') && agentsHtml.includes('01958338301') && agentsHtml.includes('যে লাইনগুলো কোনো এজেন্টের সাথে জোড়া নেই') && agentsHtml.includes('01958338399'), 'এজেন্ট পেজে WhatsApp, mConnex লাইন আর জোড়া না লাগা লাইন দেখায়');
  await req(`/sites/${siteId}/agents/link-line`, { line: '01958338399', agent_id: String(C) });
  ok(db.prepare('SELECT mconnex_number FROM agents WHERE id = ?').get(C).mconnex_number === '01958338399', '"জোড়া দিন" চাপলে লাইনটা অফিসারের সাথে যুক্ত হয়');
  await req(`/sites/${siteId}/agents/bulk`, { list: 'নতুন অফিসার, 01922000009, 01922000010, 01958338310\nAgent A নতুন নাম, 01711000001, 01711999002' });
  const nb = db.prepare("SELECT * FROM agents WHERE number = '01922000009'").get();
  const upA = db.prepare('SELECT * FROM agents WHERE id = ?').get(A);
  ok(nb && nb.whatsapp === '01922000010' && nb.mconnex_number === '01958338310' && upA.whatsapp === '01711999002' && upA.mconnex_number === '01958338301', 'বাল্ক ইমপোর্টে WhatsApp আর লাইন নেয়, আগের এজেন্টের তথ্য হালনাগাদ করে (দুবার যোগ করে না)');
  await req(`/sites/${siteId}/agents/${A}/edit`, { name: 'Agent A', number: '01711000001', whatsapp: 'abc', mconnex_number: '', sort_order: '1' });
  ok(db.prepare('SELECT whatsapp FROM agents WHERE id = ?').get(A).whatsapp === '01711999002', 'ভুল WhatsApp নাম্বার সেভ হয় না');
  ok((await (await req(`/sites/${siteId}/settings`)).text()).includes('রিসিভড কলের পরে গ্রাহককে SMS'), 'সেটিংসে রিসিভড কলের অংশ আছে');
  const callsHtml = await (await req(`/sites/${siteId}/calls`)).text();
  ok(callsHtml.includes('01810000001') && callsHtml.includes('মিসড কল'), 'মিসড কল ট্যাবে আজকের মিসড কলের নাম্বার দেখা যাচ্ছে');
  for (const p of ['', '/calls?view=all', '/calls?view=answered&q=0181', '/agents', '/callers', '/sms', '/sms?status=sent', '/events', '/settings']) {
    const r = await req(`/sites/${siteId}${p}`);
    ok(r.status === 200, `পেজ খুলছে: /sites/${siteId}${p}`);
  }
  await req(`/sites/${siteId}/agents/bulk`, { list: 'রহিম, 01911000001\nকরিম\t01911000002\nভুল লাইন' });
  ok(db.prepare("SELECT COUNT(*) c FROM agents WHERE number LIKE '0191100000%'").get().c === 2, 'একসাথে অনেক এজেন্ট যোগ হচ্ছে, ভুল লাইন বাদ');
  await req(
    `/sites/${siteId}/settings`,
    new URLSearchParams([['name', 'Coastal'], ['cooldown_days', '5'], ['mconnex_password', ''], ['enabled', '0'], ['enabled', '1'], ['dry_run', '0'], ['quiet_start', '22:00'], ['quiet_end', '08:00']])
  );
  const st = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  ok(st.name === 'Coastal' && st.cooldown_days === 5 && st.enabled === 1, 'সেটিংস সেভ হচ্ছে');
  ok(st.mconnex_password === 'secret', 'পাসওয়ার্ডের ঘর খালি রাখলে আগের পাসওয়ার্ড থাকছে');
  const settingsHtml = await (await req(`/sites/${siteId}/settings`)).text();
  ok(!/value="(secret|KEY)"/.test(settingsHtml) && !settingsHtml.includes('CSECRET'), 'সেটিংস পেজে পাসওয়ার্ড, API Key বা Client Secret দেখা যায় না');
  ok(/<option value="softcents" selected>/.test(settingsHtml), 'সেটিংসে SMS কোম্পানি বাছাইয়ের ঘরে Softcents বেছে রাখা আছে');
  await req(`/sites/${siteId}/settings`, new URLSearchParams([['sms_provider', 'hacked'], ['sms_client_secret', '']]));
  ok(db.prepare('SELECT sms_provider, sms_client_secret FROM sites WHERE id = ?').get(siteId).sms_provider === 'softcents', 'তালিকার বাইরের কোম্পানি সেভ হয় না');
  await req(`/sites/${siteId}/settings`, new URLSearchParams([['sms_api_url', 'javascript:alert(1)']]));
  ok(db.prepare('SELECT sms_api_url FROM sites WHERE id = ?').get(siteId).sms_api_url === '', 'ভুল ধরনের API লিংক সেভ হয় না');
  await req(`/sites/${siteId}/settings`, new URLSearchParams([['sms_api_url', ' https://sms.example.com/api/v2 ']]));
  ok(db.prepare('SELECT sms_api_url FROM sites WHERE id = ?').get(siteId).sms_api_url === 'https://sms.example.com/api/v2', 'প্যানেল থেকে নতুন API ঠিকানা সেভ হয়');
  ok((await (await req(`/sites/${siteId}`)).text()).includes('https://sms.example.com/api/v2/send-sms'), 'সারাংশে বর্তমান API ঠিকানা দেখায়');
  await req(`/sites/${siteId}/settings`, new URLSearchParams([['sms_api_url', '']]));
  const balRes = await req(`/sites/${siteId}/sms-balance`, { x: '1' });
  const afterBal = await (await req(balRes.headers.get('location'))).text();
  ok(afterBal.includes('1250.5 BDT'), 'প্যানেলের "SMS ব্যালেন্স দেখুন" বোতাম কাজ করছে');
  const xss = await req('/sites', { name: '<script>x</script>' });
  const page = await (await req(xss.headers.get('location').replace('/settings', ''))).text();
  ok(!page.includes('<script>x</script>'), 'নামের ভেতরের কোড নিরাপদভাবে দেখানো হচ্ছে');

  console.log('\n১১. অন্য CRM-এর জন্য API');
  {
    const apiMod = require('../src/api');
    const get = async (path, key) => {
      const r = await fetch(`${base}/api/v1${path}`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
      return { status: r.status, body: await r.json() };
    };
    ok((await get('/calls')).status === 401 && (await get('/calls', 'x'.repeat(40))).status === 401, 'Key ছাড়া বা ভুল Key-তে API ডেটা দেয় না (401)');
    const gen = await req(`/sites/${siteId}/api-key`, {});
    const guide = await (await req(gen.headers.get('location'))).text();
    const key = db.prepare('SELECT api_key FROM sites WHERE id = ?').get(siteId).api_key;
    ok(key.length >= 40 && guide.includes(key) && !(await (await req(`/sites/${siteId}/api-guide`)).text()).includes(key), 'প্যানেল থেকে API Key বানানো যায়; Key একবারই দেখায়, পরে আর দেখায় না');
    ok(!(await (await req(`/sites/${siteId}/settings`)).text()).includes(key), 'সেটিংস পেজে API Key দেখা যায় না');
    const totalCalls = db.prepare('SELECT COUNT(*) c FROM calls WHERE site_id = ?').get(siteId).c;
    let after = 0;
    const seen = new Map();
    let pages = 0;
    for (;;) {
      const r = await get(`/calls?after=${after}&limit=50`, key);
      if (r.status !== 200) break;
      r.body.rows.forEach((x) => seen.set(x.id, x));
      after = r.body.next;
      pages++;
      if (!r.body.more) break;
    }
    ok(seen.size === totalCalls && pages > 1, `after/next দিয়ে পাতায় পাতায় সব ${totalCalls}টি কল পাওয়া গেছে (${pages} পাতা)`);
    ok((await get(`/calls?after=${after}`, key)).body.rows.length === 0, 'সব নেওয়ার পরে আবার ডাকলে নতুন কিছু না থাকলে খালি আসে');
    const one = [...seen.values()].find((x) => x.status === 'missed' && x.officer);
    const ansRow = [...seen.values()].find((x) => x.status === 'answered' && x.officer);
    ok(one && /^01\d{9}$/.test(one.caller) && one.officer.name && one.officer.number && one.officer.whatsapp && 'talk_seconds' in one, 'মিসড কলের সারিতে কলার, সময় আর যে অফিসার দেওয়া হয়েছে তাঁর নাম-নাম্বার-WhatsApp আছে');
    ok(!!ansRow, 'রিসিভড কলের সারিতে যে অফিসার ধরেছেন তাঁর তথ্য আছে');
    // নতুন কল এলে শুধু সেটাই আসে; মিসড → রিসিভ হলে একই id আবার আসে
    const live = call('01780000501', 'MISSED CALL', 3);
    mock.rows.push(live);
    await engine.runSite(siteId, { force: true });
    const n1 = await get(`/calls?after=${after}`, key);
    ok(n1.body.rows.some((x) => x.id === live.linkedId && x.status === 'missed'), 'নতুন কল এলে পরের ডাকে সেটা আসে');
    after = n1.body.next;
    Object.assign(live, { status: 'ANSWERED', answeredDuration: 40 });
    await engine.runSite(siteId, { force: true });
    const n2 = await get(`/calls?after=${after}`, key);
    ok(n2.body.rows.some((x) => x.id === live.linkedId && x.status === 'answered' && x.talk_seconds === 40), 'কল পরে রিসিভ হয়ে গেলে একই id হালনাগাদ হয়ে আবার আসে');
    const smsFeed = await get('/sms?after=0&limit=1000', key);
    const voiceFeed = await get('/voice?after=0&limit=1000', key);
    ok(smsFeed.body.rows.length === db.prepare('SELECT COUNT(*) c FROM sms_log WHERE site_id = ?').get(siteId).c && smsFeed.body.rows.some((x) => x.status === 'sent' && x.message && x.officer), 'SMS লগ পাওয়া যায় (অবস্থা, লেখা, অফিসারসহ)');
    ok(voiceFeed.body.rows.length === db.prepare('SELECT COUNT(*) c FROM voice_log WHERE site_id = ?').get(siteId).c, 'ভয়েস কলের লগ পাওয়া যায়');
    const prof = await get(`/callers/${one.caller}`, key);
    ok(prof.status === 200 && prof.body.caller.officer && prof.body.calls.length >= 1 && (await get('/callers/01999999999', key)).status === 404, 'একজন কলারের সব তথ্য এক ডাকে পাওয়া যায়; অচেনা নাম্বারে 404');
    ok((await get('/officers', key)).body.rows.length === db.prepare('SELECT COUNT(*) c FROM agents WHERE site_id = ?').get(siteId).c, 'অফিসারদের তালিকা পাওয়া যায়');
    const other = db.prepare("SELECT id FROM sites WHERE id != ? LIMIT 1").get(siteId);
    ok(!other || !(await get('/calls?after=0&limit=1000', key)).body.rows.some((x) => db.prepare('SELECT 1 FROM calls WHERE linked_id = ? AND site_id = ?').get(x.id, other.id)), 'এক সাইটের Key দিয়ে অন্য সাইটের ডেটা আসে না');
    // Webhook
    const hook = { posts: [], fail: false };
    const hookSrv = await listen((rq, rs) => {
      let b = '';
      rq.on('data', (c) => (b += c));
      rq.on('end', () => {
        if (hook.fail) return rs.writeHead(500).end('no');
        hook.posts.push({ auth: rq.headers.authorization, body: JSON.parse(b) });
        rs.writeHead(200).end('ok');
      });
    });
    db.prepare('UPDATE sites SET push_url = ? WHERE id = ?').run(`http://127.0.0.1:${hookSrv.address().port}/hook`, siteId);
    hook.fail = true;
    const bad = await apiMod.pushSite(siteId);
    ok(bad.error && apiMod.pushPending(siteId) > 0 && db.prepare("SELECT COUNT(*) c FROM events WHERE message LIKE 'CRM-এ ডেটা পাঠানো যায়নি%'").get().c === 1, 'CRM উত্তর না দিলে সারিগুলো জমা থাকে, ইভেন্টে লেখা হয়');
    await apiMod.pushSite(siteId);
    ok(db.prepare("SELECT COUNT(*) c FROM events WHERE message LIKE 'CRM-এ ডেটা পাঠানো যায়নি%'").get().c === 1, 'একই ত্রুটি বারবার ইভেন্টে লেখা হয় না');
    hook.fail = false;
    const good = await apiMod.pushSite(siteId);
    const pushedCalls = new Set(hook.posts.filter((x) => x.body.type === 'calls').flatMap((x) => x.body.rows.map((y) => y.id)));
    ok(good.ok && pushedCalls.size === db.prepare('SELECT COUNT(*) c FROM calls WHERE site_id = ?').get(siteId).c && apiMod.pushPending(siteId) === 0, `CRM ফিরে এলে জমে থাকা সব সারি চলে গেছে (${pushedCalls.size}টি কল)`);
    ok(hook.posts.every((x) => x.auth === `Bearer ${key}`) && hook.posts.some((x) => x.body.type === 'sms') && hook.posts.some((x) => x.body.type === 'voice'), 'Webhook-এ API Key যায় (CRM যাচাই করতে পারে); কল, SMS, ভয়েস তিন ধরনই যায়');
    hook.posts.length = 0;
    await apiMod.pushSite(siteId);
    ok(hook.posts.length === 0, 'নতুন কিছু না থাকলে CRM-এ কিছু পাঠানো হয় না');
    mock.rows.push(call('01780000502', 'MISSED CALL', 3));
    await engine.runSite(siteId, { force: true });
    await apiMod.pushSite(siteId);
    ok(hook.posts.some((x) => x.body.type === 'calls' && x.body.rows.length === 1 && x.body.rows[0].caller === '01780000502'), 'নতুন কল এলে শুধু সেটাই CRM-এ যায়');
    db.prepare('UPDATE sites SET api_enabled = 0 WHERE id = ?').run(siteId);
    ok((await get('/calls', key)).status === 401, 'API বন্ধ করলে Key আর কাজ করে না');
    db.prepare("UPDATE sites SET push_url = '' WHERE id = ?").run(siteId);
    hookSrv.close();
  }

  console.log('\n১২. অ্যাডমিন পাসওয়ার্ড বদলানো');
  {
    const loc = async (path, form) => (await req(path, form)).headers.get('location');
    ok((await (await req('/')).text()).includes('href="/password"'), 'উপরের বারে "পাসওয়ার্ড" লিংক আছে');
    ok((await loc('/password', { current: 'wrong', next: 'newpass123', again: 'newpass123' })) === '/password', 'এখনকার পাসওয়ার্ড ভুল হলে বদলায় না');
    ok((await loc('/password', { current: 'testpass', next: 'short', again: 'short' })) === '/password', '৮ অক্ষরের কম নতুন পাসওয়ার্ড নেয় না');
    ok((await loc('/password', { current: 'testpass', next: 'newpass123', again: 'newpass124' })) === '/password', 'দুই ঘরে আলাদা লিখলে বদলায় না');
    // আরেকটা ব্রাউজারে লগইন
    const other = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'user=admin&password=testpass' });
    const otherCookie = other.headers.get('set-cookie').split(';')[0];
    const otherGet = () => fetch(base + '/', { redirect: 'manual', headers: { cookie: otherCookie } });
    ok((await otherGet()).status === 200, '(আরেকটা ব্রাউজারে লগইন করা আছে)');
    ok((await loc('/password', { current: 'testpass', next: 'newpass123', again: 'newpass123' })) === '/', 'সঠিক তথ্য দিলে পাসওয়ার্ড বদলায়');
    ok((await req('/')).status === 200, 'যে ব্রাউজার থেকে বদলানো হলো সেটা লগইনই থাকে');
    ok((await otherGet()).headers.get('location') === '/login', 'অন্য ব্রাউজারের লগইন বন্ধ হয়ে গেছে');
    const stored = db.prepare("SELECT value FROM app_settings WHERE key = 'admin_password'").get().value;
    ok(stored.startsWith('scrypt:') && !stored.includes('newpass123'), 'ডেটাবেসে আসল পাসওয়ার্ড নয়, শুধু হ্যাশ রাখা হয়');
    const tryLogin = async (pw) => (await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `user=admin&password=${pw}` })).headers.get('location');
    ok((await tryLogin('testpass')) === '/login' && (await tryLogin('newpass123')) === '/', 'পুরনো পাসওয়ার্ডে আর ঢোকা যায় না, নতুনটায় যায়');
    db.prepare("DELETE FROM app_settings WHERE key = 'admin_password'").run();
    ok((await tryLogin('testpass')) === '/', 'রিসেট করলে আবার .env-এর পাসওয়ার্ড কাজ করে');
  }

  srv.close();
  mconnexSrv.close();
  smsSrv.close();
  softSrv.close();
  voiceSrv.close();
  gsSrv.close();
  console.log(`\nসব ${pass}টি টেস্ট পাস ✅`);
}

main().catch((e) => {
  console.error('\n❌ টেস্ট ব্যর্থ:', e.message);
  process.exit(1);
});
