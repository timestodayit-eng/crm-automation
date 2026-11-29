// অটোমেটিক ভয়েস কল — Softcents Voice SMS BD (vsms.softcents.com)
// আগে থেকে আপলোড ও অনুমোদিত অডিও (audio_id) নির্দিষ্ট Caller ID (caller_id) থেকে বাজানো হয়।
// call() একই রকম উত্তর দেয়: { ok, callId?, error?, raw, fatal?, retry? }
const { localNumber } = require('./sms');

const DEFAULT_URL = 'https://vsms.softcents.com/api';

// ওদের ডকুমেন্টের "API Response Code Reference" অনুযায়ী
const ERRORS = {
  2001: 'API Token দেওয়া নেই',
  2002: 'API Token ভুল বা মেয়াদ শেষ — Softcents ভয়েস প্যানেল থেকে নতুন Token নিন',
  2003: 'সার্ভারের IP অনুমোদিত তালিকায় নেই — ভয়েস প্যানেলের IP Whitelist-এ VPS-এর IP যোগ করুন',
  2004: 'caller_id, audio_id বা নাম্বার দেওয়া নেই',
  2005: 'Caller ID ভুল বা বন্ধ — "Caller ID ও অডিও তালিকা" থেকে সঠিক ID নিন',
  2006: 'নাম্বারটা সঠিক বাংলাদেশি মোবাইল নাম্বার নয়',
  2007: 'অডিও ID ভুল বা এখনো অনুমোদিত হয়নি',
  2008: 'OTP কোড ভুল (৪–১০ সংখ্যার হতে হবে)',
  2009: 'অডিও ফাইল চলবে না — শুধু MP3 বা WAV, সর্বোচ্চ ১০ MB',
  3000: 'ভয়েস ব্যালেন্স শেষ — রিচার্জ করুন',
  3001: 'ভয়েস অ্যাকাউন্ট চালু নেই বা অনুমোদনের অপেক্ষায়',
  3002: 'অ্যাকাউন্টে কোনো রেট/ট্যারিফ সেট করা নেই — Softcents-কে জানান',
  4000: 'অপারেটরের গেটওয়ে সময়মতো উত্তর দেয়নি — পরে নিজে আবার চেষ্টা করবে',
  4001: 'লাইন ব্যস্ত (একসাথে অনেক কল) — পরে নিজে আবার চেষ্টা করবে',
  5000: 'Softcents-এর ভেতরের ত্রুটি — পরে নিজে আবার চেষ্টা করবে',
};
const FATAL = new Set([2001, 2002, 2003, 2004, 2005, 2007, 3000, 3001, 3002]); // বাকিগুলো চেষ্টা করে লাভ নেই
const RETRY = new Set([4000, 4001, 5000]); // সাময়িক — পরে আবার

const CALL_STATUS = {
  initiated: 'পাঠানো হয়েছে',
  ringing: 'রিং হচ্ছে',
  in_progress: 'কথা চলছে',
  completed: 'ধরেছে, শুনেছে',
  no_answer: 'ধরেনি',
  busy: 'ব্যস্ত/কেটে দিয়েছে',
  failed: 'যায়নি',
};
const FINAL_STATUS = new Set(['completed', 'no_answer', 'busy', 'failed']);

function baseUrl(site) {
  const own = String((site && site.voice_api_url) || '').trim();
  const u = /^https?:\/\//i.test(own) ? own.split(/[?#]/)[0] : process.env.VOICE_API_URL || DEFAULT_URL;
  // কেউ পুরো .../calls বা .../calls/send লিংক দিলেও মূল অংশটুকু নেওয়া হয়
  return u.replace(/\/+$/, '').replace(/\/calls(\/send)?$/i, '');
}

function headers(site) {
  return {
    Authorization: `Bearer ${site.voice_api_token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
}

function missingConfig(site) {
  if (!site.voice_api_token) return 'ভয়েস API Token সেটিংসে দেওয়া নেই';
  if (!/^\d+$/.test(String(site.voice_caller_id || '').trim())) return 'ভয়েস Caller ID (সংখ্যা) সেটিংসে দেওয়া নেই';
  if (!/^\d+$/.test(String(site.voice_audio_id || '').trim())) return 'ভয়েস অডিও ID (সংখ্যা) সেটিংসে দেওয়া নেই';
  return null;
}

async function readJson(res) {
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* JSON নয় */
  }
  return { text, body };
}

function plain(text) {
  return String(text || '')
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

// ওদের ত্রুটির উত্তরে "errors" অংশে বিস্তারিত কারণ থাকে (যেমন কোন ঘর ভুল)
function details(body) {
  if (!body || !body.errors || typeof body.errors !== 'object') return '';
  return Object.values(body.errors).flat().map(String).join(' ').slice(0, 300);
}

function explain(res, text, body) {
  const code = body ? Number(body.code) : NaN;
  const more = details(body);
  const msg = (body && body.message) || `HTTP ${res.status}${plain(text) ? ` — ${plain(text)}` : ''}`;
  const theirs = more && !msg.includes(more) ? `${msg} — ${more}` : msg;
  const ours = ERRORS[code];
  const error = `ভয়েস: ${ours ? `${ours} (${theirs})` : theirs}${Number.isFinite(code) ? ` [কোড ${code}]` : ''}`;
  const retry = RETRY.has(code) || (!Number.isFinite(code) && res.status >= 500);
  const fatal = FATAL.has(code) || (!Number.isFinite(code) && [401, 402, 403, 404].includes(res.status));
  return { error, fatal, retry };
}

async function call(site, number) {
  const missing = missingConfig(site);
  if (missing) return { ok: false, error: missing, raw: '', fatal: true };
  const params = {
    caller_id: Number(String(site.voice_caller_id).trim()),
    audio_id: Number(String(site.voice_audio_id).trim()),
    phone_number: localNumber(number),
  };
  try {
    let res = await fetch(`${baseUrl(site)}/calls`, {
      method: 'POST',
      headers: headers(site),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(30000),
    });
    // POST-এর ঠিকানা না পেলে ওদের "Browser GET URL" পদ্ধতিতে একবার চেষ্টা
    if (res.status === 404 || res.status === 405) {
      await res.text().catch(() => {});
      const qs = new URLSearchParams({ api_key: site.voice_api_token, ...params });
      res = await fetch(`${baseUrl(site)}/calls/send?${qs}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(30000),
      });
    }
    const { text, body } = await readJson(res);
    const raw = text.slice(0, 500);
    const data = body && body.data;
    const code = body ? Number(body.code) : NaN;
    if (res.ok && body && body.status !== 'error' && (code === 1000 || (data && data.id))) {
      return { ok: true, callId: data && (data.id ?? data.uuid), callStatus: data && data.status, raw };
    }
    return { ok: false, raw, ...explain(res, text, body) };
  } catch (e) {
    return { ok: false, error: `ভয়েস সার্ভারে পৌঁছানো যায়নি: ${e.cause?.code || e.message}`, raw: '', fatal: true, retry: true };
  }
}

async function getJson(site, path) {
  const missing = site.voice_api_token ? null : 'ভয়েস API Token সেটিংসে দেওয়া নেই';
  if (missing) return { ok: false, error: missing };
  try {
    const res = await fetch(`${baseUrl(site)}${path}`, { headers: headers(site), signal: AbortSignal.timeout(30000) });
    const { text, body } = await readJson(res);
    if (res.ok && body && body.status !== 'error') return { ok: true, body };
    return { ok: false, error: explain(res, text, body).error };
  } catch (e) {
    return { ok: false, error: `ভয়েস সার্ভারে পৌঁছানো যায়নি: ${e.cause?.code || e.message}` };
  }
}

async function balance(site) {
  const r = await getJson(site, '/account/balance');
  if (!r.ok) return r;
  const d = r.body.data || r.body;
  return { ok: true, text: `${d.balance} টাকা${d.pulse_rate ? ` (প্রতি ${d.pulse_duration || ''} সেকেন্ড ${d.pulse_rate} টাকা)` : ''}` };
}

// Caller ID আর অনুমোদিত অডিওর তালিকা — সেটিংসে কোন ID বসাতে হবে তা জানতে
async function lists(site) {
  const [c, a] = await Promise.all([getJson(site, '/callers?per_page=100'), getJson(site, '/audio?per_page=100')]);
  if (!c.ok) return c;
  if (!a.ok) return a;
  const callers = (c.body.data || []).map((x) => `${x.id} = ${x.caller_number}${x.enabled === false ? ' (বন্ধ)' : ''}`);
  const audios = (a.body.data || []).map(
    (x) => `${x.id} = ${x.name}${x.duration ? ` (${x.duration} সেকেন্ড)` : ''}${x.approval && x.approval !== 'approved' ? ` — ${x.approval}` : ''}`
  );
  return { ok: true, callers, audios };
}

// পুরো তালিকা (প্যানেলের অডিও পেজের জন্য)
async function listAll(site) {
  const [c, a] = await Promise.all([getJson(site, '/callers?per_page=100'), getJson(site, '/audio?per_page=100')]);
  if (!c.ok) return c;
  if (!a.ok) return a;
  return { ok: true, callers: c.body.data || [], audios: a.body.data || [] };
}

// নতুন অডিও আপলোড (MP3/WAV, সর্বোচ্চ ১০ MB) — Softcents অনুমোদন দিলে কলে ব্যবহার করা যায়
async function uploadAudio(site, { name, buffer, filename, mimetype }) {
  if (!site.voice_api_token) return { ok: false, error: 'ভয়েস API Token সেটিংসে দেওয়া নেই' };
  const form = new FormData();
  form.append('name', name);
  form.append('type', 'upload');
  form.append('file', new Blob([buffer], { type: mimetype || 'audio/mpeg' }), filename);
  try {
    const res = await fetch(`${baseUrl(site)}/audio`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${site.voice_api_token}`, Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(120000),
    });
    const { text, body } = await readJson(res);
    if (res.ok && body && body.status !== 'error') {
      const d = body.data || {};
      return { ok: true, id: d.id, approval: d.approval || d.status || '' };
    }
    return { ok: false, error: explain(res, text, body).error };
  } catch (e) {
    return { ok: false, error: `ভয়েস সার্ভারে পৌঁছানো যায়নি: ${e.cause?.code || e.message}` };
  }
}

// কলের অবস্থা (ধরেছে/ধরেনি, কত সেকেন্ড, খরচ) — id → { status, duration, billDuration, cost }
// ওদের কল ইতিহাস নতুন থেকে পুরনো ক্রমে পাতায় পাতায় আসে। যে কলগুলোর ফল জানা দরকার (ids),
// সেগুলো সব পাওয়া না যাওয়া পর্যন্ত (সর্বোচ্চ maxPages পাতা) পরের পাতা দেখা হয়।
async function statuses(site, ids = [], { maxPages = 10 } = {}) {
  const want = new Set(ids.map(String));
  const map = new Map();
  for (let page = 1; page <= maxPages; page++) {
    const r = await getJson(site, `/calls?per_page=100&page=${page}`);
    if (!r.ok) return page === 1 ? r : { ok: true, map };
    const rows = Array.isArray(r.body.data) ? r.body.data : [];
    for (const x of rows) {
      const v = {
        status: x.status,
        duration: Number(x.duration) || 0,
        billDuration: Number(x.bill_duration) || 0,
        cost: x.cost !== undefined && x.cost !== null && x.cost !== '' ? String(x.cost) : null,
      };
      for (const k of [x.id, x.uuid]) {
        if (k === undefined || k === null) continue;
        map.set(String(k), v);
        want.delete(String(k));
      }
    }
    const meta = r.body.meta || {};
    const last = Number(meta.last_page) || (rows.length < 100 ? page : Infinity);
    if (!want.size || !rows.length || page >= last) break;
  }
  return { ok: true, map };
}
const recentStatuses = (site) => statuses(site, [], { maxPages: 1 });

module.exports = { call, balance, lists, listAll, uploadAudio, statuses, recentStatuses, missingConfig, baseUrl, CALL_STATUS, FINAL_STATUS };
