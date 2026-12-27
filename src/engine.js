// মূল কাজ: কল টানা → নতুন মিসড কল ধরা → SMS লাইনে রাখা → সময় হলে এজেন্ট বেছে SMS পাঠানো
const dbm = require('./db');
const time = require('./time');
const mconnex = require('./mconnex');
const sms = require('./sms');
const voice = require('./voice');

const running = new Set();

function db() {
  return dbm.get();
}

function getSite(id) {
  return db().prepare('SELECT * FROM sites WHERE id = ?').get(id);
}

function hotlineSet(site) {
  return new Set(
    String(site.hotlines || '')
      .split(/[,\s]+/)
      .map((h) => sms.localNumber(h))
      .filter(Boolean)
  );
}

// ---------- এজেন্ট বেছে নেওয়া (স্টিকি + রাউন্ড রবিন) ----------
function activeAgents(siteId) {
  return db()
    .prepare('SELECT * FROM agents WHERE site_id = ? AND active = 1 ORDER BY sort_order, id')
    .all(siteId);
}

// কলারের অফিসার এখনো বহাল আছে কিনা: "কত দিন একই অফিসার" সময়ের ভেতরে (০ = সবসময়)
function ownershipValid(site, caller) {
  const days = Number(site.agent_sticky_days);
  if (!(days > 0)) return true;
  const since = caller.agent_since || caller.first_seen;
  return !since || since >= time.addMinutes(time.now(), -days * 24 * 60);
}

function assignAgent(site, callerNumber) {
  const d = db();
  const caller = d.prepare('SELECT * FROM callers WHERE site_id = ? AND number = ?').get(site.id, callerNumber);
  let expired = false;
  if (caller && caller.agent_id) {
    const current = d.prepare('SELECT * FROM agents WHERE id = ? AND site_id = ?').get(caller.agent_id, site.id);
    if (current && current.active) {
      if (ownershipValid(site, caller)) return current; // সময়ের ভেতরে — আগের অফিসারই থাকবে
      expired = true;
    }
  }
  const list = activeAgents(site.id);
  if (!list.length) return null;

  // রাউন্ড রবিন: শেষবার যাকে দেওয়া হয়েছিল তার পরের জন
  const fresh = d.prepare('SELECT rr_last_agent_id FROM sites WHERE id = ?').get(site.id);
  const last = fresh.rr_last_agent_id
    ? d.prepare('SELECT * FROM agents WHERE id = ?').get(fresh.rr_last_agent_id)
    : null;
  const after = (ref) => list.find((a) => a.sort_order > ref.sort_order || (a.sort_order === ref.sort_order && a.id > ref.id)) || list[0];
  let next = last ? after(last) : list[0];
  // সময় পার হওয়ার পরে নতুন অফিসার — আগের জনই আবার পড়লে তার পরের জন
  if (expired && next.id === caller.agent_id && list.length > 1) next = after(next);
  d.prepare('UPDATE sites SET rr_last_agent_id = ? WHERE id = ?').run(next.id, site.id);
  d.prepare(
    `INSERT INTO callers (site_id, number, agent_id, first_seen, agent_since) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(site_id, number) DO UPDATE SET agent_id = excluded.agent_id, agent_since = excluded.agent_since`
  ).run(site.id, callerNumber, next.id, time.now(), time.now());
  if (caller && caller.agent_id && caller.agent_id !== next.id) {
    dbm.logEvent(site.id, 'info', expired ? `${callerNumber}: ${site.agent_sticky_days} দিন পার হওয়ায় নতুন অফিসার ${next.name} দেওয়া হলো` : `${callerNumber}: আগের এজেন্ট বন্ধ থাকায় নতুন এজেন্ট ${next.name} দেওয়া হলো`);
  }
  return next;
}

// ---------- কুলডাউন ----------
// মিসড কলের SMS আর রিসিভড কলের SMS-এর কুলডাউন আলাদা
function cooldownDays(site, kind) {
  return Number(kind === 'received' ? site.received_cooldown_days : site.cooldown_days) || 0;
}

function inCooldown(site, callerNumber, kind = 'missed') {
  const days = cooldownDays(site, kind);
  if (days <= 0) return false;
  const statuses = site.dry_run ? "('sent','dry_run')" : "('sent')";
  const row = db()
    .prepare(
      `SELECT 1 FROM sms_log WHERE site_id = ? AND caller = ? AND kind = ? AND status IN ${statuses} AND sent_at >= ? LIMIT 1`
    )
    .get(site.id, callerNumber, kind, time.daysAgo(days));
  return !!row;
}

function logSms(site, fields) {
  db()
    .prepare(
      `INSERT INTO sms_log (site_id, caller, status, kind, agent_id, reason, missed_at, due_at, created_at, sent_at)
       VALUES (@site_id, @caller, @status, @kind, @agent_id, @reason, @missed_at, @due_at, @created_at, @sent_at)`
    )
    .run({
      site_id: site.id,
      kind: 'missed',
      agent_id: null,
      reason: null,
      missed_at: null,
      due_at: null,
      sent_at: null,
      created_at: time.now(),
      ...fields,
    });
}

// ---------- নতুন মিসড কল ----------
function handleMissed(site, call, hotlines) {
  const d = db();
  const called = sms.localNumber(call.called);
  if (hotlines.size && !hotlines.has(called)) return 'other_hotline';

  const caller = sms.localNumber(call.caller);
  if (!caller) return 'no_number';

  d.prepare(
    `INSERT INTO callers (site_id, number, first_seen, last_missed_at, missed_count) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(site_id, number) DO UPDATE SET
       missed_count = missed_count + 1,
       last_missed_at = MAX(COALESCE(last_missed_at, ''), excluded.last_missed_at)`
  ).run(site.id, caller, call.date, call.date);

  if (site.mobile_only && !sms.isMobile(caller)) {
    logSms(site, { caller, status: 'skipped', reason: 'মোবাইল নাম্বার নয়', missed_at: call.date });
    return 'not_mobile';
  }

  if (site.voice_enabled) queueVoice(site, caller, call.date);
  return queueSms(site, caller, call.date);
}

function queueSms(site, caller, missedAt, kind = 'missed', agentId = null) {
  const d = db();
  const pending = d
    .prepare("SELECT id FROM sms_log WHERE site_id = ? AND caller = ? AND kind = ? AND status = 'queued' LIMIT 1")
    .get(site.id, caller, kind);
  if (pending) {
    // রিসিভড কল: পরে অন্য অফিসার ধরলে লাইনের SMS-এ সেই অফিসারকেই বসানো
    if (agentId) d.prepare('UPDATE sms_log SET agent_id = ? WHERE id = ?').run(agentId, pending.id);
    return 'already_queued';
  }
  if (inCooldown(site, caller, kind)) {
    logSms(site, { caller, kind, agent_id: agentId, status: 'skipped', reason: `${cooldownDays(site, kind)} দিনের মধ্যে আগেই SMS গেছে`, missed_at: missedAt });
    return 'cooldown';
  }
  const delay = Number(kind === 'received' ? site.received_sms_delay_minutes : site.sms_delay_minutes) || 0;
  logSms(site, { caller, kind, agent_id: agentId, status: 'queued', missed_at: missedAt, due_at: time.addMinutes(missedAt, delay) });
  return 'queued';
}

// ---------- রিসিভড কল ----------
// mConnex-এ রিসিভড কলের "called" কলামে যে অফিসার ধরেছেন তাঁর লাইন থাকে — এজেন্টের "mConnex লাইন"-এর সাথে মিলিয়ে চেনা হয়
function agentByLine(siteId, line) {
  if (!line) return null;
  return db().prepare('SELECT * FROM agents WHERE site_id = ? AND mconnex_number = ? ORDER BY active DESC, id LIMIT 1').get(siteId, line);
}

function handleReceived(site, call) {
  const caller = sms.localNumber(call.caller);
  if (!caller) return 'no_number';
  const agent = agentByLine(site.id, sms.localNumber(call.called));
  if (!agent) return 'unmatched';
  // যে অফিসারের সাথে কথা হয়েছে, গ্রাহক এখন থেকে তাঁরই — পরের মিসড কলেও তাঁর নাম্বার যাবে
  // একই অফিসার সময়ের ভেতরে আবার ধরলে গোনা নতুন করে শুরু হয় না; অন্য অফিসার ধরলে (বা সময় পার হয়ে থাকলে) আজ থেকে নতুন করে গোনা
  const d = db();
  const prev = d.prepare('SELECT * FROM callers WHERE site_id = ? AND number = ?').get(site.id, caller);
  const keep = prev && prev.agent_id === agent.id && prev.agent_since && ownershipValid(site, prev);
  d.prepare(
    `INSERT INTO callers (site_id, number, agent_id, first_seen, agent_since) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(site_id, number) DO UPDATE SET agent_id = excluded.agent_id, agent_since = excluded.agent_since`
  ).run(site.id, caller, agent.id, call.date, keep ? prev.agent_since : time.now());
  if (site.mobile_only && !sms.isMobile(caller)) return 'not_mobile';
  let r = 'owned';
  if (site.received_sms_enabled) r = queueSms(site, caller, call.date, 'received', agent.id);
  if (site.received_voice_enabled) queueVoice(site, caller, call.date, 'received');
  return r;
}

// ---------- ভয়েস কলের লাইন ----------
function voiceCooldownDays(site, kind) {
  return Number(kind === 'received' ? site.received_cooldown_days : site.voice_cooldown_days) || 0;
}

function voiceInCooldown(site, callerNumber, kind = 'missed') {
  const days = voiceCooldownDays(site, kind);
  if (days <= 0) return false;
  const statuses = site.dry_run ? "('called','dry_run')" : "('called')";
  return !!db()
    .prepare(`SELECT 1 FROM voice_log WHERE site_id = ? AND caller = ? AND kind = ? AND status IN ${statuses} AND sent_at >= ? LIMIT 1`)
    .get(site.id, callerNumber, kind, time.daysAgo(days));
}

function logVoice(site, fields) {
  db()
    .prepare(
      `INSERT INTO voice_log (site_id, caller, status, kind, reason, missed_at, due_at, created_at, sent_at)
       VALUES (@site_id, @caller, @status, @kind, @reason, @missed_at, @due_at, @created_at, @sent_at)`
    )
    .run({ site_id: site.id, kind: 'missed', reason: null, missed_at: null, due_at: null, sent_at: null, created_at: time.now(), ...fields });
}

function queueVoice(site, caller, missedAt, kind = 'missed') {
  const pending = db()
    .prepare("SELECT 1 FROM voice_log WHERE site_id = ? AND caller = ? AND kind = ? AND status = 'queued' LIMIT 1")
    .get(site.id, caller, kind);
  if (pending) return 'already_queued';
  if (voiceInCooldown(site, caller, kind)) {
    logVoice(site, { caller, kind, status: 'skipped', reason: `${voiceCooldownDays(site, kind)} দিনের মধ্যে আগেই ভয়েস কল গেছে`, missed_at: missedAt });
    return 'cooldown';
  }
  const delay = Number(kind === 'received' ? site.received_voice_delay_minutes : site.voice_delay_minutes) || 0;
  logVoice(site, { caller, kind, status: 'queued', missed_at: missedAt, due_at: time.addMinutes(missedAt, delay) });
  return 'queued';
}

async function processVoiceQueue(siteId) {
  const site = getSite(siteId);
  if (!site || (!site.voice_enabled && !site.received_voice_enabled)) return { called: 0 };
  if (time.inQuietHours(site.quiet_start, site.quiet_end)) return { called: 0, quiet: true };
  const d = db();
  const due = d
    .prepare("SELECT * FROM voice_log WHERE site_id = ? AND status = 'queued' AND due_at <= ? ORDER BY due_at, id LIMIT ?")
    .all(site.id, time.now(), Math.max(1, Number(site.voice_max_per_run) || 20));
  if (!due.length) return { called: 0 };
  const finish = d.prepare(
    `UPDATE voice_log SET status = @status, reason = @reason, provider_call_id = @provider_call_id, call_status = @call_status,
       provider_response = @provider_response, sent_at = @sent_at WHERE id = @id`
  );
  const base = { reason: null, provider_call_id: null, call_status: null, provider_response: null, sent_at: null };
  let called = 0;

  for (const item of due) {
    const kind = item.kind || 'missed';
    if ((kind === 'missed' && !site.voice_enabled) || (kind === 'received' && !site.received_voice_enabled)) {
      finish.run({ ...base, id: item.id, status: 'skipped', reason: 'এই ধরনের ভয়েস কল সেটিংসে বন্ধ', sent_at: time.now() });
      continue;
    }
    if (kind === 'missed' && site.skip_if_answered) {
      const talked = d
        .prepare("SELECT 1 FROM calls WHERE site_id = ? AND caller = ? AND UPPER(status) = 'ANSWERED' AND call_date > ? LIMIT 1")
        .get(site.id, item.caller, item.missed_at || '');
      if (talked) {
        finish.run({ ...base, id: item.id, status: 'skipped', reason: 'পরে কলারের সাথে কথা হয়েছে', sent_at: time.now() });
        continue;
      }
    }
    // ভয়েস কল সবসময় একই কলের SMS-এর পরে: SMS লাইনে থাকলে অপেক্ষা, SMS যাওয়ার N মিনিট পরে কল
    const smsRow = d
      .prepare('SELECT status, sent_at FROM sms_log WHERE site_id = ? AND caller = ? AND kind = ? AND missed_at = ? ORDER BY id DESC LIMIT 1')
      .get(site.id, item.caller, kind, item.missed_at || '');
    if (smsRow) {
      if (smsRow.status === 'queued') {
        d.prepare('UPDATE voice_log SET due_at = ? WHERE id = ?').run(time.addMinutes(time.now(), 1), item.id);
        continue;
      }
      if (smsRow.status === 'failed') {
        finish.run({ ...base, id: item.id, status: 'skipped', reason: 'SMS যায়নি, তাই ভয়েস কলও বাদ', sent_at: time.now() });
        continue;
      }
      if ((smsRow.status === 'sent' || smsRow.status === 'dry_run') && smsRow.sent_at) {
        const after = time.addMinutes(smsRow.sent_at, Math.max(0, Number(site.voice_after_sms_minutes) || 0));
        if (after > time.now()) {
          d.prepare('UPDATE voice_log SET due_at = ? WHERE id = ?').run(after, item.id);
          continue;
        }
      }
    }
    if (voiceInCooldown(site, item.caller, kind)) {
      finish.run({ ...base, id: item.id, status: 'skipped', reason: `${voiceCooldownDays(site, kind)} দিনের মধ্যে আগেই ভয়েস কল গেছে`, sent_at: time.now() });
      continue;
    }
    // ফলোআপ কলে আলাদা অডিও (দেওয়া থাকলে)
    const callSite = kind === 'received' && /^\d+$/.test(String(site.received_voice_audio_id || '').trim()) ? { ...site, voice_audio_id: site.received_voice_audio_id } : site;
    const missing = voice.missingConfig(callSite);
    if (missing && !site.dry_run) {
      dbm.logEvent(site.id, 'error', `ভয়েস কল লাইনে অপেক্ষা করছে: ${missing}`);
      break;
    }
    if (site.dry_run) {
      finish.run({ ...base, id: item.id, status: 'dry_run', reason: 'টেস্ট মোড — আসলে কল যায়নি', sent_at: time.now() });
      called++;
      continue;
    }
    const r = await voice.call(callSite, item.caller);
    if (r.ok) {
      finish.run({ ...base, id: item.id, status: 'called', provider_call_id: r.callId != null ? String(r.callId) : null, call_status: r.callStatus || 'initiated', provider_response: r.raw, sent_at: time.now() });
      called++;
    } else if (r.retry && Date.now() - time.parse(item.missed_at || time.now()) < 12 * 3600 * 1000) {
      d.prepare('UPDATE voice_log SET reason = ?, provider_response = ?, due_at = ? WHERE id = ?').run(
        `আবার চেষ্টা করবে — ${r.error}`,
        r.raw,
        time.addMinutes(time.now(), 10),
        item.id
      );
      dbm.logEvent(site.id, 'error', `ভয়েস কল সাময়িকভাবে যায়নি, ১০ মিনিট পরে আবার চেষ্টা: ${r.error}`);
      break;
    } else {
      finish.run({ ...base, id: item.id, status: 'failed', reason: r.error, provider_response: r.raw, sent_at: time.now() });
      dbm.logEvent(site.id, 'error', `${item.caller}-এ ভয়েস কল ব্যর্থ: ${r.error}`);
      if (r.fatal) break;
    }
  }
  return { called };
}

// কল যাওয়ার পরে ধরেছে কিনা — Softcents-এর কল হিস্ট্রি থেকে (প্রতি সাইটে ৫ মিনিটে একবার)
const lastStatusSync = new Map();
async function syncVoiceStatuses(siteId, { force = false } = {}) {
  const site = getSite(siteId);
  if (!site || !site.voice_api_token) return { updated: 0 };
  if (!force && Date.now() - (lastStatusSync.get(siteId) || 0) < 5 * 60 * 1000) return { updated: 0 };
  const d = db();
  const open = d
    .prepare(
      `SELECT id, provider_call_id FROM voice_log WHERE site_id = ? AND status = 'called' AND provider_call_id IS NOT NULL
         AND (call_status IS NULL OR call_status NOT IN ('completed','no_answer','busy','failed')) AND sent_at >= ?`
    )
    .all(site.id, time.minutesAgo(24 * 60));
  if (!open.length) return { updated: 0 };
  lastStatusSync.set(siteId, Date.now());
  const r = await voice.statuses(site, open.map((o) => o.provider_call_id));
  if (!r.ok) return { updated: 0, error: r.error };
  const upd = d.prepare('UPDATE voice_log SET call_status = ?, duration = ?, bill_duration = ?, cost = COALESCE(?, cost) WHERE id = ?');
  let updated = 0;
  for (const row of open) {
    const s = r.map.get(String(row.provider_call_id));
    if (s && s.status) {
      upd.run(s.status, s.duration, s.billDuration, s.cost, row.id);
      updated++;
    }
  }
  return { updated };
}

// ---------- এলোমেলো সময় ----------
// min থেকে max-এর মধ্যে যেকোনো দশমিক মিনিট (সেকেন্ডসহ), যাতে কোনো নির্দিষ্ট ছন্দ না থাকে
function randomBetween(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.random() * (hi - lo);
}

// ---------- mConnex থেকে কল টানা ----------
// mConnex খুব ধীর (১ ঘণ্টার কল চাইলে ১২–২০ মিনিট লাগে), তাই কখনো বড় সময় একবারে চাওয়া হয় না:
// ১) নিয়মিত চেক: শেষ চেক থেকে এখন পর্যন্ত, কিন্তু সর্বোচ্চ live_window_max_minutes (ডিফল্ট ২০ মিনিট)।
//    এর চেয়ে বড় ফাঁক (mConnex বন্ধ ছিল/উত্তর দেয়নি) ছোট ছোট অংশে "পিছনের চেক"-এর লাইনে যায়।
// ২) পিছনের চেক: আলাদা লাইনে, একটা একটা করে, এলোমেলো বিরতিতে — ফাঁক পূরণ, আর প্রতিটা সময়ের অংশ
//    পরে আবার দেখা (recheck_minutes, recheck2_hours পরে), যাতে mConnex-এ দেরিতে ওঠা কলও বাদ না পড়ে।
//    কোনো অংশ ব্যর্থ হলে সেটা লাইনেই থাকে আর পরে আবার চেষ্টা হয় — তাই কোনো সময় বাদ পড়ে না।

const MIN = 60000;
const minutesBetween = (a, b) => (time.parse(b) - time.parse(a)) / MIN;

// নতুন কলগুলো ডেটাবেসে তোলা আর মিসড/রিসিভড কলের SMS-কল লাইনে দেওয়া
function ingest(site, rows, { recordOnly = false, endDate = time.now() } = {}) {
  const d = db();
  const insert = d.prepare(
    `INSERT OR IGNORE INTO calls (site_id, linked_id, call_date, caller, called, status, answered_duration, total_duration, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const hotlines = hotlineSet(site);
  const counts = { new_calls: 0, missed: 0, queued: 0, old: 0, received: 0, receivedQueued: 0 };

  d.transaction(() => {
    const fresh = [];
    const find = d.prepare('SELECT * FROM calls WHERE site_id = ? AND linked_id = ?');
    const drop = d.prepare('DELETE FROM calls WHERE site_id = ? AND linked_id = ?');
    for (const r of rows) {
      if (!r || !r.linkedId || !r.caller) continue;
      const vals = [String(r.date), sms.localNumber(r.caller), String(r.called || ''), String(r.status || ''), Number(r.answeredDuration) || 0, Number(r.totalDuration) || 0];
      const info = insert.run(site.id, String(r.linkedId), ...vals, time.now());
      if (info.changes) {
        fresh.push(r);
        continue;
      }
      // mConnex একই কলের রেকর্ড পরে বদলায়: কল চলার সময় "MISSED CALL" দেখায়, অফিসার ধরার পরে
      // সেই একই কল "ANSWERED" হয়ে যায় (সময় আর নাম্বারও বদলে)। তখন আমাদের রেকর্ডও হালনাগাদ হয়।
      const old = find.get(site.id, String(r.linkedId));
      if (!old || (String(old.status).toUpperCase() === String(r.status).toUpperCase() && old.called === vals[2] && old.call_date === vals[0])) continue;
      // নতুন করে তোলা হয়, সবার চেয়ে বড় ক্রমিক নম্বর (rowid) দিয়ে — যাতে Google Sheet আর অন্য CRM-এও সারিটা হালনাগাদ হয়ে যায়।
      // (নম্বরটা মোছার আগে ঠিক করা হয়; না হলে শেষ সারিটা বদলালে আগের নম্বরই ফিরে পেত আর বদলটা কোথাও যেত না)
      const nextRow = d.prepare('SELECT COALESCE(MAX(rowid), 0) + 1 n FROM calls').get().n;
      drop.run(site.id, String(r.linkedId));
      d.prepare(
        `INSERT INTO calls (rowid, site_id, linked_id, call_date, caller, called, status, answered_duration, total_duration, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(nextRow, site.id, String(r.linkedId), ...vals, old.created_at);
      counts.changed = (counts.changed || 0) + 1;
      if (/missed/i.test(old.status) && /answer/i.test(r.status)) {
        counts.becameAnswered = (counts.becameAnswered || 0) + 1;
        // মিসড কলের SMS/ভয়েস কল এখনো লাইনে থাকলে বাতিল — কলটা আসলে রিসিভ হয়েছে
        for (const table of ['sms_log', 'voice_log']) {
          d.prepare(`UPDATE ${table} SET status = 'skipped', reason = 'কলটা পরে রিসিভ হয়েছে (mConnex-এ মিসড থেকে রিসিভ হয়েছে)', sent_at = ? WHERE site_id = ? AND caller = ? AND kind = 'missed' AND status = 'queued' AND missed_at = ?`).run(time.now(), site.id, old.caller, old.call_date);
        }
        if (!recordOnly) fresh.push(r); // রিসিভড কল হিসেবে নতুন করে দেখা হবে
      }
    }
    counts.new_calls = fresh.length - (counts.becameAnswered && !recordOnly ? counts.becameAnswered : 0);
    if (recordOnly) return;
    fresh.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    if (!site.baseline_done) {
      // প্রথমবার: আগের কলগুলো শুধু রেকর্ড হবে, পুরনো কলারদের SMS যাবে না
      d.prepare('UPDATE sites SET baseline_done = 1, baseline_at = ? WHERE id = ?').run(endDate, site.id);
      site.baseline_done = 1;
      site.baseline_at = endDate;
      dbm.logEvent(site.id, 'info', `প্রথম সিঙ্ক: ${fresh.length}টি পুরনো কল রেকর্ড হলো, এগুলোতে SMS যাবে না`);
      return;
    }
    // পুরনো মিসড কলে SMS নয়: প্রথম সিঙ্কের আগের, বা নির্দিষ্ট মিনিটের বেশি পুরনো কল শুধু রেকর্ড হবে।
    const ageCutoff = time.minutesAgo(Number(site.max_missed_age_minutes) || 120);
    const cutoff = site.baseline_at && site.baseline_at > ageCutoff ? site.baseline_at : ageCutoff;
    const unmatched = new Map();
    for (const r of fresh) {
      const st = String(r.status).toUpperCase();
      if (st !== 'MISSED CALL' && st !== 'ANSWERED') continue;
      if (String(r.date) < cutoff) {
        if (st === 'MISSED CALL') counts.old++;
        continue;
      }
      if (st === 'ANSWERED') {
        counts.received++;
        const rr = handleReceived(site, r);
        if (rr === 'queued') counts.receivedQueued++;
        if (rr === 'unmatched') {
          const line = sms.localNumber(r.called);
          if (line && !hotlines.has(line)) unmatched.set(line, (unmatched.get(line) || 0) + 1);
        }
        continue;
      }
      counts.missed++;
      if (handleMissed(site, r, hotlines) === 'queued') counts.queued++;
    }
    if (unmatched.size && (site.received_sms_enabled || site.received_voice_enabled)) {
      dbm.logEvent(
        site.id,
        'error',
        `রিসিভড কলের অফিসার চেনা যায়নি — এই লাইনগুলো কোনো এজেন্টের "mConnex লাইন"-এ দেওয়া নেই: ${[...unmatched].map(([l, n]) => `${l} (${n}টি)`).join(', ')}`
      );
    }
    if (counts.becameAnswered) {
      dbm.logEvent(site.id, 'info', `${counts.becameAnswered}টি কল mConnex-এ আগে মিসড দেখাচ্ছিল, এখন রিসিভ হয়েছে — রেকর্ড হালনাগাদ হলো`);
    }
    if (counts.old) {
      dbm.logEvent(site.id, 'info', `${counts.old}টি দেরিতে পাওয়া মিসড কল (${cutoff}-এর আগের) শুধু রেকর্ড হলো, এগুলোতে SMS যাবে না`);
    }
  })();
  return counts;
}

function countsText(c) {
  return `${c.new_calls}টি নতুন, ${c.missed}টি নতুন মিসড কল, ${c.queued}টি SMS লাইনে${
    c.received ? `, ${c.received}টি নতুন রিসিভড কল${c.receivedQueued ? ` (${c.receivedQueued}টি SMS লাইনে)` : ''}` : ''
  }${c.old ? `, ${c.old}টি পুরনো মিসড কল বাদ` : ''}`;
}

// কোন কোন সময়ে (সময় শেষের কত মিনিট পরে) একটা অংশ আবার দেখা হবে
function recheckOffsets(site) {
  const out = [];
  const a = Number(site.recheck_minutes);
  const b = Number(site.recheck2_hours) * 60;
  if (a > 0) out.push(a);
  if (b > 0) out.push(b);
  return out.sort((x, y) => x - y);
}

// এই অংশটা শেষবার দেখার পরে আবার কবে দেখা দরকার (না লাগলে null)
function nextCheckAt(site, endAt, checkedAt) {
  const seen = minutesBetween(endAt, checkedAt);
  const next = recheckOffsets(site).find((o) => o > seen + 1);
  return next === undefined ? null : time.addMinutes(endAt, next + randomBetween(0, 4));
}

// একটা সময়কে ছোট ছোট অংশে ভাগ করে পিছনের চেকের লাইনে দেওয়া
function queueRange(site, startAt, endAt, kind, { recordOnly = false, sliceMinutes } = {}) {
  const d = db();
  const size = Math.max(5, Number(sliceMinutes || site.slice_minutes) || 15);
  const ins = d.prepare(
    `INSERT INTO fetch_jobs (site_id, start_at, end_at, kind, record_only, due_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  let n = 0;
  const now = time.now();
  d.transaction(() => {
    for (let a = startAt; a < endAt; ) {
      let b = time.addMinutes(a, size);
      if (b > endAt) b = endAt;
      ins.run(site.id, a, b, kind, recordOnly ? 1 : 0, now, now);
      n++;
      a = b;
    }
  })();
  return n;
}

// নিয়মিত চেক থেকে আনা সময়টা পরে আবার দেখার জন্য লাইনে রাখা
function queueRecheck(site, startAt, endAt, checkedAt) {
  const due = nextCheckAt(site, endAt, checkedAt);
  if (!due) return;
  db()
    .prepare(
      `INSERT INTO fetch_jobs (site_id, start_at, end_at, kind, due_at, verified_min, passes, created_at) VALUES (?, ?, ?, 'recheck', ?, ?, 1, ?)`
    )
    .run(site.id, startAt, endAt, due, Math.max(0, Math.round(minutesBetween(endAt, checkedAt))), time.now());
}

function pollWindow(site, endDate) {
  const maxWin = Math.min(60, Math.max(5, Number(site.live_window_max_minutes) || 20));
  const tipStart = time.addMinutes(endDate, -maxWin);
  if (!site.last_ok_end) return { startDate: tipStart, gap: null };
  const overlap = randomBetween(Number(site.overlap_min_minutes) || 2, Number(site.overlap_max_minutes) || 5);
  const from = time.addMinutes(site.last_ok_end, -overlap);
  // সীমার চেয়ে অল্প (৫ মিনিট পর্যন্ত) বেশি হলে আলাদা ছোট অংশ না বানিয়ে একবারেই চাওয়া হয়
  if (from >= time.addMinutes(tipStart, -5)) return { startDate: from, gap: null };
  // বড় ফাঁক: শেষ অংশটুকু এখন, বাকিটা পিছনের চেকে
  const floor = time.addMinutes(endDate, -Math.max(1, Number(site.backlog_max_hours) || 24) * 60);
  const gapStart = from < floor ? floor : from;
  return { startDate: tipStart, gap: gapStart < tipStart ? [gapStart, tipStart] : null, lost: from < floor ? [from, floor] : null };
}

function scheduleNextPoll(siteId) {
  const site = getSite(siteId);
  if (!site) return;
  const mins = randomBetween(Math.max(1, Number(site.poll_min_minutes) || 5), Math.max(1, Number(site.poll_max_minutes) || 10));
  db().prepare('UPDATE sites SET next_poll_at = ? WHERE id = ?').run(time.addMinutes(time.now(), mins), siteId);
}

// নিয়মিত চেক (সবচেয়ে নতুন কল)
async function pollSite(siteId) {
  const site = getSite(siteId);
  if (!site) return;
  const d = db();
  const endDate = time.now();
  const { startDate, gap, lost } = pollWindow(site, endDate);
  if (gap) {
    const n = queueRange(site, gap[0], gap[1], 'gap');
    // ফাঁকটা লাইনে উঠে গেছে — এই চেক ব্যর্থ হলেও আবার একই ফাঁক লাইনে উঠবে না
    d.prepare('UPDATE sites SET last_ok_end = ? WHERE id = ?').run(gap[1], site.id);
    dbm.logEvent(site.id, 'info', `${gap[0].slice(5, 16)} থেকে ${gap[1].slice(5, 16)} পর্যন্ত কল আনা বাকি ছিল — ${n}টি ছোট অংশে ভাগ করে পিছনের চেকে দেওয়া হলো`);
  }
  if (lost) dbm.logEvent(site.id, 'error', `${lost[0].slice(5, 16)} থেকে ${lost[1].slice(5, 16)} পর্যন্ত সময় "কত ঘণ্টা পিছন পর্যন্ত ফাঁক পূরণ" সীমার বাইরে — দরকার হলে মিসড কল পেজের "পুরনো কল আনা" দিয়ে আনুন`);
  const rows = await mconnex.fetchCalls(site, startDate, endDate);
  const windowMin = Math.round(minutesBetween(startDate, endDate));
  d.prepare('UPDATE sites SET last_ok_end = ? WHERE id = ?').run(endDate, site.id);
  const counts = ingest(site, rows, { endDate });
  queueRecheck(site, startDate, endDate, time.now());
  d.prepare('UPDATE sites SET last_poll_at = ?, last_poll_status = ? WHERE id = ?').run(
    time.now(),
    `ঠিক আছে — শেষ ${windowMin} মিনিটের ${rows.length}টি কল দেখা, ${countsText(counts)}`,
    site.id
  );
  return counts;
}

// ---------- পিছনের চেক (ফাঁক পূরণ আর আবার দেখা) ----------
const jobLane = new Map(); // siteId → { since, job }
const nextJobAt = new Map(); // siteId → ms
const GIVE_UP_HOURS = 72;

function dueJob(siteId) {
  // আগে যে অংশ একবারও আনা হয়নি (নতুনটা আগে), তারপর আবার দেখার পালা যেটার আগে এসেছে; পুরনো কল আনা সবার শেষে
  return db()
    .prepare(
      `SELECT * FROM fetch_jobs WHERE site_id = ? AND done = 0 AND due_at <= ?
       ORDER BY record_only ASC, (verified_min < 0) DESC, CASE WHEN verified_min < 0 THEN end_at END DESC, due_at ASC LIMIT 1`
    )
    .get(siteId, time.now());
}

async function runJob(site, job) {
  const d = db();
  const t0 = Date.now();
  try {
    // সীমানার কল যেন বাদ না পড়ে — ১ মিনিট আগে থেকে
    const rows = await mconnex.fetchCalls(site, time.addMinutes(job.start_at, -1), job.end_at);
    const fresh = getSite(site.id) || site;
    const counts = ingest(fresh, rows, { recordOnly: !!job.record_only });
    const checkedAt = time.now();
    const next = job.record_only ? null : nextCheckAt(fresh, job.end_at, checkedAt);
    d.prepare(
      `UPDATE fetch_jobs SET passes = passes + 1, verified_min = ?, tries = 0, rows = ?, new_rows = new_rows + ?, last_error = NULL,
       seconds = ?, due_at = COALESCE(?, due_at), done = ?, updated_at = ? WHERE id = ?`
    ).run(Math.max(0, Math.round(minutesBetween(job.end_at, checkedAt))), rows.length, counts.new_calls, Math.round((Date.now() - t0) / 1000), next, next ? 0 : 1, checkedAt, job.id);
    if (counts.new_calls) {
      dbm.logEvent(site.id, 'info', `পিছনের চেক (${job.start_at.slice(5, 16)}–${job.end_at.slice(11, 16)}): ${counts.new_calls}টি বাদ পড়া/দেরিতে ওঠা কল পাওয়া গেল — ${countsText(counts)}`);
    }
    return { ok: true, counts };
  } catch (e) {
    const tries = job.tries + 1;
    const giveUp = tries >= 5 && job.end_at < time.addMinutes(time.now(), -GIVE_UP_HOURS * 60);
    const wait = Math.min(60, 2 ** tries) * randomBetween(0.75, 1.25);
    d.prepare('UPDATE fetch_jobs SET tries = ?, last_error = ?, seconds = ?, due_at = ?, done = ?, gave_up = ?, updated_at = ? WHERE id = ?').run(
      tries,
      e.message.slice(0, 300),
      Math.round((Date.now() - t0) / 1000),
      time.addMinutes(time.now(), wait),
      giveUp ? 1 : 0,
      giveUp ? 1 : 0,
      time.now(),
      job.id
    );
    if (tries === 1 || tries % 5 === 0 || giveUp) {
      dbm.logEvent(site.id, 'error', `পিছনের চেক (${job.start_at.slice(5, 16)}–${job.end_at.slice(11, 16)}) ${giveUp ? 'বাদ দেওয়া হলো, ৩ দিনে আনা যায়নি' : `ব্যর্থ (${tries} বার), পরে আবার চেষ্টা হবে`}: ${e.message}`);
    }
    return { ok: false, error: e.message };
  }
}

// পিছনের চেকের পরের অংশটা ব্যাকগ্রাউন্ডে শুরু করা (একটা সাইটে একসাথে একটাই)
function startJob(siteId, { ignoreGap = false } = {}) {
  if (jobLane.has(siteId)) return { busy: true };
  if (!ignoreGap && (nextJobAt.get(siteId) || 0) > Date.now()) return { wait: true };
  const site = getSite(siteId);
  const job = site && dueJob(siteId);
  if (!job) return { none: true };
  jobLane.set(siteId, { since: Date.now(), job });
  const promise = runJob(site, job).finally(() => {
    jobLane.delete(siteId);
    // প্রতিটা অংশের মাঝে এলোমেলো ২০–৯০ সেকেন্ড বিরতি
    nextJobAt.set(siteId, Date.now() + randomBetween(20, 90) * 1000);
  });
  return { started: true, promise };
}

// লাইনে যা এখনই করার, সব শেষ করা (টেস্ট/স্ক্রিপ্টের জন্য)
async function drainJobs(siteId, max = 500) {
  let n = 0;
  while (n < max) {
    const r = startJob(siteId, { ignoreGap: true });
    if (!r.started) break;
    await r.promise;
    n++;
  }
  return n;
}

function jobStats(siteId) {
  const d = db();
  const now = time.now();
  const one = (sql, ...p) => d.prepare(sql).get(siteId, ...p);
  return {
    dueNow: one('SELECT COUNT(*) c FROM fetch_jobs WHERE site_id = ? AND done = 0 AND record_only = 0 AND due_at <= ?', now).c,
    neverFetched: one('SELECT COUNT(*) c, MIN(start_at) oldest FROM fetch_jobs WHERE site_id = ? AND done = 0 AND record_only = 0 AND verified_min < 0'),
    waiting: one('SELECT COUNT(*) c FROM fetch_jobs WHERE site_id = ? AND done = 0 AND record_only = 0 AND due_at > ?', now).c,
    failing: one('SELECT COUNT(*) c FROM fetch_jobs WHERE site_id = ? AND done = 0 AND tries > 0').c,
    gaveUp: one('SELECT COUNT(*) c FROM fetch_jobs WHERE site_id = ? AND gave_up = 1 AND end_at >= ?', time.addMinutes(now, -7 * 24 * 60)).c,
    found24h: one('SELECT COALESCE(SUM(new_rows), 0) c FROM fetch_jobs WHERE site_id = ? AND record_only = 0 AND updated_at >= ?', time.addMinutes(now, -24 * 60)).c,
    avgSeconds: one('SELECT ROUND(AVG(seconds)) c FROM (SELECT seconds FROM fetch_jobs WHERE site_id = ? AND seconds IS NOT NULL AND tries = 0 ORDER BY updated_at DESC LIMIT 20)').c,
    running: jobLane.has(siteId) ? jobLane.get(siteId) : null,
  };
}

// mConnex-এ কল কত দেরিতে পাওয়া যাচ্ছে (শেষ ২৪ ঘণ্টা): কলের সময় থেকে আমাদের ডেটাবেসে ওঠা পর্যন্ত
function arrivalDelay(siteId) {
  const site = getSite(siteId);
  const since = time.addMinutes(time.now(), -24 * 60);
  const from = site && site.baseline_at && site.baseline_at > since ? site.baseline_at : since;
  const mins = db()
    .prepare('SELECT call_date, created_at FROM calls WHERE site_id = ? AND call_date >= ? AND created_at >= call_date')
    .all(siteId, from)
    .map((r) => minutesBetween(r.call_date, r.created_at))
    .filter((m) => m >= 0 && m < 7 * 24 * 60)
    .sort((a, b) => a - b);
  if (mins.length < 5) return null;
  const at = (q) => Math.round(mins[Math.min(mins.length - 1, Math.floor(q * mins.length))]);
  return { n: mins.length, p50: at(0.5), p90: at(0.9), max: Math.round(mins[mins.length - 1]) };
}

// ---------- লাইনের SMS পাঠানো ----------
async function processQueue(siteId) {
  const site = getSite(siteId);
  if (!site) return { sent: 0 };
  if (time.inQuietHours(site.quiet_start, site.quiet_end)) return { sent: 0, quiet: true };
  const d = db();
  const due = d
    .prepare(
      "SELECT * FROM sms_log WHERE site_id = ? AND status = 'queued' AND due_at <= ? ORDER BY due_at, id LIMIT ?"
    )
    .all(site.id, time.now(), Math.max(1, Number(site.max_sms_per_run) || 30));

  const update = d.prepare(
    `UPDATE sms_log SET status = @status, reason = @reason, agent_id = @agent_id, agent_name = @agent_name,
       agent_number = @agent_number, message = @message, provider_response = @provider_response, sent_at = @sent_at
     WHERE id = @id`
  );
  const base = { reason: null, agent_id: null, agent_name: null, agent_number: null, message: null, provider_response: null, sent_at: null };
  let sent = 0;

  for (const item of due) {
    const kind = item.kind || 'missed';
    if (kind === 'received' && !site.received_sms_enabled) {
      update.run({ ...base, id: item.id, status: 'skipped', reason: 'রিসিভড কলের SMS সেটিংসে বন্ধ', sent_at: time.now() });
      continue;
    }
    if (kind === 'missed' && site.skip_if_answered) {
      const talked = d
        .prepare(
          "SELECT 1 FROM calls WHERE site_id = ? AND caller = ? AND UPPER(status) = 'ANSWERED' AND call_date > ? LIMIT 1"
        )
        .get(site.id, item.caller, item.missed_at || '');
      if (talked) {
        update.run({ ...base, id: item.id, status: 'skipped', reason: 'পরে কলারের সাথে কথা হয়েছে', sent_at: time.now() });
        continue;
      }
    }
    if (inCooldown(site, item.caller, kind)) {
      update.run({ ...base, id: item.id, status: 'skipped', reason: `${cooldownDays(site, kind)} দিনের মধ্যে আগেই SMS গেছে`, sent_at: time.now() });
      continue;
    }

    let agent;
    if (kind === 'received') {
      // যে অফিসার কল ধরেছেন, তিনিই
      agent = item.agent_id ? d.prepare('SELECT * FROM agents WHERE id = ? AND site_id = ?').get(item.agent_id, site.id) : null;
      if (!agent) {
        update.run({ ...base, id: item.id, status: 'skipped', reason: 'কল ধরা অফিসার এজেন্ট তালিকায় নেই (মুছে ফেলা হয়েছে)', sent_at: time.now() });
        continue;
      }
    } else {
      agent = assignAgent(site, item.caller);
      if (!agent) {
        dbm.logEvent(site.id, 'error', 'কোনো সক্রিয় এজেন্ট নেই — SMS লাইনে অপেক্ষা করছে');
        break;
      }
    }
    const firstHotline = [...hotlineSet(site)][0] || '';
    const message = sms.render(kind === 'received' ? site.received_sms_template : site.sms_template, {
      agent_name: agent.name,
      agent_number: agent.number,
      agent_whatsapp: agent.whatsapp || agent.number,
      site_name: site.name,
      hotline: firstHotline,
      caller: item.caller,
    });
    const agentFields = { agent_id: agent.id, agent_name: agent.name, agent_number: agent.number, message };

    if (site.dry_run) {
      update.run({ ...base, ...agentFields, id: item.id, status: 'dry_run', reason: 'টেস্ট মোড — আসলে পাঠানো হয়নি', sent_at: time.now() });
      sent++;
      continue;
    }

    const result = await sms.send(site, item.caller, message);
    if (result.ok) {
      update.run({ ...base, ...agentFields, id: item.id, status: 'sent', provider_response: result.raw, sent_at: time.now() });
      d.prepare(
        'UPDATE callers SET last_sms_at = ?, sms_count = sms_count + 1 WHERE site_id = ? AND number = ?'
      ).run(time.now(), site.id, item.caller);
      sent++;
    } else if (result.retry && Date.now() - time.parse(item.missed_at || time.now()) < 12 * 3600 * 1000) {
      // সাময়িক সমস্যা: লাইনেই থাকবে, ১০ মিনিট পরে আবার চেষ্টা (মিসড কলের ১২ ঘণ্টা পর্যন্ত)
      d.prepare("UPDATE sms_log SET reason = ?, provider_response = ?, due_at = ? WHERE id = ?").run(
        `আবার চেষ্টা করবে — ${result.error}`,
        result.raw,
        time.addMinutes(time.now(), 10),
        item.id
      );
      dbm.logEvent(site.id, 'error', `SMS সাময়িকভাবে যায়নি, ১০ মিনিট পরে আবার চেষ্টা: ${result.error}`);
      break;
    } else {
      update.run({ ...base, ...agentFields, id: item.id, status: 'failed', reason: result.error, provider_response: result.raw, sent_at: time.now() });
      dbm.logEvent(site.id, 'error', `${item.caller}-এ SMS ব্যর্থ: ${result.error}`);
      // ব্যালেন্স বা কনফিগারেশনের সমস্যা হলে বাকিগুলো এখন আর চেষ্টা করে লাভ নেই
      if (result.fatal) break;
    }
  }
  return { sent };
}

// ---------- নিয়মিত চলা ----------
// কল টানা (mConnex ধীর, কয়েক মিনিট লাগতে পারে) আর SMS পাঠানো আলাদাভাবে চলে,
// যাতে mConnex-এর অপেক্ষায় লাইনের SMS আটকে না থাকে।
const polling = new Map(); // siteId → শুরুর সময় (ms)

// পরের চেকের সময় প্রতিবার এলোমেলোভাবে ঠিক হয় (scheduleNextPoll)
function pollDue(site) {
  return !site.next_poll_at || site.next_poll_at <= time.now();
}

// ব্যাকগ্রাউন্ডে কল টানা শুরু করে; আগে থেকে চলতে থাকলে আবার শুরু করে না
function startPoll(siteId) {
  if (polling.has(siteId)) return { busy: true, since: polling.get(siteId) };
  polling.set(siteId, Date.now());
  const promise = pollSite(siteId)
    .catch((e) => {
      db().prepare('UPDATE sites SET last_poll_at = ?, last_poll_status = ? WHERE id = ?').run(
        time.now(),
        `ত্রুটি: ${e.message}`,
        siteId
      );
      dbm.logEvent(siteId, 'error', `কল টানতে সমস্যা: ${e.message}`);
      return null;
    })
    .finally(() => {
      polling.delete(siteId);
      scheduleNextPoll(siteId); // সফল হোক বা না হোক, পরের চেক এলোমেলো সময় পরে
    });
  return { started: true, promise };
}

function pollStatus(siteId) {
  return polling.has(siteId) ? { running: true, since: polling.get(siteId) } : { running: false };
}

async function sendQueue(siteId) {
  if (running.has(siteId)) return { busy: true };
  running.add(siteId);
  try {
    const smsResult = await processQueue(siteId);
    const voiceResult = await processVoiceQueue(siteId);
    await syncVoiceStatuses(siteId).catch(() => {});
    return { ...smsResult, voice: voiceResult };
  } finally {
    running.delete(siteId);
  }
}

// একবারে পুরোটা (কল টানা শেষ হওয়া পর্যন্ত অপেক্ষা করে, তারপর SMS) — টেস্ট ও স্ক্রিপ্টের জন্য
async function runSite(siteId, { force = false } = {}) {
  const site = getSite(siteId);
  if (!site || (!site.enabled && !force)) return { skipped: true };
  let poll = null;
  if (force || pollDue(site)) {
    const p = startPoll(siteId);
    if (p.busy) return { busy: true };
    poll = await p.promise;
  }
  const jobs = await drainJobs(siteId);
  const queue = await sendQueue(siteId);
  return { poll, jobs, queue };
}

let timer = null;
function start(intervalMs = 30000) {
  const tick = async () => {
    const sites = db().prepare('SELECT * FROM sites WHERE enabled = 1').all();
    for (const s of sites) {
      try {
        if (pollDue(s)) startPoll(s.id); // অপেক্ষা করে না
        startJob(s.id); // পিছনের চেক — আলাদা লাইনে, অপেক্ষা করে না
        await sendQueue(s.id);
      } catch (e) {
        dbm.logEvent(s.id, 'error', `অপ্রত্যাশিত ত্রুটি: ${e.message}`);
      }
    }
  };
  timer = setInterval(tick, intervalMs);
  setTimeout(tick, 2000);
}

function stop() {
  if (timer) clearInterval(timer);
}

module.exports = {
  start,
  stop,
  runSite,
  startPoll,
  pollStatus,
  startJob,
  drainJobs,
  jobStats,
  arrivalDelay,
  queueRange,
  ingest,
  sendQueue,
  pollSite,
  processQueue,
  processVoiceQueue,
  syncVoiceStatuses,
  assignAgent,
  handleMissed,
  handleReceived,
  inCooldown,
};
