const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const time = require('./time');

const DEFAULT_TEMPLATE =
  'আন্তরিকভাবে দুঃখিত, আপনার কলটি ধরতে পারিনি। আমাদের প্রতিনিধি {agent_name} আপনাকে সাহায্য করবেন। কল: {agent_number}, WhatsApp: {agent_whatsapp} - {site_name}';
const DEFAULT_RECEIVED_TEMPLATE =
  '{site_name}-এ কল করার জন্য ধন্যবাদ। আপনার সাথে কথা বলেছেন {agent_name}। যেকোনো প্রয়োজনে সরাসরি যোগাযোগ করুন — কল: {agent_number}, WhatsApp: {agent_whatsapp}';

// প্রতিটা সাইটের যেসব সেটিংস প্যানেল থেকে বদলানো যায়, তার তালিকা ও ডিফল্ট মান
const SITE_SETTINGS = [
  { key: 'name', label: 'সাইটের নাম', type: 'text', def: '' },
  { key: 'enabled', label: 'সিস্টেম চালু', type: 'bool', def: 0, help: 'বন্ধ থাকলে কল চেক বা SMS কিছুই হবে না' },
  { key: 'dry_run', label: 'টেস্ট মোড (SMS আসলে যাবে না)', type: 'bool', def: 1, help: 'চালু থাকলে শুধু লগে দেখাবে কাকে কী SMS যেত। সব ঠিক দেখলে বন্ধ করুন' },
  { key: 'mconnex_login', label: 'mConnex লগইন নাম', type: 'text', def: '' },
  { key: 'mconnex_password', label: 'mConnex পাসওয়ার্ড', type: 'secret', def: '' },
  { key: 'hotlines', label: 'যে হটলাইনের মিসড কল ধরা হবে', type: 'text', def: '', help: 'কমা দিয়ে একাধিক দেওয়া যায়। খালি রাখলে সব নাম্বারের মিসড কল ধরা হবে' },
  { key: 'poll_min_minutes', label: 'কল চেকের বিরতি — সর্বনিম্ন (মিনিট)', type: 'int', def: 5, min: 1, max: 120 },
  { key: 'poll_max_minutes', label: 'কল চেকের বিরতি — সর্বোচ্চ (মিনিট)', type: 'int', def: 10, min: 1, max: 120, help: 'প্রতিবার এই দুইয়ের মাঝের একটা এলোমেলো সময় (সেকেন্ডসহ) পরে চেক হবে, যাতে কোনো নির্দিষ্ট ছন্দ না থাকে' },
  { key: 'overlap_min_minutes', label: 'আগের চেকের সাথে ওভারল্যাপ — সর্বনিম্ন (মিনিট)', type: 'int', def: 2, min: 0, max: 60 },
  { key: 'overlap_max_minutes', label: 'আগের চেকের সাথে ওভারল্যাপ — সর্বোচ্চ (মিনিট)', type: 'int', def: 5, min: 0, max: 60, help: 'প্রতিবার আগের চেক যেখানে শেষ হয়েছিল, তার এলোমেলো কয়েক মিনিট আগে থেকে টানবে — যেমন ৬ মিনিট পরে চেক হলে ৮–১১ মিনিট পিছনের কল। একই কল দুবার ধরা হয় না' },
  { key: 'live_window_max_minutes', label: 'নিয়মিত চেকে সর্বোচ্চ কত মিনিটের কল একবারে চাইবে', type: 'int', def: 20, min: 5, max: 60, help: 'mConnex খুব ধীর — বড় সময় চাইলে উত্তর আসতেই অনেক দেরি হয়। এর চেয়ে বড় ফাঁক (যেমন mConnex বন্ধ ছিল) ছোট ছোট অংশে ভাগ হয়ে পিছনের চেকে আলাদা করে আসে' },
  { key: 'slice_minutes', label: 'পিছনের চেকে প্রতিটা অংশ কত মিনিটের', type: 'int', def: 15, min: 5, max: 60, help: 'ছোট অংশ = প্রতিটা অনুরোধ তাড়াতাড়ি শেষ হয়, আটকে যায় না' },
  { key: 'recheck_minutes', label: 'দেরিতে ওঠা কল ধরতে প্রথমবার আবার দেখবে (সময় শেষের কত মিনিট পরে)', type: 'int', def: 60, min: 0, max: 720, help: 'mConnex-এ কল অনেক সময় দেরিতে ওঠে। প্রতিটা সময়ের অংশ এত মিনিট পরে আরেকবার দেখা হয়। ০ দিলে বন্ধ' },
  { key: 'recheck2_hours', label: 'দ্বিতীয়বার আবার দেখবে (কত ঘণ্টা পরে)', type: 'int', def: 6, min: 0, max: 48, help: 'অনেক দেরিতে ওঠা কলের জন্য শেষবার দেখা। ০ দিলে বন্ধ। পিছনের চেকের লাইন খুব লম্বা হয়ে গেলে ০ করে দিন' },
  { key: 'backlog_max_hours', label: 'mConnex বন্ধ থাকলে ফিরে এসে কত ঘণ্টা পিছন পর্যন্ত ফাঁক পূরণ করবে', type: 'int', def: 24, min: 1, max: 168 },
  { key: 'page_limit', label: 'প্রতি পেজে কতটা কল আনবে', type: 'int', def: 100, min: 10, max: 500, help: '১০০ রাখুন। mConnex অনেক সময় চাওয়ার চেয়ে কম দেয় — তখন সিস্টেম নিজেই পরের পেজগুলো আনে' },
  { key: 'request_timeout_minutes', label: 'mConnex-এর উত্তরের জন্য সর্বোচ্চ অপেক্ষা (মিনিট)', type: 'int', def: 20, min: 1, max: 60, help: 'এর মধ্যে উত্তর না এলে এবারের চেষ্টা বাদ — নিয়মিত চেকের সেই সময়টা আর পিছনের চেকের অংশটা লাইনে থেকে যায়, পরে আবার আনা হয়' },
  { key: 'max_missed_age_minutes', label: 'কত মিনিটের পুরনো মিসড কল পর্যন্ত SMS যাবে', type: 'int', def: 120, min: 10, max: 1440, help: 'এর চেয়ে পুরনো মিসড কল শুধু রেকর্ড হবে, SMS যাবে না — mConnex-এ দেরিতে ওঠা বা বন্ধ থাকার সময়ের কল পরে পাওয়া গেলে এই সীমার ভেতরে হলে SMS যায়, বাইরে হলে শুধু রেকর্ড হয়' },
  { key: 'sms_delay_minutes', label: 'মিসড কলের কত মিনিট পরে SMS যাবে', type: 'int', def: 5, min: 0, max: 240, help: 'এর মধ্যে কলার আবার কল করে কথা বললে SMS যাবে না' },
  { key: 'skip_if_answered', label: 'পরে কল রিসিভ হলে SMS বাদ দেবে', type: 'bool', def: 1 },
  { key: 'agent_sticky_days', label: 'একজন কলার কত দিন একই অফিসারের কাছে থাকবেন', type: 'int', def: 7, min: 0, max: 365, help: 'অফিসার দেওয়ার (বা অফিসার কল ধরার) দিন থেকে এত দিন যতবারই কল দিন, একই অফিসারের নাম-নাম্বার যাবে। এর পরে আবার কল দিলে পালা অনুযায়ী অন্য অফিসার দেওয়া হবে। ০ দিলে সবসময় একই অফিসার' },
  { key: 'cooldown_days', label: 'একই নাম্বারে আবার SMS যাওয়ার আগে কত দিন অপেক্ষা', type: 'int', def: 7, min: 0, max: 365, help: '০ দিলে প্রতিবার মিসড কলে SMS যাবে (সুপারিশ করা হয় না)' },
  { key: 'quiet_start', label: 'SMS বন্ধ থাকার শুরু (২৪ ঘণ্টার সময়)', type: 'time', def: '22:00' },
  { key: 'quiet_end', label: 'SMS বন্ধ থাকার শেষ', type: 'time', def: '08:00', help: 'শুরু আর শেষ একই দিলে সারাদিন SMS যাবে। বন্ধ সময়ের SMS সকালে যাবে' },
  { key: 'mobile_only', label: 'শুধু মোবাইল নাম্বারে SMS (01XXXXXXXXX)', type: 'bool', def: 1, help: '09xxx এর মতো ল্যান্ডলাইন/IP নাম্বার বাদ' },
  { key: 'max_sms_per_run', label: 'প্রতিবারে সর্বোচ্চ কতটা SMS পাঠাবে', type: 'int', def: 30, min: 1, max: 500 },
  { key: 'voice_enabled', label: 'অটোমেটিক ভয়েস কল চালু', type: 'bool', def: 0, help: 'চালু থাকলে নতুন মিসড কলে SMS-এর পাশাপাশি রেকর্ড করা অডিও বাজিয়ে একটা কলও যাবে। টেস্ট মোড চালু থাকলে আসল কল যাবে না' },
  { key: 'voice_api_url', label: 'ভয়েস API ঠিকানা (URL)', type: 'url', def: '', help: 'খালি রাখলে ডিফল্ট: https://vsms.softcents.com/api' },
  { key: 'voice_api_token', label: 'ভয়েস API Token', type: 'secret', def: '', help: 'ভয়েস প্যানেলের API & Settings → API Tokens থেকে' },
  { key: 'voice_caller_id', label: 'Caller ID (সংখ্যা)', type: 'text', def: '', help: 'কোন নাম্বার থেকে কল যাবে — ভয়েস কল ট্যাবের "অডিও আপলোড ও বাছাই" পেজ থেকে এক চাপে বেছে নেওয়া যায়' },
  { key: 'voice_audio_id', label: 'অডিও ID (সংখ্যা)', type: 'text', def: '', help: 'কোন রেকর্ড করা অডিও বাজবে — ভয়েস কল ট্যাবের "অডিও আপলোড ও বাছাই" পেজে আপলোড করুন, অনুমোদিত হলে সেখান থেকেই বেছে নিন' },
  { key: 'voice_delay_minutes', label: 'মিসড কলের কত মিনিট পরে ভয়েস কল যাবে', type: 'int', def: 10, min: 0, max: 240, help: 'এর মধ্যে কলারের সাথে কথা হয়ে গেলে কল যাবে না' },
  { key: 'voice_after_sms_minutes', label: 'SMS যাওয়ার কত মিনিট পরে ভয়েস কল যাবে', type: 'int', def: 2, min: 0, max: 120, help: 'মিসড আর রিসিভড — দুই ধরনের কলেই। একই কলের SMS লাইনে থাকলে ভয়েস কল অপেক্ষা করে, SMS যাওয়ার এত মিনিট পরে যায়। SMS ব্যর্থ হলে ভয়েস কলও যায় না (অডিওতে "SMS পাঠানো হয়েছে" বলা থাকে বলে)' },
  { key: 'voice_cooldown_days', label: 'একই নাম্বারে আবার ভয়েস কলের আগে কত দিন অপেক্ষা', type: 'int', def: 7, min: 0, max: 365 },
  { key: 'voice_max_per_run', label: 'প্রতিবারে সর্বোচ্চ কতটা ভয়েস কল', type: 'int', def: 20, min: 1, max: 200 },
  { key: 'sheet_enabled', label: 'Google Sheet-এ ব্যাকআপ চালু', type: 'bool', def: 0, help: 'চালু থাকলে সব কল, SMS আর ভয়েস কলের তথ্য প্রায় ৫ মিনিট পর পর Google Sheet-এ কপি হবে' },
  { key: 'sheet_webhook_url', label: 'Google Sheet স্ক্রিপ্টের Web App URL', type: 'url', def: '', help: 'Sheet-এ স্ক্রিপ্ট বসিয়ে Deploy করলে যে https://script.google.com/macros/s/.../exec লিংক পাবেন — উপরের "সেটআপ গাইড ও স্ক্রিপ্ট খুলুন" বোতামে ধাপগুলো আছে' },
  { key: 'sheet_secret', label: 'Google Sheet গোপন কোড', type: 'secret', def: '', help: 'স্ক্রিপ্টের SECRET-এ যা লিখেছেন, হুবহু সেটাই' },
  { key: 'api_enabled', label: 'অন্য CRM-এর জন্য API চালু', type: 'bool', def: 0, help: 'চালু থাকলে API Key দিয়ে অন্য সফটওয়্যার এই সাইটের কল, SMS আর ভয়েস কলের তথ্য নিতে পারবে' },
  { key: 'api_key', label: 'API Key', type: 'secret', def: '', help: 'কমপক্ষে ২০ অক্ষর। "API গাইড" পেজের বোতাম দিয়ে নিরাপদ Key বানানো যায়। Key যার কাছে থাকবে সে এই সাইটের সব কলারের নাম্বার দেখতে পারবে' },
  { key: 'push_url', label: 'CRM-এর ঠিকানা (Webhook URL) — নতুন তথ্য এলেই এখানে পাঠাবে', type: 'url', def: '', help: 'খালি রাখলে কিছু পাঠাবে না; CRM নিজে API ডেকে নেবে। দিলে নতুন বা বদলানো সারি প্রায় ১০ সেকেন্ডের মধ্যে এই ঠিকানায় POST হবে' },
  { key: 'sms_template', label: 'SMS-এর লেখা', type: 'textarea', def: DEFAULT_TEMPLATE, help: 'ব্যবহার করা যাবে: {agent_name} {agent_number} {agent_whatsapp} {site_name} {hotline} {caller} — এজেন্টের WhatsApp দেওয়া না থাকলে {agent_whatsapp}-এ তাঁর ফোন নাম্বার বসে' },
  { key: 'received_sms_enabled', label: 'রিসিভড কলের পরে গ্রাহককে SMS', type: 'bool', def: 0, help: 'যে অফিসার কল ধরেছেন, গ্রাহককে তাঁর নাম, ফোন আর WhatsApp পাঠানো হবে। এজন্য এজেন্ট তালিকায় প্রত্যেক অফিসারের "mConnex লাইন" দেওয়া থাকতে হবে' },
  { key: 'received_sms_template', label: 'রিসিভড কলের SMS-এর লেখা', type: 'textarea', def: DEFAULT_RECEIVED_TEMPLATE, help: 'ব্যবহার করা যাবে: {agent_name} {agent_number} {agent_whatsapp} {site_name} {hotline} {caller}' },
  { key: 'received_sms_delay_minutes', label: 'কল শেষের কত মিনিট পরে SMS যাবে', type: 'int', def: 2, min: 0, max: 240 },
  { key: 'received_cooldown_days', label: 'একই গ্রাহককে আবার রিসিভড-কলের SMS/কলের আগে কত দিন অপেক্ষা', type: 'int', def: 7, min: 0, max: 365 },
  { key: 'received_voice_enabled', label: 'রিসিভড কলের পরে ফলোআপ ভয়েস কল', type: 'bool', def: 0, help: 'ভয়েস কলের Token আর Caller ID (ভয়েস কল অংশে) ব্যবহার হবে' },
  { key: 'received_voice_audio_id', label: 'ফলোআপ কলের অডিও ID', type: 'text', def: '', help: 'খালি রাখলে মিসড কলের অডিওটাই বাজবে। আলাদা অডিও "অডিও আপলোড ও বাছাই" পেজে আপলোড করে তার ID দিন' },
  { key: 'received_voice_delay_minutes', label: 'কল শেষের কত মিনিট পরে ফলোআপ ভয়েস কল', type: 'int', def: 45, min: 0, max: 600, help: 'মিটিংয়ের প্রস্তাব: ৩০ মিনিট থেকে ১ ঘণ্টা' },
  {
    key: 'sms_provider',
    label: 'SMS কোম্পানি',
    type: 'select',
    def: 'softcents',
    options: [
      ['softcents', 'Softcents (sms.softcents.com)'],
      ['bulksmsbd', 'BulkSMSBD (bulksmsbd.net)'],
    ],
    help: 'যে কোম্পানির অ্যাকাউন্ট থেকে SMS যাবে। নিচে শুধু সেই কোম্পানির ঘরগুলো পূরণ করলেই হবে',
  },
  {
    key: 'sms_api_url',
    label: 'SMS API ঠিকানা (URL)',
    type: 'url',
    def: '',
    help: 'খালি রাখলে ডিফল্ট ঠিকানা — Softcents: https://sms.softcents.com/api/v1 · BulkSMSBD: https://bulksmsbd.net/api/smsapi। কোম্পানি ঠিকানা বদলালে এখানে নতুনটা দিন (Softcents-এর পুরো .../send-sms লিংক দিলেও চলবে)',
  },
  { key: 'sms_client_id', label: 'Softcents Client ID', type: 'text', def: '' },
  { key: 'sms_client_secret', label: 'Softcents Client Secret', type: 'secret', def: '' },
  { key: 'sms_api_key', label: 'BulkSMSBD API Key', type: 'secret', def: '' },
  { key: 'sms_sender_id', label: 'Sender ID', type: 'text', def: '', help: 'SMS কোন নামে বা নাম্বারে যাবে — কোম্পানির প্যানেলে অনুমোদিত Sender ID দিন' },
];

let db;

function init(dbPath) {
  const file = dbPath || process.env.DB_PATH || './data/app.db';
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const siteCols = SITE_SETTINGS.map((s) => {
    if (s.type === 'int' || s.type === 'bool') return `${s.key} INTEGER NOT NULL DEFAULT ${Number(s.def)}`;
    return `${s.key} TEXT NOT NULL DEFAULT '${String(s.def).replace(/'/g, "''")}'`;
  }).join(',\n      ');

  db.exec(`
    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ${siteCols},
      mconnex_token TEXT,
      rr_last_agent_id INTEGER,
      baseline_done INTEGER NOT NULL DEFAULT 0,
      baseline_at TEXT,
      last_ok_end TEXT,
      next_poll_at TEXT,
      next_sweep_at TEXT,
      last_poll_at TEXT,
      last_poll_status TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      number TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS callers (
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      number TEXT NOT NULL,
      agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
      first_seen TEXT NOT NULL,
      last_missed_at TEXT,
      missed_count INTEGER NOT NULL DEFAULT 0,
      last_sms_at TEXT,
      sms_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (site_id, number)
    );
    CREATE TABLE IF NOT EXISTS calls (
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      linked_id TEXT NOT NULL,
      call_date TEXT NOT NULL,
      caller TEXT NOT NULL,
      called TEXT,
      status TEXT,
      answered_duration INTEGER,
      total_duration INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY (site_id, linked_id)
    );
    CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(site_id, caller, call_date);
    CREATE TABLE IF NOT EXISTS sms_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      caller TEXT NOT NULL,
      agent_id INTEGER,
      agent_name TEXT,
      agent_number TEXT,
      message TEXT,
      status TEXT NOT NULL,
      reason TEXT,
      provider_response TEXT,
      missed_at TEXT,
      due_at TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sms_status ON sms_log(site_id, status, due_at);
    CREATE INDEX IF NOT EXISTS idx_sms_caller ON sms_log(site_id, caller);
    CREATE TABLE IF NOT EXISTS voice_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      caller TEXT NOT NULL,
      status TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'missed',
      reason TEXT,
      provider_call_id TEXT,
      call_status TEXT,
      duration INTEGER,
      provider_response TEXT,
      missed_at TEXT,
      due_at TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_voice_status ON voice_log(site_id, status, due_at);
    CREATE INDEX IF NOT EXISTS idx_voice_caller ON voice_log(site_id, caller);
    -- mConnex থেকে কোন সময়ের কল আনা বাকি/আবার দেখা বাকি — ছোট ছোট অংশে
    CREATE TABLE IF NOT EXISTS fetch_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL,
      start_at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      kind TEXT NOT NULL,              -- gap (ফাঁক), recheck (আবার দেখা), archive (পুরনো কল আনা)
      record_only INTEGER NOT NULL DEFAULT 0,
      due_at TEXT NOT NULL,
      verified_min INTEGER NOT NULL DEFAULT -1, -- শেষবার সময় শেষের কত মিনিট পরে দেখা হয়েছে (-1 = একবারও না)
      passes INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0,
      rows INTEGER,
      new_rows INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      seconds INTEGER,
      done INTEGER NOT NULL DEFAULT 0,
      gave_up INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_due ON fetch_jobs(site_id, done, due_at);
    -- পুরো প্যানেলের সেটিংস (যেমন বদলানো অ্যাডমিন পাসওয়ার্ড — শুধু হ্যাশ, আসল পাসওয়ার্ড নয়)
    CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // পুরনো ডেটাবেসে নতুন সেটিংস কলাম যোগ হলে নিজে থেকে বসিয়ে দেয়
  const existing = new Set(db.prepare('PRAGMA table_info(sites)').all().map((c) => c.name));
  // পুরনো সংস্করণ থেকে হালনাগাদ: mConnex ধীর বলে অপেক্ষার সময় ১০ মিনিট (আগের ডিফল্ট) থাকলে ২০ করা হয় — একবারই
  const upgradeTimeout = existing.has('request_timeout_minutes') && !existing.has('live_window_max_minutes');
  for (const s of SITE_SETTINGS) {
    if (existing.has(s.key)) continue;
    const def = s.type === 'int' || s.type === 'bool' ? Number(s.def) : `'${String(s.def).replace(/'/g, "''")}'`;
    const type = s.type === 'int' || s.type === 'bool' ? 'INTEGER' : 'TEXT';
    db.exec(`ALTER TABLE sites ADD COLUMN ${s.key} ${type} NOT NULL DEFAULT ${def}`);
  }
  if (!existing.has('baseline_at')) db.exec('ALTER TABLE sites ADD COLUMN baseline_at TEXT');
  for (const col of ['push_calls_cursor', 'push_sms_cursor', 'push_voice_cursor']) {
    if (!existing.has(col)) db.exec(`ALTER TABLE sites ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
  }
  for (const col of ['push_last_at', 'push_last_status']) {
    if (!existing.has(col)) db.exec(`ALTER TABLE sites ADD COLUMN ${col} TEXT`);
  }
  for (const col of ['last_ok_end', 'next_poll_at', 'next_sweep_at', 'next_deep_at', 'sheet_sms_cursor', 'sheet_voice_cursor', 'sheet_last_sync', 'sheet_last_status']) {
    if (!existing.has(col)) db.exec(`ALTER TABLE sites ADD COLUMN ${col} TEXT`);
  }
  const agentCols = new Set(db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name));
  if (!agentCols.has('whatsapp')) db.exec('ALTER TABLE agents ADD COLUMN whatsapp TEXT');
  if (!agentCols.has('mconnex_number')) db.exec('ALTER TABLE agents ADD COLUMN mconnex_number TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_agents_line ON agents(site_id, mconnex_number)');
  for (const table of ['sms_log', 'voice_log']) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    if (!cols.has('kind')) db.exec(`ALTER TABLE ${table} ADD COLUMN kind TEXT NOT NULL DEFAULT 'missed'`);
  }
  if (upgradeTimeout) db.exec('UPDATE sites SET request_timeout_minutes = 20 WHERE request_timeout_minutes <= 10');
  const callerCols = new Set(db.prepare('PRAGMA table_info(callers)').all().map((c) => c.name));
  if (!callerCols.has('agent_since')) {
    db.exec('ALTER TABLE callers ADD COLUMN agent_since TEXT');
    db.exec('UPDATE callers SET agent_since = COALESCE(last_sms_at, first_seen) WHERE agent_id IS NOT NULL');
  }
  const voiceCols = new Set(db.prepare('PRAGMA table_info(voice_log)').all().map((c) => c.name));
  if (!voiceCols.has('cost')) db.exec('ALTER TABLE voice_log ADD COLUMN cost TEXT');
  if (!voiceCols.has('bill_duration')) db.exec('ALTER TABLE voice_log ADD COLUMN bill_duration INTEGER');
  if (!existing.has('sheet_calls_rowid')) db.exec('ALTER TABLE sites ADD COLUMN sheet_calls_rowid INTEGER NOT NULL DEFAULT 0');

  // SMS আর ভয়েস লগের প্রতিটা সারিতে একটা ক্রমিক সংস্করণ (sheet_rev) — যোগ বা বদল হলেই বাড়ে,
  // যাতে Google Sheet-এ ঠিক নতুন/বদলানো সারিগুলোই যায়, একটাও বাদ না পড়ে
  for (const table of ['sms_log', 'voice_log']) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    if (!cols.has('updated_at')) db.exec(`ALTER TABLE ${table} ADD COLUMN updated_at TEXT`);
    if (!cols.has('sheet_rev')) db.exec(`ALTER TABLE ${table} ADD COLUMN sheet_rev INTEGER`);
    db.exec(`UPDATE ${table} SET sheet_rev = id, updated_at = COALESCE(updated_at, sent_at, created_at) WHERE sheet_rev IS NULL`);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_${table}_rev ON ${table}(site_id, sheet_rev);
      CREATE INDEX IF NOT EXISTS idx_${table}_rev_all ON ${table}(sheet_rev);
      CREATE TRIGGER IF NOT EXISTS ${table}_rev_ins AFTER INSERT ON ${table}
        BEGIN UPDATE ${table} SET updated_at = datetime('now', '+6 hours'),
          sheet_rev = (SELECT COALESCE(MAX(sheet_rev), 0) + 1 FROM ${table}) WHERE id = NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS ${table}_rev_upd AFTER UPDATE ON ${table} WHEN NEW.sheet_rev IS OLD.sheet_rev
        BEGIN UPDATE ${table} SET updated_at = datetime('now', '+6 hours'),
          sheet_rev = (SELECT COALESCE(MAX(sheet_rev), 0) + 1 FROM ${table}) WHERE id = NEW.id; END;
    `);
  }
  // আগে থেকে চলা সাইটে প্রথম সিঙ্কের সময় জানা নেই — এই আপডেটের সময় থেকেই গোনা শুরু
  db.prepare('UPDATE sites SET baseline_at = ? WHERE baseline_done = 1 AND baseline_at IS NULL').run(time.now());
  return db;
}

// দিনে একবার পুরো ডেটাবেসের কপি data/backups/-এ রাখে, সর্বশেষ ১৪টা রাখে
async function backupIfDue(dir) {
  if (!db || db.name === ':memory:') return null;
  const folder = dir || path.join(path.dirname(path.resolve(db.name)), 'backups');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `app-${time.now().slice(0, 10)}.db`);
  if (fs.existsSync(file)) return null;
  await db.backup(file);
  const old = fs
    .readdirSync(folder)
    .filter((f) => /^app-\d{4}-\d{2}-\d{2}\.db$/.test(f))
    .sort()
    .slice(0, -14);
  for (const f of old) fs.unlinkSync(path.join(folder, f));
  return file;
}

function get() {
  if (!db) throw new Error('DB not initialised');
  return db;
}

function logEvent(siteId, level, message) {
  get()
    .prepare('INSERT INTO events (site_id, level, message, created_at) VALUES (?, ?, ?, ?)')
    .run(siteId, level, String(message).slice(0, 1000), time.now());
  // পুরনো ইভেন্ট ছেঁটে ফেলা, যাতে ডেটাবেস বড় না হয়
  get().prepare('DELETE FROM events WHERE id <= (SELECT MAX(id) - 2000 FROM events)').run();
  get().prepare('DELETE FROM fetch_jobs WHERE done = 1 AND end_at < ?').run(time.addMinutes(time.now(), -14 * 24 * 60));
}

module.exports = { init, get, logEvent, backupIfDue, SITE_SETTINGS, DEFAULT_TEMPLATE, DEFAULT_RECEIVED_TEMPLATE };
