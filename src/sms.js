// SMS পাঠানো — সাইটের সেটিংসে যে কোম্পানি বেছে নেওয়া আছে, সেটা দিয়ে।
// প্রতিটা কোম্পানির send() একই রকম উত্তর দেয়: { ok, error?, raw, fatal? }
// fatal = true মানে কনফিগারেশন/ব্যালেন্সের সমস্যা — এবারের বাকি SMS চেষ্টা করে লাভ নেই।

const MOBILE_RE = /^01[3-9]\d{8}$/;

// "01712345678" / "+8801712345678" / "8801712345678" → "01712345678"
function localNumber(raw) {
  let n = String(raw || '').replace(/[^\d]/g, '');
  if (n.startsWith('880')) n = n.slice(2);
  else if (n.startsWith('88') && n.length === 13) n = n.slice(2);
  return n;
}

function isMobile(raw) {
  return MOBILE_RE.test(localNumber(raw));
}

function render(template, vars) {
  return String(template || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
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

// উত্তরে কোনো বার্তা না থাকলে HTTP কোডের সাথে উত্তরের প্রথম অংশটুকু দেখানো (HTML হলে ট্যাগ বাদ দিয়ে)
function httpFallback(res, text) {
  const snippet = String(text || '')
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return `HTTP ${res.status}${snippet ? ` — ${snippet}` : ''}`;
}

// ড্যাশবোর্ডে দেওয়া API ঠিকানা (থাকলে) — সবার আগে সেটা, তারপর .env, তারপর ডিফল্ট
function siteUrl(site) {
  const u = String((site && site.sms_api_url) || '').trim();
  return /^https?:\/\//i.test(u) ? u.split(/[?#]/)[0].replace(/\/+$/, '') : '';
}

// ---------- Softcents (sms.softcents.com) ----------
// ওদের ডকুমেন্টের "API Status & Error Codes" তালিকা অনুযায়ী
const SOFTCENTS_ERRORS = {
  1001: 'Client ID বা Client Secret ভুল — Softcents প্যানেল থেকে মিলিয়ে দেখুন',
  1002: 'সার্ভারের IP অনুমোদিত তালিকায় নেই — Softcents-এর Security Settings-এ VPS-এর IP যোগ করুন',
  1003: 'প্রয়োজনীয় তথ্য বা SMS-এর লেখা খালি',
  1004: 'নাম্বারের ফরম্যাট সঠিক নয়',
  1005: 'Softcents ব্যালেন্স শেষ — রিচার্জ করুন',
  1007: 'এই Sender ID-র গেটওয়ে এখন বন্ধ — Softcents সাপোর্টে যোগাযোগ করুন',
  1008: 'অপারেটরের নেটওয়ার্কে সাময়িক সমস্যা — কিছুক্ষণ পরে নিজে আবার চেষ্টা করবে',
};
const SOFTCENTS_FATAL = new Set([1001, 1002, 1005, 1007]); // বাকি SMS চেষ্টা করে লাভ নেই
const SOFTCENTS_RETRY = new Set([1008]); // সাময়িক — ব্যর্থ না ধরে পরে আবার

const softcents = {
  label: 'Softcents',
  defaultUrl: 'https://sms.softcents.com/api/v1',
  // কেউ পুরো .../send-sms লিংক দিলেও মূল অংশটুকু নেওয়া হয়
  baseUrl(site) {
    const u = siteUrl(site) || (process.env.SOFTCENTS_API_URL || this.defaultUrl).replace(/\/+$/, '');
    return u.replace(/\/(send-sms|check-balance)$/i, '');
  },
  sendUrl(site) {
    return `${this.baseUrl(site)}/send-sms`;
  },
  missing(site) {
    if (!site.sms_client_id || !site.sms_client_secret) return 'Softcents Client ID বা Client Secret সেটিংসে দেওয়া নেই';
    if (!site.sms_sender_id) return 'Sender ID সেটিংসে দেওয়া নেই';
    return null;
  },
  async send(site, number, message) {
    const params = {
      clientId: site.sms_client_id,
      clientSecret: site.sms_client_secret,
      senderId: site.sms_sender_id,
      numbers: '88' + localNumber(number),
      contents: message,
    };
    // ডকুমেন্টের বিকল্প নামগুলোও (api_key, account_id) সাথে পাঠানো হয়, যাতে যেকোনোটা ধরলেই চলে
    const withAliases = { ...params, account_id: params.clientId, api_key: params.clientSecret };
    const url = `${this.baseUrl(site)}/send-sms`;
    const steps = [];
    const postTo = (u) =>
      fetch(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(withAliases),
        redirect: 'manual', // redirect নিজে সামলানো হয় — নইলে fetch POST-কে GET বানিয়ে ভেতরের তথ্য (Secret) ফেলে দেয়
        signal: AbortSignal.timeout(30000),
      });
    let res = await postTo(url);
    steps.push(`POST ${res.status}`);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
      const next = new URL(res.headers.get('location'), url).toString();
      await res.text().catch(() => {});
      res = await postTo(next);
      steps.push(`redirect → POST ${res.status}`);
    }
    // POST কাজ না করলে (ঠিকানা নেই, বা Secret পৌঁছায়নি) ওদের ডকুমেন্টের "Direct GET URL" পদ্ধতিতে একবার
    let peek = null;
    if (res.status === 401) {
      peek = await readJson(res);
    }
    const credentialsLost = peek && /required|missing|provide/i.test(String((peek.body && peek.body.message) || peek.text));
    if (res.status === 404 || res.status === 405 || [301, 302, 303, 307, 308].includes(res.status) || credentialsLost) {
      if (!peek) await res.text().catch(() => {});
      res = await fetch(`${url}?${new URLSearchParams(withAliases)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(30000),
      });
      steps.push(`GET ${res.status}`);
      peek = null;
    }
    const { text, body } = peek || (await readJson(res));
    this.lastSteps = steps.join(', ');
    const raw = text.slice(0, 500);
    // নতুন ডকুমেন্টে কোড আসে "code" নামে, আগে আসত "response_code" নামে — দুটোই পড়া হয়
    const code = body ? Number(body.code ?? body.response_code) : NaN;
    const data = (body && body.data) || {};
    const accepted = res.ok && body && body.success !== false && (body.success === true || code === 1000);
    // গৃহীত হলেও নাম্বারটা ব্যর্থ হলে (data.failed / details[].status) সেটা ব্যর্থ ধরা হয়
    const detail = Array.isArray(data.details) ? data.details[0] : null;
    const numberFailed = (Number(data.successful) === 0 && Number(data.failed) > 0) || (detail && detail.status && !/sent|success|deliver|queue|accept|submit/i.test(detail.status));
    if (accepted && !numberFailed) return { ok: true, raw, messageId: (detail && detail.message_id) || data.batch_id || null };
    if (accepted && numberFailed) return { ok: false, error: `Softcents: নাম্বারটায় SMS যায়নি (${(detail && detail.status) || 'failed'})`, raw, fatal: false, retry: false };
    const fieldErrors = body && body.errors && typeof body.errors === 'object' ? Object.values(body.errors).flat().join(' ') : '';
    const theirs = (body && [body.message, fieldErrors].filter(Boolean).join(' — ')) || (body && (body.error_code || body.error)) || httpFallback(res, text);
    const ours = SOFTCENTS_ERRORS[code];
    const error = `Softcents: ${ours ? `${ours} (${theirs})` : theirs}${Number.isFinite(code) ? ` [কোড ${code}]` : ''} · পাঠানো: ${steps.join(', ')}`;
    const retry = SOFTCENTS_RETRY.has(code) || (!Number.isFinite(code) && res.status >= 500);
    const fatal =
      SOFTCENTS_FATAL.has(code) ||
      res.status === 401 ||
      res.status === 402 ||
      res.status === 403 ||
      res.status === 404 ||
      (!Number.isFinite(code) && /balance|insufficient|credential|unauthori|gateway/i.test(String(theirs)));
    return { ok: false, error, raw, fatal, retry };
  },
  async balance(site) {
    const qs = new URLSearchParams({ clientId: site.sms_client_id, clientSecret: site.sms_client_secret, account_id: site.sms_client_id, api_key: site.sms_client_secret });
    const res = await fetch(`${this.baseUrl(site)}/check-balance?${qs}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    const { text, body } = await readJson(res);
    if (!body) return { ok: false, error: `Softcents: অপ্রত্যাশিত উত্তর (${httpFallback(res, text)})` };
    const code = Number(body.code ?? body.response_code);
    const bal = body.balance ?? body.data?.balance;
    if (!res.ok || body.success === false || bal === undefined) {
      const ours = SOFTCENTS_ERRORS[code];
      const theirs = body.message || body.error || `HTTP ${res.status}`;
      return { ok: false, error: `Softcents: ${ours ? `${ours} (${theirs})` : theirs}${Number.isFinite(code) ? ` [কোড ${code}]` : ''}` };
    }
    const cur = body.currency ?? body.data?.currency ?? '';
    const st = body.data?.account_status;
    return { ok: true, text: `${bal} ${cur}`.trim() + (st && st !== 'ACTIVE' ? ` (অ্যাকাউন্ট: ${st})` : '') };
  },
};

// ---------- BulkSMSBD (bulksmsbd.net) — সফল হলে response_code 202 ----------
const BULKSMSBD_ERRORS = {
  1001: 'নাম্বার সঠিক নয়',
  1002: 'Sender ID ভুল বা বন্ধ',
  1003: 'প্রয়োজনীয় তথ্য নেই',
  1005: 'BulkSMSBD-এর ভেতরের ত্রুটি',
  1006: 'ব্যালেন্সের মেয়াদ নেই',
  1007: 'ব্যালেন্স শেষ',
  1011: 'ইউজার পাওয়া যায়নি — API Key ভুল',
  1012: 'মাস্কিং SMS বাংলায় পাঠাতে হবে',
  1032: 'সার্ভারের IP হোয়াইটলিস্টে নেই — BulkSMSBD প্যানেলে IP হোয়াইটলিস্ট বন্ধ করুন বা VPS-এর IP যোগ করুন',
};
const BULKSMSBD_FATAL = new Set([1002, 1003, 1005, 1006, 1007, 1011, 1032]);

const bulksmsbd = {
  label: 'BulkSMSBD',
  defaultUrl: 'https://bulksmsbd.net/api/smsapi',
  sendUrl(site) {
    return siteUrl(site) || process.env.SMS_API_URL || this.defaultUrl;
  },
  missing(site) {
    if (!site.sms_api_key) return 'BulkSMSBD API Key সেটিংসে দেওয়া নেই';
    if (!site.sms_sender_id) return 'Sender ID সেটিংসে দেওয়া নেই';
    return null;
  },
  async send(site, number, message) {
    const qs = new URLSearchParams({
      api_key: site.sms_api_key,
      type: 'text',
      number: '88' + localNumber(number),
      senderid: site.sms_sender_id,
      message,
    });
    const res = await fetch(`${this.sendUrl(site)}?${qs}`, {
      signal: AbortSignal.timeout(30000),
    });
    const { text, body } = await readJson(res);
    const raw = text.slice(0, 500);
    const code = body ? Number(body.response_code) : NaN;
    if (code === 202) return { ok: true, raw };
    const why = BULKSMSBD_ERRORS[code] || (body && (body.error_message || body.success_message)) || `HTTP ${res.status}`;
    return {
      ok: false,
      error: `BulkSMSBD: ${why}${Number.isFinite(code) ? ` (কোড ${code})` : ''}`,
      raw,
      fatal: BULKSMSBD_FATAL.has(code),
    };
  },
  async balance(site) {
    const res = await fetch(
      `${this.sendUrl(site).replace(/smsapi$/, 'getBalanceApi')}?api_key=${encodeURIComponent(site.sms_api_key)}`,
      { signal: AbortSignal.timeout(30000) }
    );
    const { text, body } = await readJson(res);
    if (body && body.balance !== undefined) return { ok: true, text: `${body.balance} টাকা` };
    return { ok: false, error: `BulkSMSBD: ${BULKSMSBD_ERRORS[body?.response_code] || text.slice(0, 200)}` };
  },
};

const PROVIDERS = { softcents, bulksmsbd };

function providerOf(site) {
  return PROVIDERS[site.sms_provider] || softcents;
}

// সেটিংসে কিছু বাকি থাকলে তার বিবরণ, নইলে null
function missingConfig(site) {
  return providerOf(site).missing(site);
}

async function send(site, number, message) {
  const p = providerOf(site);
  const missing = p.missing(site);
  if (missing) return { ok: false, error: missing, raw: '', fatal: true };
  try {
    return await p.send(site, number, message);
  } catch (e) {
    return { ok: false, error: `${p.label}-এর সার্ভারে পৌঁছানো যায়নি: ${e.cause?.code || e.message}`, raw: '', fatal: true, retry: true };
  }
}

async function balance(site) {
  const p = providerOf(site);
  const missing = p.missing(site);
  if (missing) return { ok: false, error: missing };
  try {
    return await p.balance(site);
  } catch (e) {
    return { ok: false, error: `${p.label}-এর সার্ভারে পৌঁছানো যায়নি: ${e.cause?.code || e.message}` };
  }
}

module.exports = { send, balance, render, isMobile, localNumber, missingConfig, providerOf };
