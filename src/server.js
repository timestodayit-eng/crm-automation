require('dotenv').config();
// কিছু VPS-এ IPv6 ঠিকমতো কাজ করে না, তখন সংযোগ ঝুলে থাকে — আগে IPv4 চেষ্টা করা
require('dns').setDefaultResultOrder('ipv4first');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const dbm = require('./db');
const engine = require('./engine');
const mconnex = require('./mconnex');
const sms = require('./sms');
const voice = require('./voice');
const backfill = require('./backfill');
const api = require('./api');
const sheet = require('./sheet');
const fs = require('fs');
const multer = require('multer');
const path = require('path');
const time = require('./time');
const { esc, layout, siteTabs, statusPill, settingField } = require('./views');

function createApp() {
  const db = dbm.get();
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // অন্য CRM-এর জন্য API — লগইন লাগে না, API Key লাগে
  app.use('/api/v1', api.router());
  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  app.use(
    session({
      secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'strict', secure: process.env.COOKIE_SECURE === 'true', maxAge: 12 * 3600 * 1000 },
    })
  );

  // অন্য সাইট থেকে ফর্ম জমা ঠেকানো
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.headers.origin) {
      try {
        if (new URL(req.headers.origin).host !== req.headers.host) return res.status(403).send('Forbidden');
      } catch {
        return res.status(403).send('Forbidden');
      }
    }
    next();
  });

  const render = (req, res, title, body, status = 200) => {
    const flash = req.session.flash;
    delete req.session.flash;
    res.status(status).send(layout({ title, body, flash, user: req.session.user }));
  };
  const flash = (req, type, text) => (req.session.flash = { type, text });

  // ---------- লগইন ----------
  const attempts = new Map();
  app.get('/login', (req, res) => {
    render(req, res, 'লগইন', `<div class="login card"><h2>প্যানেলে লগইন</h2>
<form method="post" action="/login"><label class="f"><span>ইউজারনেম</span><input type="text" name="user" autofocus></label>
<label class="f"><span>পাসওয়ার্ড</span><input type="password" name="password"></label><button class="btn">লগইন</button></form></div>`);
  });
  // অ্যাডমিন পাসওয়ার্ড: প্যানেল থেকে বদলালে তার হ্যাশ ডেটাবেসে থাকে আর সেটাই চলে; না বদলালে .env-এর ADMIN_PASSWORD
  const same = (x, y) => {
    const bx = Buffer.from(String(x));
    const by = Buffer.from(String(y));
    return bx.length === by.length && crypto.timingSafeEqual(bx, by);
  };
  const storedHash = () => (db.prepare("SELECT value FROM app_settings WHERE key = 'admin_password'").get() || {}).value || '';
  const hasPassword = () => !!(storedHash() || process.env.ADMIN_PASSWORD);
  const hashPassword = (pw) => {
    const salt = crypto.randomBytes(16);
    return `scrypt:${salt.toString('hex')}:${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
  };
  function checkPassword(pw) {
    const h = storedHash();
    if (!h) return !!process.env.ADMIN_PASSWORD && same(pw, process.env.ADMIN_PASSWORD);
    const [, salt, hash] = h.split(':');
    const want = Buffer.from(hash || '', 'hex');
    const got = crypto.scryptSync(String(pw || ''), Buffer.from(salt || '', 'hex'), 32);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }

  app.post('/login', (req, res) => {
    const ip = req.ip;
    const a = attempts.get(ip) || { n: 0, until: 0 };
    if (a.until > Date.now()) {
      flash(req, 'err', 'অনেকবার ভুল হয়েছে, ১৫ মিনিট পরে চেষ্টা করুন');
      return res.redirect('/login');
    }
    const okUser = process.env.ADMIN_USER || 'admin';
    const okPass = hasPassword();
    if (okPass && same(req.body.user, okUser) && checkPassword(req.body.password)) {
      attempts.delete(ip);
      return req.session.regenerate(() => {
        req.session.user = okUser;
        res.redirect('/');
      });
    }
    a.n++;
    if (a.n >= 5) Object.assign(a, { n: 0, until: Date.now() + 15 * 60 * 1000 });
    attempts.set(ip, a);
    flash(req, 'err', okPass ? 'ইউজারনেম বা পাসওয়ার্ড ভুল' : '.env ফাইলে ADMIN_PASSWORD দেওয়া নেই');
    res.redirect('/login');
  });
  app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

  app.use((req, res, next) => (req.session.user ? next() : res.redirect('/login')));

  // ---------- পাসওয়ার্ড বদলানো ----------
  app.get('/password', (req, res) => {
    render(
      req,
      res,
      'পাসওয়ার্ড বদলান',
      `<div class="card" style="max-width:420px;margin:0 auto"><h1 style="font-size:20px">পাসওয়ার্ড বদলান</h1>
<form method="post" action="/password">
<label class="f"><span>এখনকার পাসওয়ার্ড</span><input type="password" name="current" autocomplete="current-password" required></label>
<label class="f"><span>নতুন পাসওয়ার্ড</span><input type="password" name="next" autocomplete="new-password" minlength="8" required><div class="help">কমপক্ষে ৮ অক্ষর</div></label>
<label class="f"><span>নতুন পাসওয়ার্ড আবার লিখুন</span><input type="password" name="again" autocomplete="new-password" minlength="8" required></label>
<div class="row"><button class="btn">পাসওয়ার্ড বদলান</button><a class="btn ghost" href="/">ফিরে যান</a></div></form></div>`
    );
  });
  const pwAttempts = new Map();
  app.post('/password', (req, res) => {
    const a = pwAttempts.get(req.ip) || { n: 0, until: 0 };
    const fail = (msg) => {
      flash(req, 'err', msg);
      res.redirect('/password');
    };
    if (a.until > Date.now()) return fail('অনেকবার ভুল হয়েছে, ১৫ মিনিট পরে চেষ্টা করুন');
    const { current = '', next = '', again = '' } = req.body;
    if (!checkPassword(current)) {
      a.n++;
      if (a.n >= 5) Object.assign(a, { n: 0, until: Date.now() + 15 * 60 * 1000 });
      pwAttempts.set(req.ip, a);
      return fail('এখনকার পাসওয়ার্ড ভুল');
    }
    pwAttempts.delete(req.ip);
    if (String(next).length < 8) return fail('নতুন পাসওয়ার্ড কমপক্ষে ৮ অক্ষরের হতে হবে');
    if (String(next).length > 200) return fail('নতুন পাসওয়ার্ড খুব লম্বা');
    if (next !== again) return fail('নতুন পাসওয়ার্ড দুই ঘরে এক হয়নি');
    if (next === current) return fail('নতুন পাসওয়ার্ড আগেরটার মতোই — অন্য একটা দিন');
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('admin_password', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(hashPassword(next));
    // অন্য সব জায়গার লগইন বন্ধ — শুধু এই ব্রাউজারটা লগইন থাকে
    const mine = req.sessionID;
    req.sessionStore.all((err, all) => {
      for (const sid of Object.keys(all || {})) if (sid !== mine) req.sessionStore.destroy(sid, () => {});
      flash(req, 'ok', 'পাসওয়ার্ড বদলানো হয়েছে। অন্য সব জায়গার লগইন বন্ধ করা হয়েছে — এখন থেকে নতুন পাসওয়ার্ড দিয়ে ঢুকতে হবে।');
      res.redirect('/');
    });
  });

  // ---------- সাহায্যকারী ----------
  const today = () => time.now().slice(0, 10) + ' 00:00:00';
  function siteStats(siteId) {
    const one = (sql, ...p) => db.prepare(sql).get(siteId, ...p).c;
    return {
      missedToday: one("SELECT COUNT(*) c FROM calls WHERE site_id = ? AND UPPER(status) = 'MISSED CALL' AND call_date >= ?", today()),
      sentToday: one("SELECT COUNT(*) c FROM sms_log WHERE site_id = ? AND status = 'sent' AND sent_at >= ?", today()),
      dryToday: one("SELECT COUNT(*) c FROM sms_log WHERE site_id = ? AND status = 'dry_run' AND sent_at >= ?", today()),
      failedToday: one("SELECT COUNT(*) c FROM sms_log WHERE site_id = ? AND status = 'failed' AND sent_at >= ?", today()),
      queued: one("SELECT COUNT(*) c FROM sms_log WHERE site_id = ? AND status = 'queued'"),
      activeAgents: one('SELECT COUNT(*) c FROM agents WHERE site_id = ? AND active = 1'),
      totalAgents: one('SELECT COUNT(*) c FROM agents WHERE site_id = ?'),
      callers: one('SELECT COUNT(*) c FROM callers WHERE site_id = ?'),
      voiceToday: one("SELECT COUNT(*) c FROM voice_log WHERE site_id = ? AND status = 'called' AND sent_at >= ?", today()),
      voiceDryToday: one("SELECT COUNT(*) c FROM voice_log WHERE site_id = ? AND status = 'dry_run' AND sent_at >= ?", today()),
      voiceQueued: one("SELECT COUNT(*) c FROM voice_log WHERE site_id = ? AND status = 'queued'"),
      voiceAnsweredToday: one("SELECT COUNT(*) c FROM voice_log WHERE site_id = ? AND call_status = 'completed' AND sent_at >= ?", today()),
      voiceCostToday: one("SELECT ROUND(COALESCE(SUM(CAST(cost AS REAL)), 0), 2) c FROM voice_log WHERE site_id = ? AND status = 'called' AND sent_at >= ?", today()),
    };
  }
  function pollingNote(siteId) {
    const p = engine.pollStatus(siteId);
    if (!p.running) return '';
    const min = Math.floor((Date.now() - p.since) / 60000);
    return `<div class="warn">এখন mConnex থেকে কল টানা চলছে (${min ? `${min} মিনিট ধরে` : 'এইমাত্র শুরু'})। শেষ হলে নিচের অবস্থা বদলাবে — পেজটা রিফ্রেশ করুন।</div>`;
  }
  function coverageBox(s) {
    const j = engine.jobStats(s.id);
    const delay = engine.arrivalDelay(s.id);
    const lines = [];
    if (j.running) {
      const min = Math.floor((Date.now() - j.running.since) / 60000);
      lines.push(`এখন আনা হচ্ছে: ${esc(j.running.job.start_at.slice(5, 16))}–${esc(j.running.job.end_at.slice(11, 16))}${j.running.job.record_only ? ' (পুরনো কল)' : ''} — ${min ? `${min} মিনিট ধরে` : 'এইমাত্র শুরু'}`);
    }
    if (j.neverFetched.c) lines.push(`<b style="color:var(--amber)">${j.neverFetched.c}টি সময়ের অংশ এখনো একবারও আনা হয়নি</b> (সবচেয়ে পুরনো ${esc(String(j.neverFetched.oldest).slice(5, 16))}) — একে একে আসছে`);
    lines.push(`এখনই করার: ${j.dueNow}টি · পরে আবার দেখার জন্য অপেক্ষায়: ${j.waiting}টি${j.avgSeconds ? ` · প্রতিটা অংশে গড়ে ${Math.max(1, Math.round(j.avgSeconds / 60))} মিনিট লাগছে` : ''}`);
    if (j.failing) lines.push(`<span style="color:var(--red)">${j.failing}টি অংশ ব্যর্থ হয়েছে — নিজে থেকে পরে আবার চেষ্টা হবে</span>`);
    if (j.gaveUp) lines.push(`<span style="color:var(--red)">${j.gaveUp}টি অংশ ৩ দিনেও আনা যায়নি (শেষ ৭ দিনে) — ইভেন্ট ট্যাবে বিস্তারিত</span>`);
    lines.push(`শেষ ২৪ ঘণ্টায় পিছনের চেকে বাদ পড়া/দেরিতে ওঠা <b>${j.found24h}</b>টি কল ধরা পড়েছে`);
    if (delay) lines.push(`কল আমাদের কাছে পৌঁছাতে দেরি (শেষ ২৪ ঘণ্টা, ${delay.n}টি কল): অর্ধেক ${delay.p50} মিনিটের মধ্যে, ৯০% ${delay.p90} মিনিটের মধ্যে, সবচেয়ে দেরি ${delay.max} মিনিট`);
    return `<div class="sep"><b>পিছনের চেক</b> <span class="help">(ফাঁক পূরণ আর দেরিতে ওঠা কল ধরা)</span><div class="help" style="line-height:1.8">${lines.join('<br>')}</div></div>`;
  }
  function loadSite(req, res, next) {
    const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(Number(req.params.id));
    if (!site) return res.redirect('/');
    req.site = site;
    next();
  }
  const back = (req, res, path) => res.redirect(`/sites/${req.site.id}${path || ''}`);

  // ---------- সব সাইট ----------
  app.get('/', (req, res) => {
    const sites = db.prepare('SELECT * FROM sites ORDER BY id').all();
    const cards = sites
      .map((s) => {
        const st = siteStats(s.id);
        const err = String(s.last_poll_status || '').startsWith('ত্রুটি');
        return `<div class="card site-card"><h2><a href="/sites/${s.id}">${esc(s.name)}</a>
${s.enabled ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}${s.dry_run ? '<span class="pill blue">টেস্ট মোড</span>' : ''}${s.voice_enabled ? '<span class="pill amber">ভয়েস কল</span>' : ''}</h2>
<div class="grid" style="grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:10px">
<div><b>${st.missedToday}</b><br><small class="muted">আজ মিসড কল</small></div>
<div><b>${s.dry_run ? st.dryToday : st.sentToday}</b><br><small class="muted">${s.dry_run ? 'আজ টেস্ট SMS' : 'আজ SMS গেছে'}</small></div>
<div><b>${st.activeAgents}/${st.totalAgents}</b><br><small class="muted">সক্রিয় এজেন্ট</small></div></div>
${engine.pollStatus(s.id).running ? '<div class="help" style="color:var(--amber)">এখন কল টানা চলছে…</div>' : ''}
<div class="help ${err ? '' : 'muted'}" style="${err ? 'color:var(--red)' : ''}">শেষ চেক: ${esc(s.last_poll_at || 'এখনো হয়নি')}${s.last_poll_status ? ' — ' + esc(s.last_poll_status) : ''}</div></div>`;
      })
      .join('');
    render(req, res, 'সব সাইট', `<h1>সব সাইট</h1><p class="sub">প্রতিটা সাইট আলাদা mConnex হটলাইন, আলাদা এজেন্ট আর আলাদা SMS নিয়ে চলে।</p>
<div class="sites">${cards || '<div class="card muted">এখনো কোনো সাইট নেই। নিচে প্রথম সাইটটা যোগ করুন।</div>'}</div>
<div class="card" style="max-width:520px"><h2>নতুন সাইট যোগ করুন</h2><form method="post" action="/sites" class="row">
<input type="text" name="name" placeholder="যেমন: Coastal Manpower" required style="flex:1"><button class="btn">যোগ করুন</button></form></div>`);
  });

  app.post('/sites', (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 80);
    if (!name) return res.redirect('/');
    const info = db.prepare('INSERT INTO sites (name, created_at) VALUES (?, ?)').run(name, time.now());
    flash(req, 'ok', 'সাইট যোগ হয়েছে। এবার mConnex লগইন, হটলাইন আর SMS-এর তথ্য দিন।');
    res.redirect(`/sites/${info.lastInsertRowid}/settings`);
  });

  // ---------- সারাংশ ----------
  app.get('/sites/:id', loadSite, (req, res) => {
    const s = req.site;
    const st = siteStats(s.id);
    const recent = db.prepare('SELECT * FROM sms_log WHERE site_id = ? ORDER BY id DESC LIMIT 10').all(s.id);
    const missing = [];
    if (!s.mconnex_login || !s.mconnex_password) missing.push('mConnex লগইন');
    const smsMissing = sms.missingConfig(s);
    if (smsMissing) missing.push(smsMissing);
    const voiceMissing = s.voice_enabled ? voice.missingConfig(s) : null;
    if (voiceMissing) missing.push(voiceMissing);
    if (!st.activeAgents) missing.push('অন্তত একজন সক্রিয় এজেন্ট');
    if (!s.hotlines) missing.push('হটলাইন নাম্বার (না দিলে সব নাম্বারের মিসড কল ধরবে)');
    const body = `${siteTabs(s, '')}
${missing.length ? `<div class="warn">বাকি আছে: ${missing.map(esc).join(', ')}</div>` : ''}
${s.dry_run && s.enabled ? `<div class="warn">টেস্ট মোড চালু — SMS${s.voice_enabled ? ' বা ভয়েস কল' : ''} আসলে যাচ্ছে না, শুধু লগে দেখাচ্ছে কাকে কী যেত। সব ঠিক দেখলে সেটিংস থেকে টেস্ট মোড বন্ধ করুন।</div>` : ''}
<div class="grid" style="margin-bottom:18px">
<div class="stat"><b>${st.missedToday}</b><small>আজ মিসড কল</small></div>
<div class="stat"><b>${st.sentToday}</b><small>আজ SMS গেছে</small></div>
<div class="stat"><b>${st.dryToday}</b><small>আজ টেস্ট SMS</small></div>
<div class="stat"><b>${st.queued}</b><small>লাইনে আছে</small></div>
<div class="stat"><b>${st.failedToday}</b><small>আজ ব্যর্থ</small></div>
<div class="stat"><b>${st.callers}</b><small>মোট কলার</small></div>
${s.voice_enabled ? `<div class="stat"><b>${s.dry_run ? st.voiceDryToday : st.voiceToday}</b><small>${s.dry_run ? 'আজ টেস্ট ভয়েস কল' : 'আজ ভয়েস কল গেছে'}</small></div>
<div class="stat"><b>${st.voiceAnsweredToday}</b><small>আজ ভয়েস কল ধরেছে</small></div>
${st.voiceCostToday ? `<div class="stat"><b>${st.voiceCostToday}</b><small>আজ ভয়েস কলের খরচ (টাকা)</small></div>` : ''}
<div class="stat"><b>${st.voiceQueued}</b><small>ভয়েস কল লাইনে</small></div>` : ''}</div>
<div class="card"><h2>অবস্থা</h2>${pollingNote(s.id)}<p>শেষ চেক: <b>${esc(s.last_poll_at || 'এখনো হয়নি')}</b><br><span class="muted">${esc(s.last_poll_status || '')}</span>
${s.enabled && s.next_poll_at ? `<br><span class="muted">পরের চেক: ${esc(s.next_poll_at.slice(11, 16))}-এর পরে</span>` : ''}</p>
${coverageBox(s)}
<div class="row"><form method="post" action="/sites/${s.id}/poll"><button class="btn">এখনই কল চেক করুন</button></form>
<form method="post" action="/sites/${s.id}/test-login"><button class="btn ghost">mConnex লগইন টেস্ট</button></form></div></div>
<div class="card"><h2>টেস্ট SMS পাঠান</h2><p class="help">SMS কোম্পানি: <b>${esc(sms.providerOf(s).label)}</b> · API: <code>${esc(sms.providerOf(s).sendUrl(s))}</code>। এটা টেস্ট মোড চালু থাকলেও আসল SMS পাঠায় — নিজের নাম্বার দিয়ে দেখুন লেখাটা কেমন যায়।</p>
<div class="row"><form method="post" action="/sites/${s.id}/test-sms" class="row"><input type="text" name="number" placeholder="01XXXXXXXXX" style="max-width:220px" required><button class="btn ghost">পাঠান</button></form>
<form method="post" action="/sites/${s.id}/sms-balance"><button class="btn ghost">SMS ব্যালেন্স দেখুন</button></form></div></div>
<div class="card"><h2>ভয়েস কল ${s.voice_enabled ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}</h2>
<p class="help">API: <code>${esc(voice.baseUrl(s))}/calls</code> · Caller ID: <b>${esc(s.voice_caller_id || '—')}</b> · অডিও ID: <b>${esc(s.voice_audio_id || '—')}</b>। টেস্ট কল টেস্ট মোড চালু থাকলেও আসল কল করে।${s.voice_enabled ? '' : ' চালু করতে সেটিংস → ভয়েস কল।'}</p>
<div class="row"><form method="post" action="/sites/${s.id}/test-voice" class="row"><input type="text" name="number" placeholder="01XXXXXXXXX" style="max-width:220px" required><button class="btn ghost">টেস্ট কল করুন</button></form>
<form method="post" action="/sites/${s.id}/voice-balance"><button class="btn ghost">ভয়েস ব্যালেন্স</button></form>
<a class="btn" href="/sites/${s.id}/voice-audio">অডিও আপলোড ও বাছাই</a></div></div>
<div class="card"><h2>Google Sheet ব্যাকআপ ${s.sheet_enabled ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}</h2>
<p class="help">সব ডেটা সার্ভারের ডেটাবেসে থাকে; চালু থাকলে প্রায় ৫ মিনিট পর পর তার কপি Google Sheet-এ যায় (কল, SMS, ভয়েস কল — আলাদা ট্যাবে)।${s.sheet_enabled ? '' : ` <a href="/sites/${s.id}/sheet-guide">সেটআপ গাইড →</a>`}</p>
${s.sheet_last_sync ? `<p>শেষ সিঙ্ক: <b>${esc(s.sheet_last_sync)}</b><br><span class="${String(s.sheet_last_status).startsWith('ত্রুটি') ? '' : 'muted'}" style="${String(s.sheet_last_status).startsWith('ত্রুটি') ? 'color:var(--red)' : ''}">${esc(s.sheet_last_status || '')}</span></p>` : ''}
${s.sheet_webhook_url ? `<p class="help">এখনো পাঠানো বাকি: <b>${sheet.pending(s.id)}</b>টি সারি</p>` : ''}
<div class="row"><form method="post" action="/sites/${s.id}/sheet-test"><button class="btn ghost">সংযোগ টেস্ট</button></form>
<form method="post" action="/sites/${s.id}/sheet-sync"><button class="btn ghost">এখনই সিঙ্ক করুন</button></form>
<a class="btn ghost" href="/sites/${s.id}/sheet-guide">সেটআপ গাইড</a></div></div>
<div class="card"><h2>অন্য CRM-এ ডেটা ${s.api_enabled ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}</h2>
<p class="help">API Key দিয়ে অন্য CRM এই সাইটের কল, SMS আর ভয়েস কলের তথ্য নিতে পারে; ঠিকানা দিলে নতুন তথ্য এলেই প্রায় ১০ সেকেন্ডের মধ্যে সেখানে পাঠানো হয়।</p>
${s.push_url && s.push_last_at ? `<p>শেষ পাঠানো: <b>${esc(s.push_last_at)}</b><br><span class="${String(s.push_last_status).startsWith('ত্রুটি') ? '' : 'muted'}" style="${String(s.push_last_status).startsWith('ত্রুটি') ? 'color:var(--red)' : ''}">${esc(s.push_last_status)}</span></p>` : ''}
${s.push_url ? `<p class="help">এখনো পাঠানো বাকি: <b>${api.pushPending(s.id)}</b>টি সারি</p>` : ''}
<a class="btn ghost" href="/sites/${s.id}/api-guide">API গাইড ও Key</a></div>
<div class="card"><h2>সাম্প্রতিক SMS</h2>${smsTable(recent)}<p><a href="/sites/${s.id}/sms">সব দেখুন →</a></p></div>`;
    render(req, res, s.name, body);
  });

  function smsTable(rows, { actions = false, siteId } = {}) {
    if (!rows.length) return '<p class="muted">এখনো কিছু নেই।</p>';
    return `<div class="scroll"><table><tr><th>কলার</th><th>অবস্থা</th><th>এজেন্ট</th><th>মিসড কল</th><th>পাঠানো/সিদ্ধান্ত</th><th>মেসেজ / কারণ</th>${actions ? '<th></th>' : ''}</tr>
${rows
  .map(
    (r) => `<tr><td class="nowrap">${esc(r.caller)}${r.kind === 'received' ? '<br><span class="pill blue">রিসিভড কল</span>' : ''}</td><td>${statusPill(r.status)}</td>
<td>${r.agent_name ? `${esc(r.agent_name)}<br><span class="muted">${esc(r.agent_number)}</span>` : '—'}</td>
<td class="nowrap">${esc(r.missed_at || '—')}${r.status === 'queued' ? `<br><span class="muted">যাবে ${esc(r.due_at)} এর পরে</span>` : ''}</td>
<td class="nowrap">${esc(r.sent_at || '—')}</td>
<td><div class="msg">${esc(r.message || '')}${r.reason ? `<div class="help">${esc(r.reason)}</div>` : ''}</div></td>
${actions ? `<td>${r.status === 'failed' ? `<form method="post" action="/sites/${siteId}/sms/${r.id}/retry"><button class="btn small ghost">আবার চেষ্টা</button></form>` : r.status === 'queued' ? `<form method="post" action="/sites/${siteId}/sms/${r.id}/cancel"><button class="btn small ghost">বাতিল</button></form>` : ''}</td>` : ''}</tr>`
  )
  .join('')}</table></div>`;
  }

  app.post('/sites/:id/poll', loadSite, (req, res) => {
    const r = engine.startPoll(req.site.id);
    const j = engine.startJob(req.site.id, { ignoreGap: true }); // পিছনের চেকের পরের অংশটাও এখনই
    if (j.started) j.promise.then(() => engine.sendQueue(req.site.id)).catch(() => {});
    if (r.busy) flash(req, 'ok', 'কল টানা আগে থেকেই চলছে — শেষ হলে এখানে ফলাফল দেখাবে');
    else {
      // শেষ হলে লাইনের SMS-ও পাঠিয়ে দেয়
      r.promise.then(() => engine.sendQueue(req.site.id)).catch(() => {});
      flash(req, 'ok', 'কল টানা শুরু হয়েছে। mConnex ধীর, তাই কয়েক মিনিট লাগতে পারে — একটু পরে পেজটা রিফ্রেশ করুন।');
    }
    back(req, res);
  });

  app.post('/sites/:id/test-login', loadSite, async (req, res) => {
    try {
      const { user } = await mconnex.login(req.site);
      flash(req, 'ok', `mConnex লগইন সফল — ${user.companyname || user.name || ''}${user.hotline ? `, হটলাইন ${user.hotline}` : ''}`);
      if (user.hotline && !req.site.hotlines) {
        db.prepare('UPDATE sites SET hotlines = ? WHERE id = ?').run(String(user.hotline), req.site.id);
      }
    } catch (e) {
      flash(req, 'err', e.message);
    }
    back(req, res);
  });

  app.post('/sites/:id/voice-balance', loadSite, async (req, res) => {
    const r = await voice.balance(req.site);
    flash(req, r.ok ? 'ok' : 'err', r.ok ? `ভয়েস ব্যালেন্স: ${r.text}` : `ভয়েস ব্যালেন্স দেখা যায়নি: ${r.error}`);
    back(req, res, req.body.from === 'voice' ? '/voice' : '');
  });

  app.post('/sites/:id/voice-lists', loadSite, async (req, res) => {
    const r = await voice.lists(req.site);
    if (!r.ok) flash(req, 'err', `তালিকা আনা যায়নি: ${r.error}`);
    else
      flash(req, 'ok', `Caller ID — ${r.callers.join(' · ') || 'কোনোটা নেই'}  |  অডিও ID — ${r.audios.join(' · ') || 'কোনোটা নেই'}। সেটিংস → ভয়েস কল-এ এই সংখ্যাগুলো বসান।`);
    back(req, res);
  });

  // ---------- অডিও ও Caller ID (Softcents ভয়েস) ----------
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => cb(null, /\.(mp3|wav)$/i.test(file.originalname || '')),
  });
  const APPROVAL = { approved: ['অনুমোদিত', 'green'], pending: ['অনুমোদনের অপেক্ষায়', 'amber'], rejected: ['বাতিল', 'red'] };
  app.get('/sites/:id/voice-audio', loadSite, async (req, res) => {
    const s = req.site;
    const r = s.voice_api_token ? await voice.listAll(s) : { ok: false, error: 'আগে সেটিংস → ভয়েস কল-এ API Token দিয়ে সেভ করুন' };
    const pill = (a) => {
      const [l, c] = APPROVAL[a] || [a || '—', 'gray'];
      return `<span class="pill ${c}">${esc(l)}</span>`;
    };
    const audios = r.ok
      ? r.audios.length
        ? `<div class="scroll"><table><tr><th>ID</th><th>নাম</th><th>ধরন</th><th>দৈর্ঘ্য</th><th>অবস্থা</th><th></th></tr>${r.audios
            .map(
              (a) => `<tr${String(a.id) === String(s.voice_audio_id) ? ' style="background:var(--accent-soft)"' : ''}><td>${esc(a.id)}</td><td>${esc(a.name)}</td><td>${a.type === 'tts' ? 'লেখা থেকে (TTS)' : 'আপলোড'}</td>
<td>${a.duration ? `${esc(a.duration)} সেকেন্ড` : '—'}</td><td>${pill(a.approval)}${a.conversion_status && a.conversion_status !== 'completed' ? `<div class="help">রূপান্তর: ${esc(a.conversion_status)}</div>` : ''}</td>
<td>${String(a.id) === String(s.voice_audio_id) ? '<b>ব্যবহার হচ্ছে</b>' : a.approval === 'approved' ? `<form method="post" action="/sites/${s.id}/voice-use"><input type="hidden" name="kind" value="audio"><input type="hidden" name="id" value="${esc(a.id)}"><button class="btn small">এটা ব্যবহার করুন</button></form>` : '<span class="help">অনুমোদনের পরে ব্যবহার করা যাবে</span>'}</td></tr>`
            )
            .join('')}</table></div>`
        : '<p class="muted">এখনো কোনো অডিও নেই — উপরে আপলোড করুন।</p>'
      : `<div class="flash err">${esc(r.error)}</div>`;
    const callers = r.ok
      ? r.callers.length
        ? `<div class="scroll"><table><tr><th>ID</th><th>নাম্বার</th><th>অবস্থা</th><th></th></tr>${r.callers
            .map(
              (c) => `<tr${String(c.id) === String(s.voice_caller_id) ? ' style="background:var(--accent-soft)"' : ''}><td>${esc(c.id)}</td><td>${esc(c.caller_number)}</td><td>${c.enabled === false ? '<span class="pill gray">বন্ধ</span>' : '<span class="pill green">চালু</span>'}</td>
<td>${String(c.id) === String(s.voice_caller_id) ? '<b>ব্যবহার হচ্ছে</b>' : c.enabled === false ? '' : `<form method="post" action="/sites/${s.id}/voice-use"><input type="hidden" name="kind" value="caller"><input type="hidden" name="id" value="${esc(c.id)}"><button class="btn small">এটা ব্যবহার করুন</button></form>`}</td></tr>`
            )
            .join('')}</table></div>`
        : '<p class="muted">অ্যাকাউন্টে কোনো Caller ID নেই — Softcents-কে জানান।</p>'
      : '';
    render(
      req,
      res,
      'অডিও ও Caller ID',
      `${siteTabs(s, '/voice')}
<div class="card"><h2>নতুন অডিও আপলোড করুন</h2>
<p class="help">মিসড কলারদের যে বার্তা শোনাতে চান, সেটা রেকর্ড করে MP3 বা WAV ফাইল হিসেবে দিন (সর্বোচ্চ ১০ MB)। Softcents ফাইলটা ফোন-কলের মানে রূপান্তর করে, তারপর অনুমোদন দেয় — অনুমোদিত হলে নিচের তালিকায় "এটা ব্যবহার করুন" বোতাম আসবে। কিছুক্ষণ পরে এই পেজ রিফ্রেশ করে দেখুন।</p>
<form method="post" action="/sites/${s.id}/voice-audio" enctype="multipart/form-data" class="row">
<input type="text" name="name" placeholder="অডিওর নাম, যেমন: মিসড কল — দুঃখপ্রকাশ" required style="max-width:320px">
<input type="file" name="file" accept=".mp3,.wav,audio/mpeg,audio/wav" required>
<button class="btn">আপলোড করুন</button></form></div>
<div class="card"><h2>অডিও তালিকা</h2><p class="help">এখন ব্যবহার হচ্ছে: অডিও ID <b>${esc(s.voice_audio_id || '—')}</b></p>${audios}</div>
${callers ? `<div class="card"><h2>Caller ID (কোন নাম্বার থেকে কল যাবে)</h2><p class="help">এখন ব্যবহার হচ্ছে: Caller ID <b>${esc(s.voice_caller_id || '—')}</b></p>${callers}</div>` : ''}`
    );
  });
  app.post('/sites/:id/voice-audio', loadSite, (req, res, next) => {
    upload.single('file')(req, res, async (err) => {
      if (err) {
        flash(req, 'err', err.code === 'LIMIT_FILE_SIZE' ? 'ফাইলটা ১০ MB-এর বেশি — ছোট করে আবার দিন' : `আপলোড হয়নি: ${err.message}`);
        return back(req, res, '/voice-audio');
      }
      if (!req.file) {
        flash(req, 'err', 'MP3 বা WAV ফাইল বেছে নিন');
        return back(req, res, '/voice-audio');
      }
      const name = String(req.body.name || '').trim().slice(0, 100) || req.file.originalname;
      const r = await voice.uploadAudio(req.site, { name, buffer: req.file.buffer, filename: req.file.originalname, mimetype: req.file.mimetype });
      flash(req, r.ok ? 'ok' : 'err', r.ok ? `"${name}" আপলোড হয়েছে${r.id != null ? ` (অডিও ID ${r.id})` : ''} — Softcents অনুমোদন দিলে তালিকা থেকে "এটা ব্যবহার করুন" চাপুন` : `আপলোড হয়নি: ${r.error}`);
      back(req, res, '/voice-audio');
    });
  });
  app.post('/sites/:id/voice-use', loadSite, (req, res) => {
    const id = String(req.body.id || '').trim();
    if (!/^\d+$/.test(id)) return back(req, res, '/voice-audio');
    const col = req.body.kind === 'caller' ? 'voice_caller_id' : 'voice_audio_id';
    db.prepare(`UPDATE sites SET ${col} = ? WHERE id = ?`).run(id, req.site.id);
    flash(req, 'ok', req.body.kind === 'caller' ? `Caller ID ${id} বেছে নেওয়া হয়েছে` : `অডিও ID ${id} বেছে নেওয়া হয়েছে — এখন থেকে ভয়েস কলে এটাই বাজবে`);
    back(req, res, '/voice-audio');
  });

  app.post('/sites/:id/test-voice', loadSite, async (req, res) => {
    const number = sms.localNumber(req.body.number);
    if (!sms.isMobile(number)) {
      flash(req, 'err', 'সঠিক মোবাইল নাম্বার দিন (01XXXXXXXXX)');
      return back(req, res);
    }
    const r = await voice.call(req.site, number);
    flash(req, r.ok ? 'ok' : 'err', r.ok ? `টেস্ট ভয়েস কল পাঠানো হয়েছে ${number}-এ${r.callId != null ? ` (কল ID ${r.callId})` : ''}` : `টেস্ট ভয়েস কল ব্যর্থ: ${r.error}`);
    back(req, res, req.body.from === 'voice' ? '/voice' : '');
  });

  // ---------- Google Sheet ব্যাকআপ ----------
  app.post('/sites/:id/sheet-test', loadSite, async (req, res) => {
    try {
      const name = await sheet.ping(req.site);
      flash(req, 'ok', `Google Sheet-এর সাথে সংযোগ ঠিক আছে — "${name}"`);
    } catch (e) {
      flash(req, 'err', e.message);
    }
    back(req, res);
  });
  app.post('/sites/:id/sheet-sync', loadSite, async (req, res) => {
    const r = await sheet.syncSite(req.site.id, { force: true });
    if (r.busy) flash(req, 'ok', 'সিঙ্ক আগে থেকেই চলছে');
    else if (r.error) flash(req, 'err', `সিঙ্ক ব্যর্থ: ${r.error}`);
    else flash(req, 'ok', `সিঙ্ক হয়েছে — ${r.calls}টি কল, ${r.sms}টি SMS, ${r.voice}টি ভয়েস কলের সারি${sheet.pending(req.site.id) ? `। আরো ${sheet.pending(req.site.id)}টি বাকি, পরের সিঙ্কে যাবে` : ''}`);
    back(req, res);
  });
  app.post('/sites/:id/sheet-resync', loadSite, (req, res) => {
    sheet.resetCursors(req.site.id);
    flash(req, 'ok', 'শুরু থেকে সব ডেটা আবার Sheet-এ পাঠানো হবে (যা আগে থেকে আছে, সেগুলো দুবার উঠবে না)');
    back(req, res, '/sheet-guide');
  });
  // ---------- অন্য CRM-এর জন্য API ----------
  app.post('/sites/:id/api-key', loadSite, (req, res) => {
    const key = api.newKey();
    db.prepare('UPDATE sites SET api_key = ?, api_enabled = 1 WHERE id = ?').run(key, req.site.id);
    dbm.logEvent(req.site.id, 'info', 'নতুন API Key বানানো হয়েছে (আগের Key আর কাজ করবে না)');
    req.session.newApiKey = { site: req.site.id, key };
    flash(req, 'ok', 'নতুন API Key তৈরি হয়েছে আর API চালু হয়েছে। Key-টা এখনই কপি করে রাখুন — পরে আর দেখানো হবে না।');
    back(req, res, '/api-guide');
  });
  app.post('/sites/:id/api-push-test', loadSite, async (req, res) => {
    if (!req.site.push_url) flash(req, 'err', 'সেটিংসে CRM-এর ঠিকানা (Webhook URL) দেওয়া নেই');
    else if (!req.site.api_key) flash(req, 'err', 'আগে API Key বানান');
    else {
      const r = await api.pushSite(req.site.id, { test: true });
      if (r.busy) flash(req, 'ok', 'পাঠানো আগে থেকেই চলছে');
      else if (r.error) flash(req, 'err', `CRM-এ পাঠানো যায়নি: ${r.error}`);
      else flash(req, 'ok', `CRM উত্তর দিয়েছে — ${r.sent.calls}টি কল, ${r.sent.sms}টি SMS, ${r.sent.voice}টি ভয়েস কলের সারি পাঠানো হয়েছে`);
    }
    back(req, res, '/api-guide');
  });
  app.post('/sites/:id/api-push-reset', loadSite, (req, res) => {
    api.resetPush(req.site.id);
    flash(req, 'ok', 'শুরু থেকে সব ডেটা আবার CRM-এ পাঠানো হবে (প্রতিটা সারির id একই থাকে, তাই CRM-এ দুবার ওঠার কথা না)');
    back(req, res, '/api-guide');
  });
  app.get('/sites/:id/api-guide', loadSite, (req, res) => {
    const s = req.site;
    const base = `${req.protocol}://${req.get('host')}/api/v1`;
    const fresh = req.session.newApiKey && req.session.newApiKey.site === s.id ? req.session.newApiKey.key : null;
    delete req.session.newApiKey;
    const doc = `১) সব ডাকে এই হেডার দিতে হবে:
   Authorization: Bearer <API Key>

২) নতুন বা বদলানো কল নেওয়া (CRM প্রতি ১০–৩০ সেকেন্ডে ডাকবে):
   GET ${base}/calls?after=0&limit=200
   উত্তর:
   {
     "ok": true, "type": "calls",
     "rows": [
       { "id": "1796015481.124584", "date": "2026-11-30 11:11:21", "caller": "017XXXXXXXX",
         "called": "01969918811", "status": "missed",          ← missed | answered | other
         "total_seconds": 7, "talk_seconds": 0,
         "officer": { "name": "…", "number": "019…", "whatsapp": "019…" },   ← না থাকলে null
         "received_at": "2026-11-30 11:20:02" }
     ],
     "next": 5321,      ← পরের ডাকে after=5321 দিন
     "more": false      ← true হলে সাথে সাথে আবার ডাকুন
   }
   - "id" দিয়ে CRM-এ সারি চিনুন: একই id আবার এলে নতুন সারি না বানিয়ে আগেরটা হালনাগাদ করুন।
     (mConnex চলমান কলকে আগে missed দেখায়, পরে answered করে — তখন একই id আবার আসে।)
   - একদিনের কল: GET ${base}/calls?date=2026-11-30&after=0

৩) SMS আর ভয়েস কলের লগ (একই নিয়ম, after/next দিয়ে):
   GET ${base}/sms?after=0
   GET ${base}/voice?after=0
   SMS-এর status: queued | sent | dry_run | failed | skipped
   ভয়েসের status: queued | called | dry_run | failed | skipped; result: completed | no_answer | busy | failed

৪) একজন কলারের সব তথ্য (অফিসার, কল, SMS, ভয়েস কল):
   GET ${base}/callers/017XXXXXXXX

৫) অফিসারদের তালিকা:
   GET ${base}/officers

পরীক্ষা করতে (টার্মিনালে):
   curl -H "Authorization: Bearer <API Key>" "${base}/calls?after=0&limit=5"

--- Webhook (নিজে থেকে পাঠানো) ---
সেটিংসে "CRM-এর ঠিকানা" দিলে নতুন বা বদলানো সারি প্রায় ১০ সেকেন্ডের মধ্যে সেই ঠিকানায় POST হয়:
   POST <আপনার ঠিকানা>
   Authorization: Bearer <API Key>          ← এটা মিলিয়ে নিশ্চিত হোন অনুরোধটা এই সিস্টেম থেকেই এসেছে
   Content-Type: application/json
   { "site": "${s.name}", "type": "calls", "rows": [ …উপরের মতো সারি… ], "next": 5321, "sent_at": "…" }
   type হতে পারে: calls | sms | voice | ping (ping = সংযোগ পরীক্ষা, rows খালি)
CRM-কে ৩০ সেকেন্ডের মধ্যে HTTP 200–299 উত্তর দিতে হবে। অন্য কিছু দিলে বা উত্তর না দিলে সেই সারিগুলো জমা থাকে আর পরে আবার পাঠানো হয় —
তাই একই সারি দুবার আসতে পারে; "id" দিয়ে মিলিয়ে নিন। সময়গুলো বাংলাদেশ সময় (UTC+6)।`;
    render(
      req,
      res,
      'API গাইড',
      `${siteTabs(s, '/settings')}
<div class="card"><h2>অন্য CRM-এর জন্য API ${s.api_enabled ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}</h2>
${fresh ? `<div class="flash ok"><b>আপনার নতুন API Key</b> (এখনই কপি করুন, পরে আর দেখানো হবে না):<br><code style="font-size:15px;word-break:break-all">${esc(fresh)}</code></div>` : ''}
<p>API-র ঠিকানা: <code>${esc(base)}</code><br>API Key: <b>${s.api_key ? `রাখা আছে (শেষ ৪ অক্ষর …${esc(String(s.api_key).slice(-4))})` : 'এখনো বানানো হয়নি'}</b><br>
Webhook ঠিকানা: <b>${s.push_url ? esc(s.push_url) : 'দেওয়া নেই — CRM নিজে API ডেকে নেবে'}</b></p>
<p class="help">API Key যার কাছে থাকবে সে এই সাইটের সব কলারের নাম্বার দেখতে পারবে। শুধু CRM-এর ডেভেলপারকে দিন; চ্যাট বা স্ক্রিনশটে দেবেন না। সন্দেহ হলে নতুন Key বানান — পুরনোটা সাথে সাথে বন্ধ হয়ে যায়।</p>
<div class="row">
<form method="post" action="/sites/${s.id}/api-key" onsubmit="return confirm('${s.api_key ? 'নতুন Key বানালে পুরনো Key আর কাজ করবে না — CRM-এ নতুনটা বসাতে হবে। বানাবেন?' : 'API Key বানিয়ে API চালু করবেন?'}')"><button class="btn">${s.api_key ? 'নতুন API Key বানান' : 'API Key বানান'}</button></form>
<form method="post" action="/sites/${s.id}/api-push-test"><button class="btn ghost">Webhook টেস্ট</button></form>
<form method="post" action="/sites/${s.id}/api-push-reset" onsubmit="return confirm('শুরু থেকে সব ডেটা আবার CRM-এ পাঠাবেন?')"><button class="btn ghost">সব আবার পাঠান</button></form>
<a class="btn ghost" href="/sites/${s.id}/settings">সেটিংস</a></div></div>
<div class="card"><h2>CRM-এর ডেভেলপারের জন্য</h2><p class="help">নিচের লেখাটা কপি করে CRM-এর ডেভেলপারকে দিন (API Key আলাদা করে দেবেন)।</p>
<pre class="code" style="max-height:none;white-space:pre-wrap">${esc(doc)}</pre></div>`
    );
  });

  app.get('/sites/:id/sheet-guide', loadSite, (req, res) => {
    const s = req.site;
    let code = '';
    try {
      code = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'google-sheet-backup.gs'), 'utf8');
    } catch {
      code = '// scripts/google-sheet-backup.gs ফাইলটা পাওয়া যায়নি';
    }
    render(
      req,
      res,
      'Google Sheet ব্যাকআপ',
      `${siteTabs(s, '/settings')}
<div class="card"><h2>Google Sheet ব্যাকআপ সেটআপ (একবারই করতে হয়)</h2>
<ol style="line-height:1.9">
<li>একটা নতুন Google Sheet খুলুন (যেমন নাম দিন "${esc(s.name)} — মিসড কল ব্যাকআপ")।</li>
<li>Sheet-এর উপরের মেনু থেকে <b>Extensions → Apps Script</b>।</li>
<li>সেখানে যা লেখা আছে সব মুছে নিচের পুরো কোডটা পেস্ট করুন।</li>
<li>কোডের <code>SECRET</code>-এর জায়গায় নিজের একটা গোপন কোড লিখুন (যেমন লম্বা এলোমেলো শব্দ) → <b>Save</b>।</li>
<li><b>Deploy → New deployment</b> → টাইপ <b>Web app</b> → Execute as: <b>Me</b> · Who has access: <b>Anyone</b> → <b>Deploy</b> → Google অনুমতি চাইলে দিন।</li>
<li>যে <b>Web app URL</b> দেখাবে (<code>https://script.google.com/macros/s/.../exec</code>) সেটা কপি করুন।</li>
<li>এই প্যানেলের <a href="/sites/${s.id}/settings">সেটিংস → Google Sheet ব্যাকআপ</a>-এ URL আর একই গোপন কোড বসান, "ব্যাকআপ চালু" টিক দিয়ে সেভ করুন।</li>
<li>সারাংশে "সংযোগ টেস্ট" চাপুন, তারপর "এখনই সিঙ্ক করুন"। Sheet-এ <b>কল</b>, <b>SMS</b> আর <b>ভয়েস কল</b> নামে ট্যাব তৈরি হয়ে ডেটা আসবে।</li>
</ol>
<p class="help">আগের সব ডেটা প্রথম কয়েক বারে ধাপে ধাপে যাবে (প্রতিবার সর্বোচ্চ ৫,০০০ সারি)। একই সারি দুবার ওঠে না — বদলালে Sheet-এ সেই সারিটাই হালনাগাদ হয়। কয়েকটা সাইট একই Sheet-এ দিলে "সাইট" কলাম দিয়ে আলাদা করা যায়।</p>
<div class="row" style="justify-content:space-between;margin:14px 0 6px"><b>স্ক্রিপ্টের কোড</b><button class="btn small" type="button" onclick="navigator.clipboard.writeText(document.getElementById('gs').innerText).then(()=>{this.textContent='কপি হয়েছে ✓'})">কোড কপি করুন</button></div>
<pre id="gs" class="code">${esc(code)}</pre></div>
<div class="card"><h2>শুরু থেকে আবার পাঠানো</h2><p class="help">নতুন Sheet দিলে বা Sheet-এর ট্যাব মুছে ফেললে এটা চাপুন — সব ডেটা আবার প্রথম থেকে যাবে।</p>
<form method="post" action="/sites/${s.id}/sheet-resync" onsubmit="return confirm('সব ডেটা শুরু থেকে আবার Sheet-এ পাঠাবেন?')"><button class="btn ghost">শুরু থেকে আবার পাঠান</button></form></div>`
    );
  });

  app.post('/sites/:id/sms-balance', loadSite, async (req, res) => {
    const r = await sms.balance(req.site);
    flash(req, r.ok ? 'ok' : 'err', r.ok ? `${sms.providerOf(req.site).label} ব্যালেন্স: ${r.text}` : `ব্যালেন্স দেখা যায়নি: ${r.error}`);
    back(req, res);
  });

  app.post('/sites/:id/test-sms', loadSite, async (req, res) => {
    const number = sms.localNumber(req.body.number);
    if (!sms.isMobile(number)) {
      flash(req, 'err', 'সঠিক মোবাইল নাম্বার দিন (01XXXXXXXXX)');
      return back(req, res);
    }
    const agent = db.prepare('SELECT * FROM agents WHERE site_id = ? AND active = 1 ORDER BY sort_order, id LIMIT 1').get(req.site.id);
    const msg = sms.render(req.site.sms_template, {
      agent_name: agent ? agent.name : 'টেস্ট এজেন্ট',
      agent_number: agent ? agent.number : '01XXXXXXXXX',
      agent_whatsapp: agent ? agent.whatsapp || agent.number : '01XXXXXXXXX',
      site_name: req.site.name,
      hotline: String(req.site.hotlines).split(/[,\s]+/)[0] || '',
      caller: number,
    });
    const r = await sms.send(req.site, number, msg);
    flash(req, r.ok ? 'ok' : 'err', r.ok ? `টেস্ট SMS পাঠানো হয়েছে ${number}-এ` : `টেস্ট SMS ব্যর্থ: ${r.error}`);
    back(req, res);
  });

  // ---------- মিসড কল ----------
  app.get('/sites/:id/calls', loadSite, (req, res) => {
    const s = req.site;
    const view = ['missed', 'answered', 'all'].includes(req.query.view) ? req.query.view : 'missed';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : time.now().slice(0, 10);
    const q = String(req.query.q || '').replace(/[^\d]/g, '');
    const cond = view === 'missed' ? "AND UPPER(k.status) = 'MISSED CALL'" : view === 'answered' ? "AND UPPER(k.status) = 'ANSWERED'" : '';
    const rows = db
      .prepare(
        `SELECT k.*, a.name agent_name, a.number agent_number,
           (SELECT l.status FROM sms_log l WHERE l.site_id = k.site_id AND l.caller = k.caller ORDER BY l.id DESC LIMIT 1) sms_status
         FROM calls k
         LEFT JOIN callers c ON c.site_id = k.site_id AND c.number = k.caller
         LEFT JOIN agents a ON a.id = c.agent_id
         WHERE k.site_id = ? AND k.call_date >= ? AND k.call_date <= ? AND k.caller LIKE ? ${cond}
         ORDER BY k.call_date DESC LIMIT 500`
      )
      .all(s.id, `${date} 00:00:00`, `${date} 23:59:59`, `%${q}%`);
    const unique = new Set(rows.map((r) => r.caller)).size;
    const tab = (k, l) => `<a class="btn small ${view === k ? '' : 'ghost'}" href="/sites/${s.id}/calls?view=${k}&date=${date}${q ? `&q=${q}` : ''}">${l}</a>`;
    render(
      req,
      res,
      'মিসড কল',
      `${siteTabs(s, '/calls')}
<div class="card"><form class="row" method="get"><input type="hidden" name="view" value="${view}">
<input type="date" name="date" value="${date}" style="max-width:180px">
<input type="search" name="q" value="${esc(q)}" placeholder="নাম্বার দিয়ে খুঁজুন" style="max-width:220px"><button class="btn ghost">দেখুন</button></form>
<div class="row" style="margin-top:12px">${tab('missed', 'মিসড কল')}${tab('answered', 'রিসিভ হওয়া')}${tab('all', 'সব কল')}
<a class="btn small ghost" href="/sites/${s.id}/calls.csv?from=${date}&to=${date}&view=${view}">এই দিনের CSV ডাউনলোড</a></div></div>
<div class="card"><h2>${esc(date)} — ${rows.length}টি কল, ${unique} জন আলাদা কলার</h2>
<p class="help">mConnex থেকে বট যতবার কল টেনেছে, সব এখানে জমা হয়। সিস্টেম চালুর আগের পুরনো কলও দেখাবে, তবে সেগুলোতে SMS যায় না।</p>
<div class="scroll"><table><tr><th>সময়</th><th>কলার</th><th>কোন নাম্বারে</th><th>অবস্থা</th><th>সময় (সেকেন্ড)</th><th>এজেন্ট</th><th>SMS</th></tr>
${
  rows
    .map(
      (r) => `<tr><td class="nowrap">${esc(r.call_date.slice(11))}</td><td class="nowrap">${esc(r.caller)}</td><td class="nowrap">${esc(r.called)}</td>
<td>${/missed/i.test(r.status) ? '<span class="pill amber">মিসড কল</span>' : /answer/i.test(r.status) ? '<span class="pill green">রিসিভ</span>' : esc(r.status)}</td>
<td>${r.total_duration ?? '—'}${r.answered_duration ? ` / কথা ${r.answered_duration}` : ''}</td>
<td>${r.agent_name ? `${esc(r.agent_name)}<br><span class="muted">${esc(r.agent_number)}</span>` : '—'}</td>
<td>${r.sms_status ? statusPill(r.sms_status) : '—'}</td></tr>`
    )
    .join('') || '<tr><td colspan="7" class="muted">এই দিনে কোনো কল নেই। সারাংশ ট্যাব থেকে "এখনই কল চেক করুন" চাপুন।</td></tr>'
}</table></div><p class="help">সর্বোচ্চ ৫০০টি দেখানো হচ্ছে।</p></div>
${archiveCard(s, date)}`
    );
  });

  // ---------- জমা থাকা কলের ডেটাবেস আর পুরনো কল আনা ----------
  function archiveCard(s, selected) {
    const total = db.prepare('SELECT COUNT(*) c, MIN(call_date) first, MAX(call_date) last FROM calls WHERE site_id = ?').get(s.id);
    const missedTotal = db.prepare("SELECT COUNT(*) c FROM calls WHERE site_id = ? AND UPPER(status) = 'MISSED CALL'").get(s.id).c;
    const days = db
      .prepare(
        `SELECT substr(call_date, 1, 10) day, COUNT(*) total, SUM(UPPER(status) = 'MISSED CALL') missed, COUNT(DISTINCT caller) callers
         FROM calls WHERE site_id = ? GROUP BY day ORDER BY day DESC LIMIT 120`
      )
      .all(s.id);
    const job = backfill.status(s.id);
    const lastDay = backfill.safeEnd(s).slice(0, 10);
    const jobBox = job
      ? `<div class="${job.running ? 'warn' : 'flash ok'}" style="margin-bottom:12px">${
          job.running
            ? `পুরনো কল আনা চলছে (${esc(job.from)} থেকে ${esc(job.to)}): ${job.done || 0}/${job.total} ঘণ্টা শেষ, ${job.added}টি নতুন কল জমা হয়েছে${job.failing ? `, ${job.failing}টি অংশ ব্যর্থ — পরে আবার চেষ্টা হবে` : ''}। mConnex খুব ধীর, তাই প্রতি ঘণ্টার কল আনতে ১০–২০ মিনিট লাগতে পারে; নতুন কলের কাজ আগে হয়, এটা তার ফাঁকে চলে।`
            : `শেষ বার (${esc(job.from)} থেকে ${esc(job.to)}): ${job.done}/${job.total} ঘণ্টা, ${job.seen}টি কল দেখা, ${job.added}টি নতুন জমা${job.gave_up ? `, ${job.gave_up}টি অংশ আনা যায়নি` : ''}`
        }</div>${job.running ? `<form method="post" action="/sites/${s.id}/backfill/cancel" style="margin-bottom:12px"><button class="btn small ghost">বাতিল করুন</button></form>` : ''}`
      : '';
    return `<div class="card"><h2>জমা থাকা কলের ডেটাবেস</h2>
<p>মোট <b>${total.c}</b>টি কল জমা আছে (তার মধ্যে <b>${missedTotal}</b>টি মিসড কল)${total.first ? `, ${esc(total.first.slice(0, 10))} থেকে ${esc(total.last.slice(0, 10))} পর্যন্ত` : ''}। সব কল সার্ভারের ডেটাবেসে (<code>data/app.db</code>) স্থায়ীভাবে থাকে — কিছু মুছে যায় না।</p>
<div class="row" style="margin-bottom:14px"><a class="btn small ghost" href="/sites/${s.id}/calls.csv">সব কলের CSV ডাউনলোড</a>
<a class="btn small ghost" href="/sites/${s.id}/calls.csv?view=missed">সব মিসড কলের CSV</a></div>
<h2 style="margin-top:8px">পুরনো কল mConnex থেকে আনুন</h2>
<p class="help">সিস্টেম চালুর আগের দিনগুলোর কলও mConnex থেকে এনে এখানে জমা রাখা যায়। এগুলো শুধু রেকর্ড হয় — কখনো SMS বা ভয়েস কল যায় না। ${esc(lastDay)}-এর পরের কল বট নিয়মিত নিজেই টানছে। একবারে সর্বোচ্চ ১২০ দিন। mConnex ধীর বলে প্রতিদিনের কল আনতে কয়েক ঘণ্টা লাগতে পারে — অল্প দিন দিয়ে শুরু করুন।</p>
${jobBox}
${job && job.running ? '' : `<form method="post" action="/sites/${s.id}/backfill" class="row">
<label class="row" style="gap:6px">থেকে <input type="date" name="from" required max="${esc(lastDay)}" style="max-width:170px"></label>
<label class="row" style="gap:6px">পর্যন্ত <input type="date" name="to" required value="${esc(lastDay)}" max="${esc(lastDay)}" style="max-width:170px"></label>
<button class="btn">পুরনো কল আনুন</button></form>`}
${
  days.length
    ? `<h2 style="margin-top:22px">দিন অনুযায়ী</h2><div class="scroll"><table><tr><th>তারিখ</th><th>মোট কল</th><th>মিসড কল</th><th>আলাদা কলার</th><th></th></tr>${days
        .map(
          (d) => `<tr${d.day === selected ? ' style="background:var(--accent-soft)"' : ''}><td class="nowrap"><a href="/sites/${s.id}/calls?date=${d.day}">${esc(d.day)}</a></td><td>${d.total}</td><td>${d.missed}</td><td>${d.callers}</td>
<td><a class="btn small ghost" href="/sites/${s.id}/calls.csv?from=${d.day}&to=${d.day}">CSV</a></td></tr>`
        )
        .join('')}</table></div>`
    : ''
}</div>`;
  }

  app.post('/sites/:id/backfill', loadSite, (req, res) => {
    const r = backfill.start(req.site.id, String(req.body.from || ''), String(req.body.to || ''));
    flash(req, r.error ? 'err' : 'ok', r.error || `পুরনো কল আনা লাইনে দেওয়া হয়েছে: ${r.from} থেকে ${r.to} (${r.parts}টি ১ ঘণ্টার অংশ)। পেছনে ধীরে ধীরে চলবে — মাঝে মাঝে পেজ রিফ্রেশ করে দেখুন।`);
    back(req, res, '/calls');
  });
  app.post('/sites/:id/backfill/cancel', loadSite, (req, res) => {
    const n = backfill.cancel(req.site.id);
    flash(req, 'ok', `বাতিল হয়েছে — ${n}টি বাকি অংশ সরানো হলো`);
    back(req, res, '/calls');
  });

  // CSV — Excel-এ বাংলা ঠিকমতো দেখাতে শুরুতে BOM
  app.get('/sites/:id/calls.csv', loadSite, (req, res) => {
    const s = req.site;
    const okDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
    const from = okDay(req.query.from) ? `${req.query.from} 00:00:00` : '0000';
    const to = okDay(req.query.to) ? `${req.query.to} 23:59:59` : '9999';
    const view = req.query.view;
    const cond = view === 'missed' ? "AND UPPER(k.status) = 'MISSED CALL'" : view === 'answered' ? "AND UPPER(k.status) = 'ANSWERED'" : '';
    const rows = db
      .prepare(
        `SELECT k.call_date, k.caller, k.called, k.status, k.total_duration, k.answered_duration, k.linked_id, a.name agent_name, a.number agent_number
         FROM calls k LEFT JOIN callers c ON c.site_id = k.site_id AND c.number = k.caller LEFT JOIN agents a ON a.id = c.agent_id
         WHERE k.site_id = ? AND k.call_date >= ? AND k.call_date <= ? ${cond} ORDER BY k.call_date`
      )
      .all(s.id, from, to);
    const cell = (v) => {
      const t = String(v ?? '');
      return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const lines = [['তারিখ ও সময়', 'কলার', 'কোন নাম্বারে', 'অবস্থা', 'মোট সময় (সেকেন্ড)', 'কথা (সেকেন্ড)', 'এজেন্ট', 'এজেন্টের নাম্বার', 'mConnex ID'].join(',')];
    for (const r of rows) lines.push([r.call_date, r.caller, r.called, r.status, r.total_duration, r.answered_duration, r.agent_name, r.agent_number, r.linked_id].map(cell).join(','));
    const name = `calls-${s.id}-${req.query.from || 'all'}${req.query.to && req.query.to !== req.query.from ? `-to-${req.query.to}` : ''}${view ? `-${view}` : ''}.csv`.replace(/[^\w.-]/g, '');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send('\ufeff' + lines.join('\r\n'));
  });

  // ---------- এজেন্ট ----------
  app.get('/sites/:id/agents', loadSite, (req, res) => {
    const s = req.site;
    const agents = db
      .prepare(
        `SELECT a.*, (SELECT COUNT(*) FROM callers c WHERE c.agent_id = a.id) callers,
           (SELECT COUNT(*) FROM sms_log l WHERE l.agent_id = a.id AND l.status = 'sent') sent,
           (SELECT COUNT(*) FROM calls k WHERE k.site_id = a.site_id AND a.mconnex_number IS NOT NULL AND a.mconnex_number != '' AND k.called = a.mconnex_number AND UPPER(k.status) = 'ANSWERED') answered
         FROM agents a WHERE a.site_id = ? ORDER BY a.sort_order, a.id`
      )
      .all(s.id);
    // mConnex-এর রিসিভড কলে যে লাইনগুলো দেখা গেছে কিন্তু কোনো এজেন্টের সাথে জোড়া নেই
    const unmatched = db
      .prepare(
        `SELECT k.called line, COUNT(*) n, MAX(k.call_date) last FROM calls k
         WHERE k.site_id = ? AND UPPER(k.status) = 'ANSWERED' AND k.called != ''
           AND k.called NOT IN (SELECT mconnex_number FROM agents WHERE site_id = ? AND mconnex_number IS NOT NULL AND mconnex_number != '')
         GROUP BY k.called ORDER BY n DESC LIMIT 60`
      )
      .all(s.id, s.id)
      .filter((u) => !String(s.hotlines || '').split(/[,\s]+/).map(sms.localNumber).includes(u.line)); // হটলাইন নিজে অফিসারের লাইন নয়
    const rows = agents
      .map(
        (a, i) => `<tr><td>${i + 1}</td>
<td><form method="post" action="/sites/${s.id}/agents/${a.id}/edit" class="row" style="flex-wrap:nowrap">
<input type="text" name="name" value="${esc(a.name)}" title="নাম" style="min-width:120px"><input type="text" name="number" value="${esc(a.number)}" title="ফোন" style="min-width:125px">
<input type="text" name="whatsapp" value="${esc(a.whatsapp || '')}" placeholder="WhatsApp" title="WhatsApp (খালি থাকলে ফোন নাম্বারই)" style="min-width:125px">
<input type="text" name="mconnex_number" value="${esc(a.mconnex_number || '')}" placeholder="mConnex লাইন" title="mConnex-এ এই অফিসারের লাইন" style="min-width:125px">
<input type="number" name="sort_order" value="${a.sort_order}" title="ক্রম" style="width:64px"><button class="btn small ghost">সেভ</button></form></td>
<td>${a.active ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}</td>
<td>${a.callers}</td><td>${a.sent}</td><td>${a.mconnex_number ? a.answered : '—'}</td>
<td><div class="row" style="flex-wrap:nowrap"><form method="post" action="/sites/${s.id}/agents/${a.id}/toggle"><button class="btn small ${a.active ? 'ghost' : ''}">${a.active ? 'বন্ধ করুন' : 'চালু করুন'}</button></form>
<form method="post" action="/sites/${s.id}/agents/${a.id}/delete" onsubmit="return confirm('এই এজেন্টকে মুছে ফেলবেন? তার কলাররা পরের বার নতুন এজেন্ট পাবেন।')"><button class="btn small danger">মুছুন</button></form></div></td></tr>`
      )
      .join('');
    const agentOpts = agents.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('');
    const unmatchedCard = unmatched.length
      ? `<div class="card"><h2>যে লাইনগুলো কোনো এজেন্টের সাথে জোড়া নেই</h2>
<p class="help">mConnex-এর রিসিভড কলে এই নাম্বারগুলোতে কল ধরা হয়েছে (প্রতিটা সাধারণত একজন অফিসারের লাইন)। কোন অফিসারের লাইন সেটা বেছে "জোড়া দিন" চাপুন — তখন থেকে তাঁর ধরা কলের গ্রাহক তাঁর নামে থাকবে, আর রিসিভড-কলের SMS-এ তাঁর তথ্য যাবে।</p>
<div class="scroll"><table><tr><th>mConnex লাইন</th><th>রিসিভড কল</th><th>শেষ কল</th><th></th></tr>${unmatched
          .map(
            (u) => `<tr><td class="nowrap">${esc(u.line)}</td><td>${u.n}</td><td class="nowrap">${esc(u.last)}</td>
<td>${agents.length ? `<form method="post" action="/sites/${s.id}/agents/link-line" class="row" style="flex-wrap:nowrap"><input type="hidden" name="line" value="${esc(u.line)}"><select name="agent_id">${agentOpts}</select><button class="btn small">জোড়া দিন</button></form>` : ''}</td></tr>`
          )
          .join('')}</table></div></div>`
      : '';
    render(
      req,
      res,
      'এজেন্ট',
      `${siteTabs(s, '/agents')}
<div class="card"><h2>এজেন্ট তালিকা</h2><p class="help">রাউন্ড রবিনে নতুন কলাররা ক্রম অনুযায়ী একজন একজন করে এজেন্ট পান। একবার যে কলার যে এজেন্ট পেয়েছেন, পরেও তিনিই পাবেন। কোনো এজেন্ট বন্ধ করলে তার কলাররা পরের মিসড কলে নতুন একজন সক্রিয় এজেন্ট পাবেন।
<b>mConnex লাইন</b> দেওয়া থাকলে সেই অফিসার যে কল ধরেন, সেই গ্রাহক তাঁর নামে চলে যায়। <b>WhatsApp</b> খালি থাকলে SMS-এ তাঁর ফোন নাম্বারই WhatsApp হিসেবে বসে।</p>
<div class="scroll"><table><tr><th>#</th><th>নাম · ফোন · WhatsApp · mConnex লাইন · ক্রম</th><th>অবস্থা</th><th>কলার</th><th>SMS গেছে</th><th>কল ধরেছেন</th><th></th></tr>${rows || '<tr><td colspan="7" class="muted">কোনো এজেন্ট নেই</td></tr>'}</table></div></div>
${unmatchedCard}
<div class="form-grid"><div class="card"><h2>একজন এজেন্ট যোগ</h2><form method="post" action="/sites/${s.id}/agents">
<label class="f"><span>নাম</span><input type="text" name="name" required></label><label class="f"><span>ফোন নাম্বার</span><input type="text" name="number" placeholder="01XXXXXXXXX" required></label>
<label class="f"><span>WhatsApp (ঐচ্ছিক)</span><input type="text" name="whatsapp" placeholder="খালি থাকলে ফোন নাম্বারই"></label>
<label class="f"><span>mConnex লাইন (ঐচ্ছিক)</span><input type="text" name="mconnex_number" placeholder="mConnex-এ এই অফিসারের লাইন"></label>
<button class="btn">যোগ করুন</button></form></div>
<div class="card"><h2>একসাথে অনেক এজেন্ট যোগ</h2><form method="post" action="/sites/${s.id}/agents/bulk">
<label class="f"><span>প্রতি লাইনে একজন: নাম, ফোন, WhatsApp, mConnex লাইন</span><textarea name="list" rows="8" placeholder="রহিম, 01711000001, 01711000001, 01958338342&#10;করিম, 01811000002"></textarea>
<div class="help">WhatsApp আর mConnex লাইন ঐচ্ছিক — শুধু নাম আর ফোন দিলেও চলবে। Google Sheet বা Excel থেকে কলামগুলো কপি করে পেস্ট করলেও চলবে। আগে থেকে থাকা ফোন নাম্বারের এজেন্টের তথ্য হালনাগাদ হবে, নতুন করে যোগ হবে না।</div></label><button class="btn">সব যোগ করুন</button></form></div></div>`
    );
  });

  const cleanNumber = (n) => sms.localNumber(n);
  // ঐচ্ছিক নাম্বার: খালি → null, ভুল → false
  const optionalLine = (v) => {
    const raw = String(v || '').trim();
    if (!raw) return null;
    const n = cleanNumber(raw);
    return /^[\d\s+()-]+$/.test(raw) && /^\d{10,13}$/.test(n) ? n : false;
  };
  app.post('/sites/:id/agents', loadSite, (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 60);
    const number = cleanNumber(req.body.number);
    const whatsapp = optionalLine(req.body.whatsapp);
    const line = optionalLine(req.body.mconnex_number);
    if (!name || !sms.isMobile(number) || whatsapp === false || line === false) {
      flash(req, 'err', 'নাম আর সঠিক মোবাইল নাম্বার দিন (WhatsApp আর mConnex লাইন দিলে সেগুলোও সঠিক নাম্বার হতে হবে)');
      return back(req, res, '/agents');
    }
    const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM agents WHERE site_id = ?').get(req.site.id).m;
    db.prepare('INSERT INTO agents (site_id, name, number, whatsapp, mconnex_number, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(req.site.id, name, number, whatsapp, line, max + 1, time.now());
    flash(req, 'ok', `${name} যোগ হয়েছে`);
    back(req, res, '/agents');
  });

  app.post('/sites/:id/agents/bulk', loadSite, (req, res) => {
    const lines = String(req.body.list || '').split(/\r?\n/);
    let max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM agents WHERE site_id = ?').get(req.site.id).m;
    const ins = db.prepare('INSERT INTO agents (site_id, name, number, whatsapp, mconnex_number, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const existing = db.prepare('SELECT id FROM agents WHERE site_id = ? AND number = ?');
    const upd = db.prepare('UPDATE agents SET name = ?, whatsapp = COALESCE(?, whatsapp), mconnex_number = COALESCE(?, mconnex_number) WHERE id = ?');
    let added = 0;
    let updated = 0;
    const bad = [];
    db.transaction(() => {
      for (const line of lines) {
        if (!line.trim()) continue;
        const parts = line.split(/[,\t;|]+/).map((p) => p.trim()).filter(Boolean);
        // নাম্বারগুলো ক্রম অনুযায়ী: ফোন, WhatsApp, mConnex লাইন
        const nums = parts.filter((p) => /^\+?\d[\d\s-]{8,}$/.test(p)).map(cleanNumber);
        const name = parts.filter((p) => !/^\+?\d[\d\s-]{8,}$/.test(p)).join(' ').slice(0, 60);
        if (!nums.length || !sms.isMobile(nums[0])) {
          bad.push(line.trim());
          continue;
        }
        const [number, whatsapp = null, mline = null] = nums;
        const found = existing.get(req.site.id, number);
        if (found) {
          upd.run(name || number, whatsapp, mline, found.id);
          updated++;
        } else {
          ins.run(req.site.id, name || number, number, whatsapp, mline, ++max, time.now());
          added++;
        }
      }
    })();
    flash(req, bad.length ? 'err' : 'ok', `${added} জন এজেন্ট যোগ হয়েছে${updated ? `, ${updated} জনের তথ্য হালনাগাদ হয়েছে` : ''}${bad.length ? `। এই লাইনগুলোতে সঠিক নাম্বার পাওয়া যায়নি: ${bad.slice(0, 5).join(' / ')}` : ''}`);
    back(req, res, '/agents');
  });

  app.post('/sites/:id/agents/link-line', loadSite, (req, res) => {
    const line = optionalLine(req.body.line);
    const agent = db.prepare('SELECT * FROM agents WHERE id = ? AND site_id = ?').get(Number(req.body.agent_id), req.site.id);
    if (!line || !agent) return back(req, res, '/agents');
    db.prepare('UPDATE agents SET mconnex_number = ? WHERE id = ?').run(line, agent.id);
    flash(req, 'ok', `${line} লাইনটা ${agent.name}-এর সাথে জোড়া দেওয়া হয়েছে`);
    back(req, res, '/agents');
  });

  const agentOf = (req) => db.prepare('SELECT * FROM agents WHERE id = ? AND site_id = ?').get(Number(req.params.aid), req.site.id);
  app.post('/sites/:id/agents/:aid/toggle', loadSite, (req, res) => {
    const a = agentOf(req);
    if (a) db.prepare('UPDATE agents SET active = ? WHERE id = ?').run(a.active ? 0 : 1, a.id);
    back(req, res, '/agents');
  });
  app.post('/sites/:id/agents/:aid/edit', loadSite, (req, res) => {
    const a = agentOf(req);
    const number = cleanNumber(req.body.number);
    const whatsapp = optionalLine(req.body.whatsapp);
    const line = optionalLine(req.body.mconnex_number);
    if (a && req.body.name && sms.isMobile(number) && whatsapp !== false && line !== false) {
      db.prepare('UPDATE agents SET name = ?, number = ?, whatsapp = ?, mconnex_number = ?, sort_order = ? WHERE id = ?').run(
        String(req.body.name).trim().slice(0, 60),
        number,
        whatsapp,
        line,
        Number(req.body.sort_order) || 0,
        a.id
      );
      flash(req, 'ok', 'সেভ হয়েছে');
    } else flash(req, 'err', 'নাম আর সঠিক মোবাইল নাম্বার দিন (WhatsApp আর mConnex লাইন দিলে সেগুলোও সঠিক নাম্বার হতে হবে)');
    back(req, res, '/agents');
  });
  app.post('/sites/:id/agents/:aid/delete', loadSite, (req, res) => {
    const a = agentOf(req);
    if (a) db.prepare('DELETE FROM agents WHERE id = ?').run(a.id);
    back(req, res, '/agents');
  });

  // ---------- কলার ----------
  app.get('/sites/:id/callers', loadSite, (req, res) => {
    const s = req.site;
    const q = String(req.query.q || '').replace(/[^\d]/g, '');
    const rows = db
      .prepare(
        `SELECT c.*, a.name agent_name, a.number agent_number, a.active agent_active FROM callers c LEFT JOIN agents a ON a.id = c.agent_id
         WHERE c.site_id = ? AND c.number LIKE ? ORDER BY COALESCE(c.last_missed_at, c.first_seen) DESC LIMIT 300`
      )
      .all(s.id, `%${q}%`);
    const agents = db.prepare('SELECT id, name FROM agents WHERE site_id = ? ORDER BY sort_order, id').all(s.id);
    const opts = (sel) => `<option value="">— কেউ না —</option>` + agents.map((a) => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
    render(
      req,
      res,
      'কলার',
      `${siteTabs(s, '/callers')}
<div class="card"><form class="row" method="get"><input type="search" name="q" value="${esc(q)}" placeholder="নাম্বার দিয়ে খুঁজুন" style="max-width:260px"><button class="btn ghost">খুঁজুন</button></form></div>
<div class="card"><h2>কলার ও তাদের এজেন্ট</h2><p class="help">দরকার হলে এখান থেকে কোনো কলারের এজেন্ট হাতে বদলে দিতে পারেন।</p><div class="scroll"><table>
<tr><th>নাম্বার</th><th>এজেন্ট</th><th>মিসড কল</th><th>শেষ মিসড কল</th><th>SMS গেছে</th><th>শেষ SMS</th></tr>
${
  rows
    .map(
      (c) => `<tr><td class="nowrap">${esc(c.number)}</td>
<td><form method="post" action="/sites/${s.id}/callers/${encodeURIComponent(c.number)}/agent" class="row" style="flex-wrap:nowrap"><select name="agent_id">${opts(c.agent_id)}</select><button class="btn small ghost">বদলান</button></form>
${c.agent_id && !c.agent_active ? '<div class="help" style="color:var(--amber)">এই এজেন্ট বন্ধ — পরের বার নতুন এজেন্ট পাবেন</div>' : ''}</td>
<td>${c.missed_count}</td><td class="nowrap">${esc(c.last_missed_at || '—')}</td><td>${c.sms_count}</td><td class="nowrap">${esc(c.last_sms_at || '—')}</td></tr>`
    )
    .join('') || '<tr><td colspan="6" class="muted">কোনো কলার নেই</td></tr>'
}</table></div><p class="help">সর্বশেষ ৩০০ জন দেখানো হচ্ছে।</p></div>`
    );
  });
  app.post('/sites/:id/callers/:num/agent', loadSite, (req, res) => {
    const agentId = Number(req.body.agent_id) || null;
    if (agentId && !db.prepare('SELECT 1 FROM agents WHERE id = ? AND site_id = ?').get(agentId, req.site.id)) return back(req, res, '/callers');
    db.prepare('UPDATE callers SET agent_id = ? WHERE site_id = ? AND number = ?').run(agentId, req.site.id, req.params.num);
    flash(req, 'ok', `${req.params.num}-এর এজেন্ট বদলানো হয়েছে`);
    back(req, res, '/callers');
  });

  // ---------- ভয়েস কল লগ ----------
  const VOICE_STATUS = {
    queued: ['লাইনে আছে', 'amber'],
    called: ['কল গেছে', 'green'],
    dry_run: ['টেস্ট (কল যায়নি)', 'blue'],
    failed: ['ব্যর্থ', 'red'],
    skipped: ['বাদ', 'gray'],
  };
  const voicePill = (st) => {
    const [l, c] = VOICE_STATUS[st] || [st, 'gray'];
    return `<span class="pill ${c}">${esc(l)}</span>`;
  };
  const callPill = (cs) => {
    if (!cs) return '—';
    const color = cs === 'completed' ? 'green' : ['no_answer', 'busy', 'failed'].includes(cs) ? 'red' : 'amber';
    return `<span class="pill ${color}">${esc(voice.CALL_STATUS[cs] || cs)}</span>`;
  };
  app.get('/sites/:id/voice', loadSite, (req, res) => {
    const s = req.site;
    const status = Object.keys(VOICE_STATUS).includes(req.query.status) ? req.query.status : '';
    const rows = db
      .prepare(`SELECT * FROM voice_log WHERE site_id = ? ${status ? 'AND status = ?' : ''} ORDER BY id DESC LIMIT 300`)
      .all(...(status ? [s.id, status] : [s.id]));
    const f = [['', 'সব'], ['queued', 'লাইনে'], ['called', 'কল গেছে'], ['dry_run', 'টেস্ট'], ['failed', 'ব্যর্থ'], ['skipped', 'বাদ']];
    const table = rows.length
      ? `<div class="scroll"><table><tr><th>কলার</th><th>অবস্থা</th><th>ফলাফল</th><th>মিসড কল</th><th>কল/সিদ্ধান্ত</th><th>কারণ</th><th></th></tr>${rows
          .map(
            (r) => `<tr><td class="nowrap">${esc(r.caller)}${r.kind === 'received' ? '<br><span class="pill blue">ফলোআপ</span>' : ''}</td><td>${voicePill(r.status)}</td>
<td>${callPill(r.call_status)}${r.duration ? `<div class="help">${r.duration} সেকেন্ড</div>` : ''}${r.cost && Number(r.cost) > 0 ? `<div class="help">খরচ ${esc(r.cost)} টাকা</div>` : ''}</td>
<td class="nowrap">${esc(r.missed_at || '—')}${r.status === 'queued' ? `<br><span class="muted">যাবে ${esc(r.due_at)} এর পরে</span>` : ''}</td>
<td class="nowrap">${esc(r.sent_at || '—')}</td><td><div class="msg">${esc(r.reason || '')}</div></td>
<td>${r.status === 'failed' ? `<form method="post" action="/sites/${s.id}/voice/${r.id}/retry"><button class="btn small ghost">আবার চেষ্টা</button></form>` : r.status === 'queued' ? `<form method="post" action="/sites/${s.id}/voice/${r.id}/cancel"><button class="btn small ghost">বাতিল</button></form>` : ''}</td></tr>`
          )
          .join('')}</table></div>`
      : '<p class="muted">এখনো কিছু নেই।</p>';
    render(
      req,
      res,
      'ভয়েস কল',
      `${siteTabs(s, '/voice')}
${s.voice_enabled ? '' : '<div class="warn">অটোমেটিক ভয়েস কল এখন বন্ধ — চালু করতে সেটিংস → ভয়েস কল।</div>'}
<div class="card row" style="justify-content:space-between"><span>কলে যে অডিও বাজবে সেটা আপলোড করা, অনুমোদন দেখা আর বেছে নেওয়া:</span><a class="btn" href="/sites/${s.id}/voice-audio">অডিও আপলোড ও বাছাই →</a></div>
<div class="card"><h2>টেস্ট ভয়েস কল</h2><p class="help">Caller ID: <b>${esc(s.voice_caller_id || '—')}</b> · অডিও ID: <b>${esc(s.voice_audio_id || '—')}</b>। নিজের নাম্বার দিন — টেস্ট মোড চালু থাকলেও এটা আসল কল করে, আর অটোমেটিক ভয়েস কল বন্ধ থাকলেও কাজ করে।</p>
<div class="row"><form method="post" action="/sites/${s.id}/test-voice" class="row"><input type="hidden" name="from" value="voice"><input type="text" name="number" placeholder="01XXXXXXXXX" style="max-width:220px" required><button class="btn">টেস্ট কল করুন</button></form>
<form method="post" action="/sites/${s.id}/voice-balance"><input type="hidden" name="from" value="voice"><button class="btn ghost">ভয়েস ব্যালেন্স</button></form></div></div>
<div class="card"><div class="row" style="justify-content:space-between"><div class="row">${f
        .map(([k, l]) => `<a class="btn small ${status === k ? '' : 'ghost'}" href="/sites/${s.id}/voice${k ? `?status=${k}` : ''}">${l}</a>`)
        .join('')}</div>
<div class="row"><form method="post" action="/sites/${s.id}/voice-sync"><button class="btn small ghost">ফলাফল হালনাগাদ করুন</button></form>
<form method="post" action="/sites/${s.id}/voice/retry-failed"><button class="btn small ghost">সব ব্যর্থ কল আবার চেষ্টা</button></form></div></div></div>
<div class="card">${table}<p class="help">"ফলাফল" (ধরেছে/ধরেনি) Softcents-এর কল হিস্ট্রি থেকে প্রতি ৫ মিনিটে নিজে হালনাগাদ হয়। সর্বশেষ ৩০০টি দেখানো হচ্ছে।</p></div>`
    );
  });
  app.post('/sites/:id/voice-sync', loadSite, async (req, res) => {
    const r = await engine.syncVoiceStatuses(req.site.id, { force: true });
    flash(req, r.error ? 'err' : 'ok', r.error ? `ফলাফল আনা যায়নি: ${r.error}` : `${r.updated}টি কলের ফলাফল হালনাগাদ হয়েছে`);
    back(req, res, '/voice');
  });
  app.post('/sites/:id/voice/:vid/retry', loadSite, (req, res) => {
    db.prepare("UPDATE voice_log SET status = 'queued', reason = NULL, due_at = ? WHERE id = ? AND site_id = ? AND status = 'failed'").run(time.now(), Number(req.params.vid), req.site.id);
    flash(req, 'ok', 'আবার লাইনে রাখা হয়েছে');
    back(req, res, '/voice');
  });
  app.post('/sites/:id/voice/:vid/cancel', loadSite, (req, res) => {
    db.prepare("UPDATE voice_log SET status = 'skipped', reason = 'হাতে বাতিল করা হয়েছে', sent_at = ? WHERE id = ? AND site_id = ? AND status = 'queued'").run(time.now(), Number(req.params.vid), req.site.id);
    back(req, res, '/voice');
  });
  app.post('/sites/:id/voice/retry-failed', loadSite, (req, res) => {
    const r = db.prepare("UPDATE voice_log SET status = 'queued', reason = NULL, due_at = ? WHERE site_id = ? AND status = 'failed'").run(time.now(), req.site.id);
    flash(req, 'ok', `${r.changes}টি ভয়েস কল আবার লাইনে রাখা হয়েছে`);
    back(req, res, '/voice');
  });

  // ---------- SMS লগ ----------
  app.get('/sites/:id/sms', loadSite, (req, res) => {
    const s = req.site;
    const status = ['queued', 'sent', 'dry_run', 'failed', 'skipped'].includes(req.query.status) ? req.query.status : '';
    const rows = db
      .prepare(`SELECT * FROM sms_log WHERE site_id = ? ${status ? 'AND status = ?' : ''} ORDER BY id DESC LIMIT 300`)
      .all(...(status ? [s.id, status] : [s.id]));
    const f = [['', 'সব'], ['queued', 'লাইনে'], ['sent', 'পাঠানো'], ['dry_run', 'টেস্ট'], ['failed', 'ব্যর্থ'], ['skipped', 'বাদ']];
    render(
      req,
      res,
      'SMS লগ',
      `${siteTabs(s, '/sms')}
<div class="card"><div class="row" style="justify-content:space-between"><div class="row">${f
        .map(([k, l]) => `<a class="btn small ${status === k ? '' : 'ghost'}" href="/sites/${s.id}/sms${k ? `?status=${k}` : ''}">${l}</a>`)
        .join('')}</div>
<form method="post" action="/sites/${s.id}/sms/retry-failed"><button class="btn small ghost">সব ব্যর্থ SMS আবার চেষ্টা</button></form></div></div>
<div class="card">${smsTable(rows, { actions: true, siteId: s.id })}<p class="help">সর্বশেষ ৩০০টি দেখানো হচ্ছে।</p></div>`
    );
  });
  app.post('/sites/:id/sms/:sid/retry', loadSite, (req, res) => {
    db.prepare("UPDATE sms_log SET status = 'queued', reason = NULL, due_at = ? WHERE id = ? AND site_id = ? AND status = 'failed'").run(time.now(), Number(req.params.sid), req.site.id);
    flash(req, 'ok', 'আবার লাইনে রাখা হয়েছে');
    back(req, res, '/sms');
  });
  app.post('/sites/:id/sms/:sid/cancel', loadSite, (req, res) => {
    db.prepare("UPDATE sms_log SET status = 'skipped', reason = 'হাতে বাতিল করা হয়েছে', sent_at = ? WHERE id = ? AND site_id = ? AND status = 'queued'").run(time.now(), Number(req.params.sid), req.site.id);
    back(req, res, '/sms');
  });
  app.post('/sites/:id/sms/retry-failed', loadSite, (req, res) => {
    const r = db.prepare("UPDATE sms_log SET status = 'queued', reason = NULL, due_at = ? WHERE site_id = ? AND status = 'failed'").run(time.now(), req.site.id);
    flash(req, 'ok', `${r.changes}টি SMS আবার লাইনে রাখা হয়েছে`);
    back(req, res, '/sms');
  });

  // ---------- ইভেন্ট ----------
  app.get('/sites/:id/events', loadSite, (req, res) => {
    const rows = db.prepare('SELECT * FROM events WHERE site_id = ? ORDER BY id DESC LIMIT 200').all(req.site.id);
    render(
      req,
      res,
      'ইভেন্ট',
      `${siteTabs(req.site, '/events')}<div class="card"><h2>ইভেন্ট ও ত্রুটি</h2><div class="scroll"><table><tr><th>সময়</th><th>ধরন</th><th>বিবরণ</th></tr>
${rows.map((e) => `<tr><td class="nowrap">${esc(e.created_at)}</td><td>${e.level === 'error' ? '<span class="pill red">ত্রুটি</span>' : '<span class="pill gray">তথ্য</span>'}</td><td>${esc(e.message)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">কিছু নেই</td></tr>'}
</table></div></div>`
    );
  });

  // ---------- সেটিংস ----------
  app.get('/sites/:id/settings', loadSite, (req, res) => {
    const s = req.site;
    const groups = [
      ['সাধারণ', ['name', 'enabled', 'dry_run']],
      ['mConnex', ['mconnex_login', 'mconnex_password', 'hotlines']],
      ['কল চেক', ['poll_min_minutes', 'poll_max_minutes', 'overlap_min_minutes', 'overlap_max_minutes', 'live_window_max_minutes', 'slice_minutes', 'recheck_minutes', 'recheck2_hours', 'backlog_max_hours', 'page_limit', 'request_timeout_minutes']],
      ['SMS-এর নিয়ম', ['max_missed_age_minutes', 'sms_delay_minutes', 'skip_if_answered', 'agent_sticky_days', 'cooldown_days', 'quiet_start', 'quiet_end', 'mobile_only', 'max_sms_per_run']],
      ['SMS কোম্পানি', ['sms_provider', 'sms_api_url', 'sms_sender_id', 'sms_client_id', 'sms_client_secret', 'sms_api_key']],
      ['SMS-এর লেখা', ['sms_template']],
      ['রিসিভড কল', ['received_sms_enabled', 'received_sms_template', 'received_sms_delay_minutes', 'received_cooldown_days', 'received_voice_enabled', 'received_voice_audio_id', 'received_voice_delay_minutes']],
      ['Google Sheet ব্যাকআপ', ['sheet_enabled', 'sheet_webhook_url', 'sheet_secret']],
      ['অন্য CRM-এর জন্য API', ['api_enabled', 'api_key', 'push_url']],
      ['ভয়েস কল', ['voice_enabled', 'voice_api_url', 'voice_api_token', 'voice_caller_id', 'voice_audio_id', 'voice_delay_minutes', 'voice_after_sms_minutes', 'voice_cooldown_days', 'voice_max_per_run']],
    ];
    const byKey = Object.fromEntries(dbm.SITE_SETTINGS.map((x) => [x.key, x]));
    const body = `${siteTabs(s, '/settings')}<form method="post" action="/sites/${s.id}/settings">
${groups
  .map(
    ([title, keys]) => `<div class="card"><h2>${title}</h2>${
      title === 'Google Sheet ব্যাকআপ'
        ? `<div class="warn" style="display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap"><span>প্রথমবার? Google Sheet-এ স্ক্রিপ্ট বসানোর ধাপ আর কপি করার কোড সেটআপ গাইডে আছে।</span><a class="btn small" href="/sites/${s.id}/sheet-guide" target="_blank" rel="noopener">সেটআপ গাইড ও স্ক্রিপ্ট খুলুন →</a></div>`
        : title === 'অন্য CRM-এর জন্য API'
          ? `<div class="warn" style="display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap"><span>API Key বানানো, পরীক্ষা করা আর CRM-এর ডেভেলপারের জন্য নির্দেশনা API গাইডে আছে।</span><a class="btn small" href="/sites/${s.id}/api-guide">API গাইড ও Key →</a></div>`
          : ''
    }<div class="form-grid">${keys.map((k) => settingField(byKey[k], s[k])).join('')}</div></div>`
  )
  .join('')}
<button class="btn">সেটিংস সেভ করুন</button></form>
<div class="card" style="margin-top:30px;border-color:var(--red-bg)"><h2>সাইট মুছে ফেলা</h2><p class="help">এই সাইটের সব এজেন্ট, কলার আর SMS লগ মুছে যাবে, ফেরত আনা যাবে না।</p>
<form method="post" action="/sites/${s.id}/delete" onsubmit="return confirm('সত্যিই ${esc(s.name)} মুছে ফেলবেন? সব ডেটা চলে যাবে।')"><button class="btn danger">সাইট মুছুন</button></form></div>`;
    render(req, res, 'সেটিংস', body);
  });

  app.post('/sites/:id/settings', loadSite, (req, res) => {
    const sets = [];
    const vals = [];
    const errors = [];
    for (const s of dbm.SITE_SETTINGS) {
      let v = req.body[s.key];
      if (Array.isArray(v)) v = v[v.length - 1]; // checkbox: hidden 0 + checked 1
      if (v === undefined) continue;
      if (s.type === 'secret') {
        if (!String(v).trim()) continue; // খালি রাখলে আগেরটাই থাকবে
        v = String(v).trim();
        if (s.key === 'api_key' && v.length < api.MIN_KEY) {
          errors.push(`API Key কমপক্ষে ${api.MIN_KEY} অক্ষরের হতে হবে — API গাইডের "API Key বানান" বোতাম ব্যবহার করুন`);
          continue;
        }
      } else if (s.type === 'bool') v = v === '1' ? 1 : 0;
      else if (s.type === 'int') {
        const n = Math.round(Number(v));
        if (!Number.isFinite(n) || n < s.min || n > s.max) {
          errors.push(`${s.label}: ${s.min} থেকে ${s.max} এর মধ্যে দিন`);
          continue;
        }
        v = n;
      } else if (s.type === 'url') {
        v = String(v).trim();
        if (v && !/^https?:\/\/[^\s]+$/i.test(v)) {
          errors.push(`${s.label}: http:// বা https:// দিয়ে শুরু হওয়া সঠিক লিংক দিন`);
          continue;
        }
      } else if (s.type === 'select') {
        if (!s.options.some(([o]) => o === v)) continue;
      } else if (s.type === 'time') {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
          errors.push(`${s.label}: সময় ঠিক নেই`);
          continue;
        }
      } else v = String(v).trim();
      if (s.key === 'name' && !v) continue;
      if (s.key === 'mconnex_login' && v !== req.site.mconnex_login) {
        sets.push('mconnex_token = NULL');
      }
      sets.push(`${s.key} = ?`);
      vals.push(v);
    }
    if (req.body.mconnex_password && String(req.body.mconnex_password).trim()) sets.push('mconnex_token = NULL');
    if (sets.length) db.prepare(`UPDATE sites SET ${[...new Set(sets)].join(', ')} WHERE id = ?`).run(...vals, req.site.id);
    flash(req, errors.length ? 'err' : 'ok', errors.length ? `বাকিগুলো সেভ হয়েছে, তবে: ${errors.join('; ')}` : 'সেটিংস সেভ হয়েছে');
    back(req, res, '/settings');
  });

  app.post('/sites/:id/delete', loadSite, (req, res) => {
    db.prepare('DELETE FROM sites WHERE id = ?').run(req.site.id);
    flash(req, 'ok', 'সাইট মুছে ফেলা হয়েছে');
    res.redirect('/');
  });

  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).send(layout({ title: 'ত্রুটি', body: `<div class="card"><h2>কিছু একটা ভুল হয়েছে</h2><p>${esc(err.message)}</p><a href="/">ফিরে যান</a></div>`, user: true }));
  });

  return app;
}

if (require.main === module) {
  dbm.init();
  if (!process.env.ADMIN_PASSWORD && !dbm.get().prepare("SELECT 1 FROM app_settings WHERE key = 'admin_password'").get()) console.warn('সতর্কতা: .env ফাইলে ADMIN_PASSWORD দেওয়া নেই — প্যানেলে লগইন করা যাবে না');
  const port = Number(process.env.PORT) || 3100;
  createApp().listen(port, () => console.log(`প্যানেল চলছে: http://localhost:${port}`));
  engine.start();
  sheet.start();
  api.start();
  // প্রতিদিনের ডেটাবেস ব্যাকআপ (data/backups/)
  const backup = () => dbm.backupIfDue().then((f) => f && console.log(`ব্যাকআপ: ${f}`)).catch((e) => console.error('ব্যাকআপ ব্যর্থ:', e.message));
  setTimeout(backup, 60 * 1000);
  setInterval(backup, 60 * 60 * 1000);
}

module.exports = { createApp };
