// mConnex প্যানেলের ভেতরের API — ব্রাউজার যে রিকোয়েস্টগুলো পাঠায়, ঠিক সেগুলোই।
const { Agent, fetch } = require('undici');
const dbm = require('./db');

function baseUrl() {
  return (process.env.MCONNEX_BASE_URL || 'https://mconnex.ebsbd.com/blmconnexapi/api/v1').replace(/\/+$/, '');
}

const HEADERS = {
  Accept: 'application/json;charset=UTF-8',
  'Content-Type': 'application/json;charset=UTF-8',
  Origin: 'https://mconnex.ebsbd.com',
  Referer: 'https://mconnex.ebsbd.com/',
};

class AuthError extends Error {}

// mConnex অনেক ধীর (কয়েক মিনিটও লাগে)। Node-এর নিজস্ব fetch ৫ মিনিটে নিজে থেকে কেটে দেয়,
// তাই undici-র Agent দিয়ে সেই সীমা তুলে দিয়ে শুধু নিজেদের সময়সীমা রাখা হয়েছে।
const agent = new Agent({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 30000 }, keepAliveTimeout: 10000 });

// সাইটের সেটিংস থেকে সময়সীমা (মিনিট); টেস্টের জন্য MCONNEX_TIMEOUT_MS দিয়ে বদলানো যায়
function timeoutMs(site) {
  if (process.env.MCONNEX_TIMEOUT_MS) return Math.max(1000, Number(process.env.MCONNEX_TIMEOUT_MS));
  return Math.max(1, Number(site && site.request_timeout_minutes) || 10) * 60 * 1000;
}

function describe(ms) {
  return ms >= 60000 ? `${Math.round(ms / 60000)} মিনিটেও` : `${Math.round(ms / 1000)} সেকেন্ডেও`;
}

async function request(url, options = {}, step = 'mConnex', site = null) {
  const limit = timeoutMs(site);
  let res;
  let text;
  try {
    res = await fetch(url, { ...options, dispatcher: agent, signal: AbortSignal.timeout(limit) });
    text = await res.text();
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new Error(`${step}: ${describe(limit)} mConnex উত্তর দেয়নি — সেটিংসে "mConnex-এর উত্তরের জন্য সর্বোচ্চ অপেক্ষা" বাড়িয়ে দেখুন`);
    }
    const code = e.cause?.code || e.code || e.message;
    if (/CONNECT_TIMEOUT|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/.test(code)) {
      throw new Error(`${step}: mConnex-এর সার্ভারে এখন ঢোকা যাচ্ছে না (${code}) — কয়েক মিনিট পরে নিজে আবার চেষ্টা করবে`);
    }
    throw new Error(`${step}: mConnex-এ পৌঁছানো যায়নি (${code})`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (res.status === 401 || res.status === 403) throw new AuthError(`mConnex ${res.status}`);
  if (!res.ok) {
    if ([502, 503, 504].includes(res.status)) {
      throw new Error(`${step}: mConnex-এর সার্ভার সাময়িকভাবে উত্তর দিচ্ছে না (HTTP ${res.status}) — কয়েক মিনিট পরে নিজে আবার চেষ্টা করবে`);
    }
    const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`${step}: mConnex HTTP ${res.status}${plain ? ` — ${plain}` : ''}`);
  }
  if (!body) throw new Error(`mConnex অপ্রত্যাশিত উত্তর: ${text.slice(0, 200)}`);
  return body;
}

async function login(site) {
  if (!site.mconnex_login || !site.mconnex_password) {
    throw new Error('mConnex লগইন নাম বা পাসওয়ার্ড সেটিংসে দেওয়া নেই');
  }
  const body = await request(`${baseUrl()}/user/login`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ loginName: site.mconnex_login, password: site.mconnex_password }),
  }, 'লগইন', site).catch((e) => {
    if (e instanceof AuthError) throw new Error('mConnex লগইন ব্যর্থ — নাম বা পাসওয়ার্ড ভুল');
    throw e;
  });
  if (!body.success || !body.token) {
    throw new Error(`mConnex লগইন ব্যর্থ: ${body.message || 'টোকেন পাওয়া যায়নি'}`);
  }
  dbm.get().prepare('UPDATE sites SET mconnex_token = ? WHERE id = ?').run(body.token, site.id);
  site.mconnex_token = body.token;
  return { token: body.token, user: body.user || {} };
}

function reportUrl({ page, limit, startDate, endDate }) {
  const q = [
    ['page', page],
    ['limit', limit],
    ['reportType', 'incoming_call_history'],
    ['startDate', startDate],
    ['endDate', endDate],
    ['search', ''],
  ]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
  return `${baseUrl()}/company/user-report?${q}`;
}

async function fetchPage(site, params) {
  if (!site.mconnex_token) await login(site);
  const doFetch = () =>
    request(reportUrl(params), {
      headers: { ...HEADERS, Authorization: `Bearer ${site.mconnex_token}` },
    }, `কল রিপোর্ট (পেজ ${params.page})`, site);
  let body;
  try {
    body = await doFetch();
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    await login(site); // টোকেনের মেয়াদ শেষ — আবার লগইন করে একবার চেষ্টা
    body = await doFetch();
  }
  if (body.success === false) {
    const msg = String(body.message || '');
    if (/unauth|token|login/i.test(msg)) {
      await login(site);
      body = await doFetch();
    } else {
      throw new Error(`mConnex রিপোর্ট ব্যর্থ: ${msg}`);
    }
  }
  return { rows: Array.isArray(body.cdr) ? body.cdr : [], total: Number(body.total) || 0 };
}

// নির্দিষ্ট সময়ের মধ্যের সব কল (সব পেজ মিলিয়ে)
async function fetchCalls(site, startDate, endDate, { onPage } = {}) {
  const limit = Math.min(500, Math.max(10, Number(site.page_limit) || 100));
  const all = [];
  const seen = new Set();
  let total = 0;
  let pageSize = null;
  for (let page = 1; page <= 200; page++) {
    const { rows, total: t } = await fetchPage(site, { page, limit, startDate, endDate });
    if (t > 0) total = t;
    const fresh = rows.filter((r) => {
      const k = r && r.linkedId != null ? String(r.linkedId) : JSON.stringify(r);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    all.push(...fresh);
    if (onPage) onPage({ page, rows: rows.length, total, got: all.length });
    // খালি পেজ, বা আগের পেজেরই কল আবার এলে (mConnex পেজ নম্বর মানছে না) — শেষ
    if (!rows.length || !fresh.length) break;
    // mConnex অনেক সময় চাওয়ার চেয়ে কম কল দেয় (যেমন ৫০০ চাইলে ১০০) — তাই "মোট" সংখ্যা দেখে থামা,
    // শুধু পেজ ছোট দেখে নয়
    if (pageSize === null) pageSize = rows.length;
    if (total > 0) {
      if (all.length >= total) break;
    } else if (rows.length < pageSize) {
      break;
    }
  }
  return all;
}

module.exports = { login, fetchCalls, reportUrl };
