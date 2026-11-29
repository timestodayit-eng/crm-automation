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

function assignAgent(site, callerNumber) {
  const d = db();
  const caller = d.prepare('SELECT * FROM callers WHERE site_id = ? AND number = ?').get(site.id, callerNumber);
  if (caller && caller.agent_id) {
    const current = d.prepare('SELECT * FROM agents WHERE id = ? AND site_id = ?').get(caller.agent_id, site.id);
    if (current && current.active) return current; // আগের এজেন্টই থাকবে
  }
  const list = activeAgents(site.id);
  if (!list.length) return null;

  // রাউন্ড রবিন: শেষবার যাকে দেওয়া হয়েছিল তার পরের জন
  const fresh = d.prepare('SELECT rr_last_agent_id FROM sites WHERE id = ?').get(site.id);
  const last = fresh.rr_last_agent_id
    ? d.prepare('SELECT * FROM agents WHERE id = ?').get(fresh.rr_last_agent_id)
    : null;
  let next = list[0];
  if (last) {
    const after = list.find(
      (a) => a.sort_order > last.sort_order || (a.sort_order === last.sort_order && a.id > last.id)
    );
    if (after) next = after;
  }
  d.prepare('UPDATE sites SET rr_last_agent_id = ? WHERE id = ?').run(next.id, site.id);
  d.prepare(
    `INSERT INTO callers (site_id, number, agent_id, first_seen) VALUES (?, ?, ?, ?)
     ON CONFLICT(site_id, number) DO UPDATE SET agent_id = excluded.agent_id`
  ).run(site.id, callerNumber, next.id, time.now());
  if (caller && caller.agent_id && caller.agent_id !== next.id) {
    dbm.logEvent(site.id, 'info', `${callerNumber}: আগের এজেন্ট বন্ধ থাকায় নতুন এজেন্ট ${next.name} দেওয়া হলো`);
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
  db()
    .prepare(
      `INSERT INTO callers (site_id, number, agent_id, first_seen) VALUES (?, ?, ?, ?)
       ON CONFLICT(site_id, number) DO UPDATE SET agent_id = excluded.agent_id`
    )
    .run(site.id, caller, agent.id, call.date);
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

// কোন সময় থেকে কল টানবে:
// - সাধারণ চেক: শেষ সফল চেকের শেষ থেকে এলোমেলো কয়েক মিনিট আগে থেকে (ওভারল্যাপ), যাতে মাঝখানে ফাঁক না থাকে
// - নিরাপত্তা চেক (মাঝে মাঝে, এলোমেলো সময়ে): পুরো "পিছনে দেখার সময়", যাতে mConnex-এ দেরিতে ওঠা কলও ধরা পড়ে
// - প্রথমবার বা mConnex অনেকক্ষণ বন্ধ থাকার পরে: শেষ সফল চেক থেকে (সর্বোচ্চ ১২ ঘণ্টা পিছনে)
// - গভীর চেক (আরও কম, এলোমেলো সময়ে): কয়েক ঘণ্টা পিছন পর্যন্ত, যাতে অনেক দেরিতে ওঠা কলও বাদ না পড়ে
function pollWindow(site, endDate) {
  const deepHours = Math.min(24, Math.max(1, Number(site.deep_lookback_hours) || 6));
  const maxBack = time.addMinutes(endDate, -Math.max(12, deepHours) * 60);
  const full = time.addMinutes(endDate, -Math.max(30, Number(site.lookback_minutes) || 60));
  const deep = !!site.last_ok_end && (!site.next_deep_at || site.next_deep_at <= endDate);
  const sweep = deep || !site.last_ok_end || !site.next_sweep_at || site.next_sweep_at <= endDate;
  let startDate;
  if (deep) {
    startDate = time.addMinutes(endDate, -deepHours * 60);
  } else if (sweep) {
    startDate = full;
    if (site.last_ok_end) {
      const catchUp = time.addMinutes(site.last_ok_end, -10);
      if (catchUp < startDate) startDate = catchUp;
    }
  } else {
    const overlap = randomBetween(Number(site.overlap_min_minutes) || 2, Number(site.overlap_max_minutes) || 5);
    startDate = time.addMinutes(site.last_ok_end, -overlap);
  }
  if (startDate < maxBack) startDate = maxBack;
  return { startDate, sweep, deep };
}

function scheduleNextPoll(siteId) {
  const site = getSite(siteId);
  if (!site) return;
  const mins = randomBetween(Math.max(1, Number(site.poll_min_minutes) || 5), Math.max(1, Number(site.poll_max_minutes) || 10));
  db().prepare('UPDATE sites SET next_poll_at = ? WHERE id = ?').run(time.addMinutes(time.now(), mins), siteId);
}

// ---------- mConnex থেকে কল টানা ----------
async function pollSite(siteId) {
  const site = getSite(siteId);
  if (!site) return;
  const d = db();
  const endDate = time.now();
  const { startDate, sweep, deep } = pollWindow(site, endDate);
  const rows = await mconnex.fetchCalls(site, startDate, endDate);
  const windowMin = Math.round((time.parse(endDate) - time.parse(startDate)) / 60000);
  d.prepare('UPDATE sites SET last_ok_end = ? WHERE id = ?').run(endDate, site.id);
  if (sweep) {
    const every = Math.max(15, Number(site.sweep_minutes) || 60);
    d.prepare('UPDATE sites SET next_sweep_at = ? WHERE id = ?').run(time.addMinutes(endDate, randomBetween(every * 0.75, every * 1.25)), site.id);
  }
  if (deep) {
    const every = Math.max(60, Number(site.deep_sweep_minutes) || 180);
    d.prepare('UPDATE sites SET next_deep_at = ? WHERE id = ?').run(time.addMinutes(endDate, randomBetween(every * 0.75, every * 1.25)), site.id);
  }

  const insert = d.prepare(
    `INSERT OR IGNORE INTO calls (site_id, linked_id, call_date, caller, called, status, answered_duration, total_duration, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const hotlines = hotlineSet(site);
  const counts = { new_calls: 0, missed: 0, queued: 0, old: 0, received: 0, receivedQueued: 0 };

  d.transaction(() => {
    const fresh = [];
    for (const r of rows) {
      if (!r || !r.linkedId || !r.caller) continue;
      const info = insert.run(
        site.id,
        String(r.linkedId),
        String(r.date),
        sms.localNumber(r.caller),
        String(r.called || ''),
        String(r.status || ''),
        Number(r.answeredDuration) || 0,
        Number(r.totalDuration) || 0,
        time.now()
      );
      if (info.changes) fresh.push(r);
    }
    counts.new_calls = fresh.length;
    fresh.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    if (!site.baseline_done) {
      // প্রথমবার: আগের কলগুলো শুধু রেকর্ড হবে, পুরনো কলারদের SMS যাবে না
      d.prepare('UPDATE sites SET baseline_done = 1, baseline_at = ? WHERE id = ?').run(endDate, site.id);
      dbm.logEvent(site.id, 'info', `প্রথম সিঙ্ক: ${fresh.length}টি পুরনো কল রেকর্ড হলো, এগুলোতে SMS যাবে না`);
      return;
    }
    // পুরনো মিসড কলে SMS নয়: প্রথম সিঙ্কের আগের, বা নির্দিষ্ট মিনিটের বেশি পুরনো কল শুধু রেকর্ড হবে।
    // (পিছনে দেখার সময় বাড়ালে বা সার্ভার অনেকক্ষণ বন্ধ থাকলে একসাথে শত শত পুরনো কলারের কাছে SMS যাওয়া ঠেকায়)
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
    if (counts.old) {
      dbm.logEvent(site.id, 'info', `${counts.old}টি পুরনো মিসড কল (${cutoff}-এর আগের) শুধু রেকর্ড হলো, এগুলোতে SMS যাবে না`);
    }
  })();

  d.prepare('UPDATE sites SET last_poll_at = ?, last_poll_status = ? WHERE id = ?').run(
    time.now(),
    `ঠিক আছে — ${deep ? 'গভীর চেক, ' : sweep ? 'নিরাপত্তা চেক, ' : ''}শেষ ${windowMin} মিনিটের ${rows.length}টি কল দেখা, ${counts.new_calls}টি নতুন, ${counts.missed}টি নতুন মিসড কল, ${counts.queued}টি SMS লাইনে${
      counts.received ? `, ${counts.received}টি নতুন রিসিভড কল${counts.receivedQueued ? ` (${counts.receivedQueued}টি SMS লাইনে)` : ''}` : ''
    }${counts.old ? `, ${counts.old}টি পুরনো মিসড কল বাদ` : ''}`,
    site.id
  );
  return counts;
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
  const queue = await sendQueue(siteId);
  return { poll, queue };
}

let timer = null;
function start(intervalMs = 30000) {
  const tick = async () => {
    const sites = db().prepare('SELECT * FROM sites WHERE enabled = 1').all();
    for (const s of sites) {
      try {
        if (pollDue(s)) startPoll(s.id); // অপেক্ষা করে না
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
