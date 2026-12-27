// অন্য CRM-এর জন্য API — দুইভাবে ডেটা নেওয়া যায়:
// ১) টেনে নেওয়া (pull): CRM নিজে GET /api/v1/calls ইত্যাদি ডাকে, "after" দিয়ে শুধু নতুন/বদলানো সারি পায়
// ২) ঠেলে দেওয়া (push/webhook): নতুন বা বদলানো সারি এলেই কয়েক সেকেন্ডের মধ্যে CRM-এর ঠিকানায় POST হয়
// দুটোতেই সারির চেহারা এক। প্রতিটা সাইটের আলাদা API Key; Key দিয়েই বোঝা যায় কোন সাইট।
const crypto = require('crypto');
const express = require('express');
const dbm = require('./db');
const time = require('./time');

const MAX_LIMIT = 1000;
const MIN_KEY = 20;
const pushing = new Set();

const newKey = () => `mc_${crypto.randomBytes(24).toString('hex')}`;

function siteByKey(key) {
  if (!key || key.length < MIN_KEY) return null;
  const a = Buffer.from(key);
  for (const s of dbm.get().prepare("SELECT * FROM sites WHERE api_enabled = 1 AND api_key != ''").all()) {
    const b = Buffer.from(String(s.api_key));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return s;
  }
  return null;
}

// ---------- সারির চেহারা ----------
const kindOf = (st) => (/missed/i.test(st) ? 'missed' : /answer/i.test(st) ? 'answered' : 'other');
const officer = (a) => (a ? { name: a.name, number: a.number, whatsapp: a.whatsapp || a.number } : null);

function callRows(site, rows) {
  const d = dbm.get();
  const byLine = d.prepare('SELECT name, number, whatsapp FROM agents WHERE site_id = ? AND mconnex_number = ? ORDER BY active DESC, id LIMIT 1');
  const byCaller = d.prepare('SELECT a.name, a.number, a.whatsapp FROM callers c JOIN agents a ON a.id = c.agent_id WHERE c.site_id = ? AND c.number = ?');
  return rows.map((r) => {
    const status = kindOf(r.status);
    const line = String(r.called || '').replace(/^\+?88/, '');
    // রিসিভড কলে যে অফিসার ধরেছেন; মিসড কলে কলারকে যে অফিসার দেওয়া হয়েছে
    const ag = (status === 'answered' && byLine.get(site.id, line)) || byCaller.get(site.id, r.caller) || null;
    return {
      id: r.linked_id,
      date: r.call_date,
      caller: r.caller,
      called: r.called,
      status,
      total_seconds: r.total_duration ?? 0,
      talk_seconds: r.answered_duration ?? 0,
      officer: officer(ag),
      received_at: r.created_at,
    };
  });
}

const smsRow = (r) => ({
  id: r.id,
  caller: r.caller,
  for: r.kind === 'received' ? 'answered_call' : 'missed_call',
  status: r.status, // queued | sent | dry_run | failed | skipped
  call_date: r.missed_at || null,
  sent_at: r.sent_at || null,
  officer: r.agent_name ? { name: r.agent_name, number: r.agent_number } : null,
  message: r.message || null,
  reason: r.reason || null,
});

const voiceRow = (r) => ({
  id: r.id,
  caller: r.caller,
  for: r.kind === 'received' ? 'answered_call' : 'missed_call',
  status: r.status, // queued | called | dry_run | failed | skipped
  result: r.call_status || null, // completed | no_answer | busy | failed | ...
  listened_seconds: r.duration || 0,
  cost: r.cost || null,
  call_date: r.missed_at || null,
  called_at: r.sent_at || null,
  reason: r.reason || null,
});

// ---------- "after"-এর পরের সারি ----------
// কলের কার্সর rowid: mConnex কোনো কল পরে বদলালে (মিসড → রিসিভ) সারিটা নতুন rowid পায়, তাই আবার আসে — id একই থাকে
function callsAfter(site, after, limit, date) {
  const d = dbm.get();
  const where = date ? ' AND call_date >= ? AND call_date <= ?' : '';
  const args = date ? [`${date} 00:00:00`, `${date} 23:59:59`] : [];
  const raw = d.prepare(`SELECT rowid, * FROM calls WHERE site_id = ? AND rowid > ?${where} ORDER BY rowid LIMIT ?`).all(site.id, after, ...args, limit + 1);
  const more = raw.length > limit;
  const page = raw.slice(0, limit);
  return { rows: callRows(site, page), next: page.length ? page[page.length - 1].rowid : after, more };
}

function logAfter(table, toRow) {
  return (site, after, limit) => {
    const raw = dbm.get().prepare(`SELECT * FROM ${table} WHERE site_id = ? AND sheet_rev > ? ORDER BY sheet_rev LIMIT ?`).all(site.id, after, limit + 1);
    const more = raw.length > limit;
    const page = raw.slice(0, limit);
    return { rows: page.map(toRow), next: page.length ? page[page.length - 1].sheet_rev : after, more };
  };
}
const FEEDS = { calls: callsAfter, sms: logAfter('sms_log', smsRow), voice: logAfter('voice_log', voiceRow) };

// ---------- টেনে নেওয়ার API ----------
function router() {
  const r = express.Router();
  r.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    const site = siteByKey(m ? m[1].trim() : String(req.headers['x-api-key'] || ''));
    if (!site) return res.status(401).json({ ok: false, error: 'invalid_api_key', message: 'Send the site API key as "Authorization: Bearer <key>"' });
    req.site = site;
    next();
  });
  const num = (v, def, max) => Math.min(max, Math.max(0, Math.floor(Number(v)) || def));
  for (const name of Object.keys(FEEDS)) {
    r.get(`/${name}`, (req, res) => {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : null;
      const out = FEEDS[name](req.site, num(req.query.after, 0, Number.MAX_SAFE_INTEGER), num(req.query.limit, 200, MAX_LIMIT) || 200, date);
      res.json({ ok: true, site: req.site.name, type: name, ...out });
    });
  }
  // একজন কলারের সব তথ্য এক ডাকে
  r.get('/callers/:number', (req, res) => {
    const d = dbm.get();
    const number = String(req.params.number).replace(/\D/g, '').replace(/^88/, '');
    const c = d.prepare('SELECT * FROM callers WHERE site_id = ? AND number = ?').get(req.site.id, number);
    const calls = d.prepare('SELECT rowid, * FROM calls WHERE site_id = ? AND caller = ? ORDER BY call_date DESC LIMIT 100').all(req.site.id, number);
    if (!c && !calls.length) return res.status(404).json({ ok: false, error: 'not_found' });
    const ag = c && c.agent_id ? d.prepare('SELECT name, number, whatsapp FROM agents WHERE id = ?').get(c.agent_id) : null;
    res.json({
      ok: true,
      caller: { number, officer: officer(ag), officer_since: (c && c.agent_since) || null, first_seen: (c && c.first_seen) || null },
      calls: callRows(req.site, calls),
      sms: d.prepare('SELECT * FROM sms_log WHERE site_id = ? AND caller = ? ORDER BY id DESC LIMIT 100').all(req.site.id, number).map(smsRow),
      voice: d.prepare('SELECT * FROM voice_log WHERE site_id = ? AND caller = ? ORDER BY id DESC LIMIT 100').all(req.site.id, number).map(voiceRow),
    });
  });
  r.get('/officers', (req, res) => {
    const rows = dbm.get().prepare('SELECT name, number, whatsapp, mconnex_number, active FROM agents WHERE site_id = ? ORDER BY sort_order, id').all(req.site.id);
    res.json({ ok: true, rows: rows.map((a) => ({ ...officer(a), line: a.mconnex_number || null, active: !!a.active })) });
  });
  r.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));
  return r;
}

// ---------- ঠেলে দেওয়া (webhook) ----------
const PUSH_COLS = { calls: 'push_calls_cursor', sms: 'push_sms_cursor', voice: 'push_voice_cursor' };

async function post(site, payload) {
  const res = await fetch(String(site.push_url).trim(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${site.api_key}` },
    body: JSON.stringify(payload),
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`CRM উত্তর দিয়েছে HTTP ${res.status}`);
}

async function pushSite(siteId, { test = false } = {}) {
  if (pushing.has(siteId)) return { busy: true };
  const d = dbm.get();
  const site = d.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site || !/^https?:\/\//i.test(String(site.push_url || '')) || !site.api_key) return { skipped: true };
  if (!site.api_enabled && !test) return { skipped: true };
  pushing.add(siteId);
  const sent = { calls: 0, sms: 0, voice: 0 };
  try {
    if (test) await post(site, { site: site.name, type: 'ping', rows: [], sent_at: time.now() });
    for (const type of Object.keys(FEEDS)) {
      for (let b = 0; b < 20; b++) {
        const cur = Number(d.prepare(`SELECT ${PUSH_COLS[type]} c FROM sites WHERE id = ?`).get(siteId).c) || 0;
        const out = FEEDS[type](site, cur, 200);
        if (!out.rows.length) break;
        await post(site, { site: site.name, type, rows: out.rows, next: out.next, sent_at: time.now() });
        d.prepare(`UPDATE sites SET ${PUSH_COLS[type]} = ? WHERE id = ?`).run(out.next, siteId);
        sent[type] += out.rows.length;
        if (!out.more) break;
      }
    }
    const total = sent.calls + sent.sms + sent.voice;
    if (total || test || String(site.push_last_status || '').startsWith('ত্রুটি')) {
      d.prepare('UPDATE sites SET push_last_at = ?, push_last_status = ? WHERE id = ?').run(time.now(), `ঠিক আছে — ${sent.calls}টি কল, ${sent.sms}টি SMS, ${sent.voice}টি ভয়েস কলের সারি পাঠানো হয়েছে`, siteId);
    }
    return { ok: true, sent };
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? 'CRM ৩০ সেকেন্ডে উত্তর দেয়নি' : e.cause?.code ? `CRM-এ পৌঁছানো যায়নি (${e.cause.code})` : e.message;
    // একই ত্রুটি বারবার ইভেন্টে লেখা হয় না
    if (site.push_last_status !== `ত্রুটি: ${msg}`) dbm.logEvent(siteId, 'error', `CRM-এ ডেটা পাঠানো যায়নি: ${msg} — ঠিক হলে জমে থাকা সব সারি নিজে থেকে যাবে`);
    d.prepare('UPDATE sites SET push_last_at = ?, push_last_status = ? WHERE id = ?').run(time.now(), `ত্রুটি: ${msg}`, siteId);
    return { error: msg };
  } finally {
    pushing.delete(siteId);
  }
}

function pushPending(siteId) {
  const d = dbm.get();
  const s = d.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  return (
    d.prepare('SELECT COUNT(*) c FROM calls WHERE site_id = ? AND rowid > ?').get(siteId, Number(s.push_calls_cursor) || 0).c +
    d.prepare('SELECT COUNT(*) c FROM sms_log WHERE site_id = ? AND sheet_rev > ?').get(siteId, Number(s.push_sms_cursor) || 0).c +
    d.prepare('SELECT COUNT(*) c FROM voice_log WHERE site_id = ? AND sheet_rev > ?').get(siteId, Number(s.push_voice_cursor) || 0).c
  );
}

// শুরু থেকে আবার সব পাঠানো
function resetPush(siteId) {
  dbm.get().prepare('UPDATE sites SET push_calls_cursor = 0, push_sms_cursor = 0, push_voice_cursor = 0 WHERE id = ?').run(siteId);
}

function start() {
  let failStreak = 0;
  const loop = () =>
    setTimeout(async () => {
      let bad = false;
      for (const s of dbm.get().prepare("SELECT id FROM sites WHERE api_enabled = 1 AND push_url != ''").all()) {
        const r = await pushSite(s.id).catch((e) => ({ error: e.message }));
        if (r.error) bad = true;
      }
      failStreak = bad ? Math.min(failStreak + 1, 6) : 0;
      loop();
    }, (10 + failStreak * 20) * 1000); // সাধারণত ১০ সেকেন্ড পর পর; CRM বন্ধ থাকলে ধীরে ধীরে ২ মিনিট পর্যন্ত
  loop();
}

module.exports = { router, pushSite, pushPending, resetPush, start, newKey, MIN_KEY };
