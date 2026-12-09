import { CONFIG } from './config.js';
import {
  addDays,
  computeHotSlotIntervals,
  dayOfWeekBit,
  isServiceSlot,
  isTaxFreeSlot,
  localDate,
  localHour,
  localHourUtc,
  localTimeStr,
  midnightUtc,
} from './time.js';

const SLOT_MS = CONFIG.SLOT_MINUTES * 60_000;
const MAX_WATCH_SENDS_PER_TICK = 15;
const MAX_HOT_SENDS_PER_TICK = 20;
const HOT_BATCH_CONCURRENCY = 4;

export async function saveOrigin(env, origin) {
  if (typeof origin !== 'string' || !/^https?:\/\/.+/.test(origin)) return;
  await env.DB.prepare(
    `INSERT INTO app_meta (key, value) VALUES ('origin', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).bind(origin).run();
}

export function webAppSlotUrl(origin, startUtc, machineId = null) {
  if (!origin) return null;
  if (!startUtc) {
    return machineId != null ? `${origin}/?machineId=${encodeURIComponent(machineId)}` : `${origin}/`;
  }
  const date = localDate(startUtc, CONFIG.TIMEZONE);
  const machineParam = machineId != null ? `&machineId=${encodeURIComponent(machineId)}` : '';
  return `${origin}/?date=${encodeURIComponent(date)}&slot=${encodeURIComponent(startUtc)}${machineParam}`;
}

export function webAppReplyMarkup(origin, pathAndQuery = '', buttonText = 'Открыть расписание') {
  if (!origin) return undefined;
  const suffix = typeof pathAndQuery === 'string' && pathAndQuery.startsWith('/')
    ? pathAndQuery
    : '/';
  return {
    inline_keyboard: [[{ text: buttonText, web_app: { url: `${origin}${suffix}` } }]],
  };
}

export function watchNotificationReplyMarkup(origin, offerToken, startUtc, machineId = null) {
  const rows = [[{ text: '⚡ Занять', callback_data: `wb:${offerToken}` }]];
  const slotUrl = webAppSlotUrl(origin, startUtc, machineId);
  if (slotUrl) {
    rows.push([{ text: '📱 В расписание', web_app: { url: slotUrl } }]);
  }
  return { inline_keyboard: rows };
}

export function isQuietHours(nowMs = Date.now()) {
  const hour = localHour(new Date(nowMs).toISOString(), CONFIG.TIMEZONE);
  return hour >= CONFIG.QUIET_HOURS_START || hour < CONFIG.QUIET_HOURS_END;
}

export function searchBounds(date, fromHour = 0, toHour = 24) {
  const from = new Date(localHourUtc(date, fromHour, CONFIG.TIMEZONE)).toISOString();
  const to = toHour === 24
    ? new Date(midnightUtc(addDays(date, 1))).toISOString()
    : new Date(localHourUtc(date, toHour, CONFIG.TIMEZONE)).toISOString();
  return { from, to };
}

export function multiDaySearchBounds(horizonDays = CONFIG.DEFAULT_WATCH_HORIZON_DAYS, nowMs = Date.now()) {
  const horizon = Math.max(1, Math.min(CONFIG.DAYS_AHEAD, Number(horizonDays) || CONFIG.DEFAULT_WATCH_HORIZON_DAYS));
  const startDate = localDate(new Date(nowMs).toISOString(), CONFIG.TIMEZONE);
  const endDateExclusive = addDays(startDate, horizon);
  return {
    horizonDays: horizon,
    startDate,
    endDateExclusive,
    fromUtc: new Date(midnightUtc(startDate)).toISOString(),
    toUtc: new Date(midnightUtc(endDateExclusive)).toISOString(),
  };
}

function shortToken() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function formatShortDateLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).toLocaleDateString('ru-RU', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

function formatDurationLabel(slotsCount) {
  const totalMin = slotsCount * CONFIG.SLOT_MINUTES;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} мин`;
  if (m === 0) return `${h} ч`;
  return `${h} ч ${m} мин`;
}

export function localTimeRangeLabel(startUtc, endUtc) {
  return `${localTimeStr(startUtc, CONFIG.TIMEZONE)}–${localTimeStr(endUtc, CONFIG.TIMEZONE)}`;
}

function hourAllowed(hour, fromHour, toHour) {
  if (fromHour === 0 && toHour === 24) return true;
  if (fromHour < toHour) return hour >= fromHour && hour < toHour;
  if (fromHour > toHour) return hour >= fromHour || hour < toHour;
  return false;
}

function getSlotMeta(ms, cache) {
  if (cache) {
    const cached = cache.get(ms);
    if (cached) return cached;
  }
  const iso = new Date(ms).toISOString();
  const date = localDate(iso, CONFIG.TIMEZONE);
  const hour = localHour(iso, CONFIG.TIMEZONE);
  const meta = {
    ms,
    iso,
    date,
    hour,
    dowBit: dayOfWeekBit(date),
    service: isServiceSlot(iso, CONFIG.TIMEZONE),
    taxFree: isTaxFreeSlot(iso, CONFIG.TIMEZONE),
  };
  if (cache) cache.set(ms, meta);
  return meta;
}

function makeWatchDeliveryKey(userId, watchVersion, startUtc, endUtc, machineId = null, anyMachine = false) {
  if (anyMachine && machineId != null) {
    return `watch:${userId}:${watchVersion || ''}:m${machineId}:${startUtc}:${endUtc}`;
  }
  return `watch:${userId}:${watchVersion || ''}:${startUtc}:${endUtc}`;
}

function checkCandidateWindow({
  startMs,
  slotsCount,
  fromMs,
  toMs,
  daysMask,
  fromHour,
  toHour,
  maxBookDate,
  occupiedSet,
  userTaxedSlotsByDay,
  slotInfoCache,
  nowMs,
}) {
  const endMs = startMs + slotsCount * SLOT_MS;
  if (startMs <= nowMs || startMs < fromMs || endMs > toMs) {
    return { ok: false, failStep: 0 };
  }
  const firstMeta = getSlotMeta(startMs, slotInfoCache);
  if (firstMeta.date > maxBookDate) {
    return { ok: false, failStep: -1 };
  }
  if ((firstMeta.dowBit & daysMask) === 0) {
    return { ok: false, failStep: 0 };
  }

  const addedTaxedByDay = new Map();
  for (let k = 0; k < slotsCount; k++) {
    const mk = getSlotMeta(startMs + k * SLOT_MS, slotInfoCache);
    if (mk.service || occupiedSet.has(mk.iso) || !hourAllowed(mk.hour, fromHour, toHour)) {
      return { ok: false, failStep: k };
    }
    if (!mk.taxFree) {
      addedTaxedByDay.set(mk.date, (addedTaxedByDay.get(mk.date) || 0) + 1);
    }
  }

  for (const [day, addCount] of addedTaxedByDay.entries()) {
    const existingCount = userTaxedSlotsByDay?.get(day) || 0;
    if (existingCount + addCount > CONFIG.MAX_SLOTS) {
      return { ok: false, failStep: 0 };
    }
  }

  const startUtc = firstMeta.iso;
  const endUtc = new Date(endMs).toISOString();
  return { ok: true, startUtc, endUtc, date: firstMeta.date };
}

/**
 * Pure in-memory multi-day / hour-filtered window search across [fromUtc, toUtc).
 */
export function findMultiDayWindowsInMemory({
  machineId,
  fromUtc,
  toUtc,
  slotsCount,
  daysMask = CONFIG.DEFAULT_WATCH_DAYS_MASK,
  fromHour = 0,
  toHour = 24,
  occupiedSet = new Set(),
  userTaxedSlotsByDay = new Map(),
  slotInfoCache = new Map(),
  maxResults = 5,
  nowMs = Date.now(),
  skipCheck = null,
}) {
  const count = Number(slotsCount);
  if (!Number.isInteger(count) || count < 1 || count > CONFIG.MAX_SLOTS) return [];

  const fromMs = Date.parse(fromUtc);
  const toMs = Date.parse(toUtc);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) return [];

  const todayStr = localDate(new Date(nowMs).toISOString(), CONFIG.TIMEZONE);
  const maxBookDate = addDays(todayStr, CONFIG.DAYS_AHEAD);

  // Align cursor strictly to 30-min steps anchored at fromMs
  let cursorMs = fromMs;
  if (cursorMs <= nowMs) {
    const steps = Math.floor((nowMs - fromMs) / SLOT_MS) + 1;
    cursorMs = fromMs + steps * SLOT_MS;
  }

  const results = [];
  const lastPossibleStart = toMs - count * SLOT_MS;
  while (cursorMs <= lastPossibleStart && results.length < maxResults) {
    const check = checkCandidateWindow({
      startMs: cursorMs,
      slotsCount: count,
      fromMs,
      toMs,
      daysMask,
      fromHour,
      toHour,
      maxBookDate,
      occupiedSet,
      userTaxedSlotsByDay,
      slotInfoCache,
      nowMs,
    });

    if (check.failStep === -1) break;
    if (check.ok) {
      if (skipCheck && skipCheck(check.startUtc, check.endUtc)) {
        cursorMs += SLOT_MS;
        continue;
      }
      const slotStarts = Array.from({ length: count }, (_, k) => new Date(cursorMs + k * SLOT_MS).toISOString());
      results.push({
        machineId,
        slotStarts,
        startUtc: check.startUtc,
        endUtc: check.endUtc,
        pickStartUtc: check.startUtc,
        pickEndUtc: check.endUtc,
        slotsCount: count,
        date: check.date,
        dayLabel: formatShortDateLabel(check.date),
        timeLabel: localTimeRangeLabel(check.startUtc, check.endUtc),
      });
      cursorMs += count * SLOT_MS;
    } else {
      cursorMs += (check.failStep + 1) * SLOT_MS;
    }
  }

  return results;
}

/**
 * Checks whether a specific pending [startUtc, endUtc) window is still valid for the given watch.
 */
export function isSpecificRangeAvailable({
  watch,
  startUtc,
  endUtc,
  occupiedSet,
  userTaxedSlotsByDay,
  slotInfoCache,
  nowMs = Date.now(),
}) {
  if (!startUtc || !endUtc) return false;
  const startMs = Date.parse(startUtc);
  const endMs = Date.parse(endUtc);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
  const count = Number(watch.slots_count);
  if (Math.round((endMs - startMs) / SLOT_MS) !== count) return false;

  const todayStr = localDate(new Date(nowMs).toISOString(), CONFIG.TIMEZONE);
  const maxBookDate = addDays(todayStr, CONFIG.DAYS_AHEAD);

  const check = checkCandidateWindow({
    startMs,
    slotsCount: count,
    fromMs: Date.parse(watch.start_utc),
    toMs: Date.parse(watch.end_utc),
    daysMask: Number(watch.days_mask ?? CONFIG.DEFAULT_WATCH_DAYS_MASK),
    fromHour: Number(watch.from_hour ?? 0),
    toHour: Number(watch.to_hour ?? 24),
    maxBookDate,
    occupiedSet,
    userTaxedSlotsByDay,
    slotInfoCache,
    nowMs,
  });
  return check.ok;
}

/**
 * Determines whether a booked slot list satisfies and should auto-close an active watch.
 */
export function doesBookingMatchWatch(slotStarts, machineId, watch) {
  if (!watch) return false;
  if (!watch.any_machine && Number(watch.machine_id) !== Number(machineId)) return false;
  const needed = Number(watch.slots_count);
  if (!Array.isArray(slotStarts) || slotStarts.length < needed) return false;

  const sorted = [...slotStarts].sort((a, b) => Date.parse(a) - Date.parse(b));
  const watchStartMs = Date.parse(watch.start_utc);
  const watchEndMs = Date.parse(watch.end_utc);
  const daysMask = Number(watch.days_mask ?? CONFIG.DEFAULT_WATCH_DAYS_MASK);
  const fromHour = Number(watch.from_hour ?? 0);
  const toHour = Number(watch.to_hour ?? 24);

  for (let i = 0; i <= sorted.length - needed; i++) {
    let contiguous = true;
    for (let k = 0; k < needed; k++) {
      const slotIso = sorted[i + k];
      const slotMs = Date.parse(slotIso);
      if (k > 0 && slotMs - Date.parse(sorted[i + k - 1]) !== SLOT_MS) {
        contiguous = false;
        break;
      }
      if (!hourAllowed(localHour(slotIso, CONFIG.TIMEZONE), fromHour, toHour)) {
        contiguous = false;
        break;
      }
    }
    if (!contiguous) continue;

    const subStart = sorted[i];
    const subStartMs = Date.parse(subStart);
    const subEndMs = Date.parse(sorted[i + needed - 1]) + SLOT_MS;
    if (subStartMs < watchStartMs || subEndMs > watchEndMs) continue;
    if ((dayOfWeekBit(localDate(subStart, CONFIG.TIMEZONE)) & daysMask) === 0) continue;

    return true;
  }

  return false;
}

async function loadWindowContext(env, userId, fromUtc, toUtc) {
  const fromDate = localDate(fromUtc, CONFIG.TIMEZONE);
  const toDayDate = localDate(new Date(Date.parse(toUtc) - 1).toISOString(), CONFIG.TIMEZONE);
  const queryStart = new Date(midnightUtc(fromDate)).toISOString();
  const queryEnd = new Date(midnightUtc(addDays(toDayDate, 1))).toISOString();

  const { results } = await env.DB.prepare(
    `SELECT bs.machine_id, bs.slot_start, b.user_id
     FROM booking_slots bs
     JOIN bookings b ON b.id = bs.booking_id
     WHERE bs.slot_start >= ? AND bs.slot_start < ?`
  ).bind(queryStart, queryEnd).all();

  const occupiedByMachine = new Map();
  const userTaxedSlotsByDay = new Map();

  for (const row of results) {
    let set = occupiedByMachine.get(row.machine_id);
    if (!set) {
      set = new Set();
      occupiedByMachine.set(row.machine_id, set);
    }
    set.add(row.slot_start);

    if (userId != null && row.user_id === userId && !isTaxFreeSlot(row.slot_start, CONFIG.TIMEZONE)) {
      const d = localDate(row.slot_start, CONFIG.TIMEZONE);
      userTaxedSlotsByDay.set(d, (userTaxedSlotsByDay.get(d) || 0) + 1);
    }
  }

  return { occupiedByMachine, userTaxedSlotsByDay };
}

/**
 * Single-machine search wrapper kept compatible with existing callers and tests.
 */
export async function findWindows(
  env,
  userId,
  machineId,
  fromUtc,
  toUtc,
  slotsCount,
  nowMs = Date.now(),
  maxResults = 5,
  options = {}
) {
  const { occupiedByMachine, userTaxedSlotsByDay } = await loadWindowContext(env, userId, fromUtc, toUtc);
  return findMultiDayWindowsInMemory({
    machineId,
    fromUtc,
    toUtc,
    slotsCount,
    daysMask: options.daysMask ?? CONFIG.DEFAULT_WATCH_DAYS_MASK,
    fromHour: options.fromHour ?? 0,
    toHour: options.toHour ?? 24,
    occupiedSet: occupiedByMachine.get(machineId) || new Set(),
    userTaxedSlotsByDay,
    maxResults,
    nowMs,
  });
}

export async function findMultiDayWindows(
  env,
  userId,
  machines,
  { fromUtc, toUtc, slotsCount, daysMask = CONFIG.DEFAULT_WATCH_DAYS_MASK, fromHour = 0, toHour = 24, maxResults = 5 },
  nowMs = Date.now()
) {
  if (!machines || machines.length === 0) return [];
  const { occupiedByMachine, userTaxedSlotsByDay } = await loadWindowContext(env, userId, fromUtc, toUtc);
  const slotInfoCache = new Map();

  const perMachine = machines.map(m =>
    findMultiDayWindowsInMemory({
      machineId: m.id,
      fromUtc,
      toUtc,
      slotsCount,
      daysMask,
      fromHour,
      toHour,
      occupiedSet: occupiedByMachine.get(m.id) || new Set(),
      userTaxedSlotsByDay,
      slotInfoCache,
      maxResults,
      nowMs,
    }).map(w => ({ ...w, machineName: m.name }))
  );

  return perMachine
    .flat()
    .sort((a, b) => Date.parse(a.startUtc) - Date.parse(b.startUtc) || a.machineId - b.machineId)
    .slice(0, maxResults);
}

export async function findWindow(env, userId, machineId, fromUtc, toUtc, slotsCount, nowMs = Date.now()) {
  const list = await findWindows(env, userId, machineId, fromUtc, toUtc, slotsCount, nowMs, 1);
  return list[0] || null;
}

function overlapsRange(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

// A short lease prevents overlapping cron invocations from sending the same notification.
// Failed sends clean up their claim so future ticks can retry; expired leases are reclaimable.
async function deliver(env, id, userId, text, tgApi, extra = {}, nowSec = Math.floor(Date.now() / 1000)) {
  const claim = await env.DB.prepare(
    `INSERT INTO notification_deliveries (id, claimed_at) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET claimed_at = excluded.claimed_at
     WHERE sent_at IS NULL AND claimed_at < ?`
  ).bind(id, nowSec, nowSec - 300).run();
  if (!claim.meta.changes) return false;
  try {
    await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: userId, text, ...extra });
    await env.DB.prepare('UPDATE notification_deliveries SET sent_at = ? WHERE id = ?').bind(nowSec, id).run();
    return true;
  } catch (e) {
    await env.DB.prepare(
      'DELETE FROM notification_deliveries WHERE id = ? AND sent_at IS NULL AND claimed_at = ?'
    ).bind(id, nowSec).run();
    console.error('Notification delivery failed:', e.message);
    return false;
  }
}

/**
 * Scheduled notification worker:
 * 1) Booking start/end reminders (notification_settings.reminders = 1)
 * 2) Personal watches (5-min stability delay, batched reads, persistent across notifies, 1-tap offer button)
 * 3) Hot slot broadcasts (2-min delay, still-free verification, deep-link button, watch dedup)
 * 4) Retention cleanup
 */
export async function sendNotifications(env, tgApi, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const nowIso = new Date(nowMs).toISOString();
  const soonIso = new Date(nowMs + 10 * 60_000).toISOString();
  const quiet = isQuietHours(nowMs);

  const originRow = await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'origin'").first();
  const savedOrigin = originRow?.value || null;
  const defaultReplyMarkup = webAppReplyMarkup(savedOrigin);
  const defaultExtra = defaultReplyMarkup ? { reply_markup: defaultReplyMarkup } : {};
  const watchNotifiedList = []; // { userId, machineId, startMs, endMs }

  // ---------------------------------------------------------------------------
  // 1. Booking start/end reminders
  // ---------------------------------------------------------------------------
  const { results: reminderRows } = await env.DB.prepare(
    `SELECT b.*, m.name
     FROM bookings b
     JOIN notification_settings n ON n.user_id = b.user_id AND n.reminders = 1
     JOIN machines m ON m.id = b.machine_id AND m.active = 1
     WHERE (b.start_utc > ? AND b.start_utc <= ?) OR (b.end_utc > ? AND b.end_utc <= ?)`
  ).bind(nowIso, soonIso, nowIso, soonIso).all();

  for (const b of reminderRows) {
    const reminderSlotUrl = webAppSlotUrl(savedOrigin, b.start_utc, b.machine_id);
    const reminderExtra = reminderSlotUrl
      ? { reply_markup: { inline_keyboard: [[{ text: 'Открыть расписание', web_app: { url: reminderSlotUrl } }]] } }
      : defaultExtra;
    if (b.start_utc > nowIso && b.start_utc <= soonIso) {
      await deliver(
        env,
        `reminder:start:${b.user_id}:${b.machine_id}:${b.start_utc}`,
        b.user_id,
        `🧺 Скоро стирка: ${b.name}, ${localTimeStr(b.start_utc)}–${localTimeStr(b.end_utc)}.`,
        tgApi,
        reminderExtra,
        nowSec
      );
    }
    if (b.end_utc > nowIso && b.end_utc <= soonIso) {
      await deliver(
        env,
        `reminder:end:${b.user_id}:${b.machine_id}:${b.end_utc}`,
        b.user_id,
        `🧺 Стирка (${b.name}) заканчивается в ${localTimeStr(b.end_utc)}. Не забудьте забрать вещи.`,
        tgApi,
        reminderExtra,
        nowSec
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Personal availability watches (batched reads + 5-min continuous delay)
  // ---------------------------------------------------------------------------
  const { results: watches } = await env.DB.prepare(
    `SELECT w.*, m.name AS machine_name, m.active AS machine_active
     FROM availability_watches w
     JOIN machines m ON m.id = w.machine_id
     WHERE w.end_utc > ?
     ORDER BY w.created_at ASC`
  ).bind(nowIso).all();

  if (watches.length > 0) {
    let minStartMs = Date.parse(watches[0].start_utc);
    let maxEndMs = Date.parse(watches[0].end_utc);
    for (const w of watches) {
      const s = Date.parse(w.start_utc);
      const e = Date.parse(w.end_utc);
      if (Number.isFinite(s) && s < minStartMs) minStartMs = s;
      if (Number.isFinite(e) && e > maxEndMs) maxEndMs = e;
    }

    const effectiveMinMs = Math.max(minStartMs, midnightUtc(localDate(nowIso, CONFIG.TIMEZONE)));
    const minDay = localDate(new Date(effectiveMinMs).toISOString(), CONFIG.TIMEZONE);
    const maxDay = localDate(new Date(Math.max(effectiveMinMs, maxEndMs - 1)).toISOString(), CONFIG.TIMEZONE);
    const spanStartIso = new Date(midnightUtc(minDay)).toISOString();
    const spanEndIso = new Date(midnightUtc(addDays(maxDay, 1))).toISOString();

    const [{ results: allSlotRows }, { results: deliveredRows }, { results: activeMachines }] = await env.DB.batch([
      env.DB.prepare(
        `SELECT bs.machine_id, bs.slot_start, b.user_id
         FROM booking_slots bs
         JOIN bookings b ON b.id = bs.booking_id
         WHERE bs.slot_start >= ? AND bs.slot_start < ?`
      ).bind(spanStartIso, spanEndIso),
      env.DB.prepare(
        `SELECT id FROM notification_deliveries WHERE id LIKE 'watch:%' AND sent_at IS NOT NULL`
      ),
      env.DB.prepare(
        `SELECT id, name FROM machines WHERE active = 1 ORDER BY id ASC`
      ),
    ]);

    const activeMachinesById = new Map((activeMachines || []).map(m => [m.id, m]));
    const occupiedByMachine = new Map();
    const userTaxedByUserDay = new Map();
    for (const r of allSlotRows) {
      let mSet = occupiedByMachine.get(r.machine_id);
      if (!mSet) {
        mSet = new Set();
        occupiedByMachine.set(r.machine_id, mSet);
      }
      mSet.add(r.slot_start);

      if (!isTaxFreeSlot(r.slot_start, CONFIG.TIMEZONE)) {
        let dayMap = userTaxedByUserDay.get(r.user_id);
        if (!dayMap) {
          dayMap = new Map();
          userTaxedByUserDay.set(r.user_id, dayMap);
        }
        const d = localDate(r.slot_start, CONFIG.TIMEZONE);
        dayMap.set(d, (dayMap.get(d) || 0) + 1);
      }
    }

    const sentWatchKeys = new Set(deliveredRows.map(r => r.id));
    const slotInfoCache = new Map();
    const pendingStateUpdates = [];
    const readyToNotify = [];

    for (const w of watches) {
      const isAnyMachine = Boolean(w.any_machine);
      if (isAnyMachine) {
        if (!activeMachines || activeMachines.length === 0) continue;
      } else if (!w.machine_active) {
        continue;
      }
      const userTaxedSlotsByDay = userTaxedByUserDay.get(w.user_id) || new Map();
      const watchVersion = w.created_at;

      let candidate = null;
      let candidateMachine = null;
      let isSamePending = false;

      if (w.pending_start_utc && w.pending_end_utc && w.pending_since != null) {
        const pendingMid = isAnyMachine ? (w.pending_machine_id || w.machine_id) : w.machine_id;
        const pendingMachine = isAnyMachine
          ? activeMachinesById.get(pendingMid)
          : { id: w.machine_id, name: w.machine_name };
        if (pendingMachine) {
          const pendingOccupiedSet = occupiedByMachine.get(pendingMachine.id) || new Set();
          const pendingKey = makeWatchDeliveryKey(
            w.user_id, watchVersion, w.pending_start_utc, w.pending_end_utc, pendingMachine.id, isAnyMachine
          );
          if (!sentWatchKeys.has(pendingKey) && isSpecificRangeAvailable({
            watch: w,
            startUtc: w.pending_start_utc,
            endUtc: w.pending_end_utc,
            occupiedSet: pendingOccupiedSet,
            userTaxedSlotsByDay,
            slotInfoCache,
            nowMs,
          })) {
            candidate = {
              startUtc: w.pending_start_utc,
              endUtc: w.pending_end_utc,
              date: localDate(w.pending_start_utc, CONFIG.TIMEZONE),
              dayLabel: formatShortDateLabel(localDate(w.pending_start_utc, CONFIG.TIMEZONE)),
              timeLabel: localTimeRangeLabel(w.pending_start_utc, w.pending_end_utc),
            };
            candidateMachine = pendingMachine;
            isSamePending = true;
          }
        }
      }

      if (!candidate) {
        const searchMachines = isAnyMachine
          ? activeMachines
          : [{ id: w.machine_id, name: w.machine_name }];
        let best = null;
        for (const m of searchMachines) {
          const found = findMultiDayWindowsInMemory({
            machineId: m.id,
            fromUtc: w.start_utc,
            toUtc: w.end_utc,
            slotsCount: w.slots_count,
            daysMask: Number(w.days_mask ?? CONFIG.DEFAULT_WATCH_DAYS_MASK),
            fromHour: Number(w.from_hour ?? 0),
            toHour: Number(w.to_hour ?? 24),
            occupiedSet: occupiedByMachine.get(m.id) || new Set(),
            userTaxedSlotsByDay,
            slotInfoCache,
            maxResults: 1,
            nowMs,
            skipCheck: (s, e) => sentWatchKeys.has(
              makeWatchDeliveryKey(w.user_id, watchVersion, s, e, m.id, isAnyMachine)
            ),
          });
          if (found.length > 0) {
            const cand = found[0];
            const candMs = Date.parse(cand.startUtc);
            if (!best || candMs < best.startMs || (candMs === best.startMs && m.id < best.machine.id)) {
              best = { candidate: cand, machine: m, startMs: candMs };
            }
          }
        }
        if (best) {
          candidate = best.candidate;
          candidateMachine = best.machine;
        }
      }

      if (!candidate || !candidateMachine) {
        if (w.pending_start_utc || w.pending_end_utc || w.pending_since != null || w.pending_machine_id != null) {
          pendingStateUpdates.push(
            env.DB.prepare(
              `UPDATE availability_watches
               SET pending_start_utc = NULL, pending_end_utc = NULL, pending_since = NULL, pending_machine_id = NULL
               WHERE user_id = ? AND created_at = ?`
            ).bind(w.user_id, watchVersion)
          );
        }
        continue;
      }

      const pendingSince = isSamePending ? Number(w.pending_since) : nowSec;
      const delayElapsed = nowSec - pendingSince >= CONFIG.WATCH_DELAY_SECONDS;
      const cooldownElapsed = w.last_notified_at == null || (nowSec - Number(w.last_notified_at)) >= CONFIG.WATCH_NOTIFY_COOLDOWN_SECONDS;

      if (!delayElapsed || !cooldownElapsed || readyToNotify.length >= MAX_WATCH_SENDS_PER_TICK) {
        if (!isSamePending) {
          pendingStateUpdates.push(
            env.DB.prepare(
              `UPDATE availability_watches
               SET pending_start_utc = ?, pending_end_utc = ?, pending_since = ?, pending_machine_id = ?
               WHERE user_id = ? AND created_at = ?`
            ).bind(candidate.startUtc, candidate.endUtc, nowSec, candidateMachine.id, w.user_id, watchVersion)
          );
        }
        continue;
      }

      readyToNotify.push({
        watch: w,
        candidate,
        candidateMachine,
        watchVersion,
        isSamePending,
        deliveryKey: makeWatchDeliveryKey(
          w.user_id, watchVersion, candidate.startUtc, candidate.endUtc, candidateMachine.id, isAnyMachine
        ),
        offerToken: shortToken(),
      });
    }

    const postUpdates = [];
    if (readyToNotify.length > 0) {
      // Pre-claim lease and pre-insert watch_offers before calling tgApi so quick user clicks never 404
      // and concurrent cron ticks never double-send the same window.
      const preStmts = [];
      for (const item of readyToNotify) {
        const offerExpiresAt = Math.min(Math.floor(Date.parse(item.candidate.startUtc) / 1000), nowSec + 24 * 3600);
        preStmts.push(
          env.DB.prepare(
            `INSERT INTO notification_deliveries (id, claimed_at) VALUES (?, ?)
             ON CONFLICT(id) DO UPDATE SET claimed_at = excluded.claimed_at
             WHERE sent_at IS NULL AND claimed_at < ?`
          ).bind(item.deliveryKey, nowSec, nowSec - 300),
          env.DB.prepare(
            `INSERT OR REPLACE INTO watch_offers (token, user_id, machine_id, start_utc, end_utc, watch_version, booking_id, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`
          ).bind(
            item.offerToken,
            item.watch.user_id,
            item.candidateMachine.id,
            item.candidate.startUtc,
            item.candidate.endUtc,
            item.watchVersion,
            nowSec,
            offerExpiresAt
          )
        );
      }

      const preRes = await env.DB.batch(preStmts);
      const claimedItems = [];
      readyToNotify.forEach((item, idx) => {
        if ((preRes[idx * 2]?.meta?.changes || 0) > 0) {
          claimedItems.push(item);
        } else {
          postUpdates.push(env.DB.prepare('DELETE FROM watch_offers WHERE token = ?').bind(item.offerToken));
        }
      });

      for (const item of claimedItems) {
        const w = item.watch;
        const candidate = item.candidate;
        const machine = item.candidateMachine;
        const text =
          `🔔 Появилось свободное время!\n\n` +
          `🫧 ${machine.name}\n` +
          `📅 ${candidate.dayLabel} • ${candidate.timeLabel} (${formatDurationLabel(w.slots_count)})\n\n` +
          `Нажмите «⚡ Занять», чтобы сразу оформить бронь.`;

        try {
          await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
            chat_id: w.user_id,
            text,
            disable_notification: quiet,
            reply_markup: watchNotificationReplyMarkup(savedOrigin, item.offerToken, candidate.startUtc, machine.id),
          });
          sentWatchKeys.add(item.deliveryKey);
          watchNotifiedList.push({
            userId: w.user_id,
            machineId: machine.id,
            startMs: Date.parse(candidate.startUtc),
            endMs: Date.parse(candidate.endUtc),
          });
          postUpdates.push(
            env.DB.prepare('UPDATE notification_deliveries SET sent_at = ? WHERE id = ?').bind(nowSec, item.deliveryKey),
            env.DB.prepare(
              `UPDATE availability_watches
               SET pending_start_utc = NULL, pending_end_utc = NULL, pending_since = NULL, pending_machine_id = NULL, last_notified_at = ?
               WHERE user_id = ? AND created_at = ?`
            ).bind(nowSec, w.user_id, item.watchVersion)
          );
        } catch {
          postUpdates.push(
            env.DB.prepare(
              'DELETE FROM notification_deliveries WHERE id = ? AND sent_at IS NULL AND claimed_at = ?'
            ).bind(item.deliveryKey, nowSec),
            env.DB.prepare('DELETE FROM watch_offers WHERE token = ?').bind(item.offerToken)
          );
          if (!item.isSamePending) {
            postUpdates.push(
              env.DB.prepare(
                `UPDATE availability_watches
                 SET pending_start_utc = ?, pending_end_utc = ?, pending_since = ?, pending_machine_id = ?
                 WHERE user_id = ? AND created_at = ?`
              ).bind(candidate.startUtc, candidate.endUtc, nowSec, machine.id, w.user_id, item.watchVersion)
            );
          }
        }
      }
    }

    const allWatchWrites = [...pendingStateUpdates, ...postUpdates];
    if (allWatchWrites.length > 0) {
      await env.DB.batch(allWatchWrites);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Hot-slot broadcasts (2-min delay + remaining free check + deep-link)
  // ---------------------------------------------------------------------------
  await env.DB.prepare(
    `UPDATE hot_slot_events SET status = 'cancelled'
     WHERE status = 'pending' AND (expires_at <= ? OR end_utc <= ?)`
  ).bind(nowIso, nowIso).run();

  let remainingBudget = MAX_HOT_SENDS_PER_TICK;
  const hotCutoff = nowSec - CONFIG.HOT_SLOT_DELAY_SECONDS;
  const { results: hotEvents } = await env.DB.prepare(
    `SELECT e.*, m.name AS machine_name
     FROM hot_slot_events e
     JOIN machines m ON m.id = e.machine_id AND m.active = 1
     WHERE e.status = 'pending' AND e.created_at <= ?
     ORDER BY e.created_at ASC
     LIMIT 5`
  ).bind(hotCutoff).all();

  for (const ev of hotEvents) {
    if (remainingBudget <= 0) break;

    const eventStartMs = Date.parse(ev.start_utc);
    const eventEndMs = Date.parse(ev.end_utc);
    const { results: occupiedRows } = await env.DB.prepare(
      `SELECT slot_start FROM booking_slots
       WHERE machine_id = ? AND slot_start >= ? AND slot_start < ?`
    ).bind(ev.machine_id, ev.start_utc, ev.end_utc).all();

    const takenSet = new Set(occupiedRows.map(r => r.slot_start));
    const eventSlots = [];
    for (let t = eventStartMs; t < eventEndMs; t += SLOT_MS) {
      eventSlots.push(new Date(t).toISOString());
    }
    const stillFreeSlots = eventSlots.filter(s => !takenSet.has(s));
    const activeIntervals = computeHotSlotIntervals({
      oldMachineId: ev.machine_id,
      oldSlots: stillFreeSlots,
      nowMs,
    });

    if (!activeIntervals.length) {
      await env.DB.prepare("UPDATE hot_slot_events SET status = 'cancelled' WHERE id = ?").bind(ev.id).run();
      continue;
    }

    const fetchLimit = Math.max(remainingBudget, remainingBudget + watchNotifiedList.length);
    const { results: recipients } = await env.DB.prepare(
      `SELECT n.user_id
       FROM notification_settings n
       LEFT JOIN hot_slot_deliveries d
         ON d.event_id = ? AND d.user_id = n.user_id
       WHERE n.hot_slots = 1
         AND n.user_id != ?
         AND (n.hot_slot_machine_id IS NULL OR n.hot_slot_machine_id = ?)
         AND (
           d.user_id IS NULL
           OR (d.status = 'claimed' AND d.next_attempt_at <= ? AND (d.next_attempt_at > 0 OR d.claimed_at < ?))
         )
       ORDER BY n.user_id ASC
       LIMIT ?`
    ).bind(ev.id, ev.created_by, ev.machine_id, nowSec, nowSec - 300, fetchLimit).all();

    if (recipients.length > 0) {
      const toSkip = [];
      const toSend = [];
      for (const r of recipients) {
        const coveredByWatch = watchNotifiedList.some(w =>
          w.userId === r.user_id &&
          w.machineId === ev.machine_id &&
          overlapsRange(eventStartMs, eventEndMs, w.startMs, w.endMs)
        );
        if (coveredByWatch) {
          toSkip.push(r.user_id);
        } else if (toSend.length < remainingBudget) {
          toSend.push(r.user_id);
        }
      }

      const claimStmts = [
        ...toSkip.map(uid =>
          env.DB.prepare(
            `INSERT INTO hot_slot_deliveries (event_id, user_id, status, claimed_at, next_attempt_at)
             VALUES (?, ?, 'skipped', ?, 0)
             ON CONFLICT(event_id, user_id) DO UPDATE SET
               status = 'skipped', claimed_at = excluded.claimed_at, next_attempt_at = 0
             WHERE status = 'claimed'`
          ).bind(ev.id, uid, nowSec)
        ),
        ...toSend.map(uid =>
          env.DB.prepare(
            `INSERT INTO hot_slot_deliveries (event_id, user_id, status, claimed_at, next_attempt_at)
             VALUES (?, ?, 'claimed', ?, 0)
             ON CONFLICT(event_id, user_id) DO UPDATE SET
               claimed_at = excluded.claimed_at, next_attempt_at = 0
             WHERE status = 'claimed' AND next_attempt_at <= ? AND (next_attempt_at > 0 OR claimed_at < ?)`
          ).bind(ev.id, uid, nowSec, nowSec, nowSec - 300)
        ),
      ];

      const claimRes = claimStmts.length ? await env.DB.batch(claimStmts) : [];
      const claimedUsers = toSend.filter((_, idx) => (claimRes[toSkip.length + idx]?.meta?.changes || 0) > 0);

      if (claimedUsers.length > 0) {
        const intervalLines = activeIntervals.map(iv => {
          const dLabel = formatShortDateLabel(localDate(iv.startUtc, CONFIG.TIMEZONE));
          return `📅 ${dLabel} • ${localTimeRangeLabel(iv.startUtc, iv.endUtc)} (${formatDurationLabel(iv.slotsCount)})`;
        });
        const msgText =
          `🔥 Освободилось окно!\n\n` +
          `🫧 ${ev.machine_name}\n` +
          intervalLines.join('\n') +
          `\n\nОткройте расписание, чтобы занять подходящее время.`;

        const slotUrl = webAppSlotUrl(ev.origin || savedOrigin, activeIntervals[0].startUtc, ev.machine_id);
        const eventMarkup = slotUrl
          ? { inline_keyboard: [[{ text: '📱 Открыть слот', web_app: { url: slotUrl } }]] }
          : undefined;
        const payloadBase = {
          text: msgText,
          disable_notification: quiet,
          ...(eventMarkup ? { reply_markup: eventMarkup } : {}),
        };

        const updateStmts = [];
        for (let i = 0; i < claimedUsers.length; i += HOT_BATCH_CONCURRENCY) {
          const chunk = claimedUsers.slice(i, i + HOT_BATCH_CONCURRENCY);
          const settled = await Promise.allSettled(
            chunk.map(uid => tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', { chat_id: uid, ...payloadBase }))
          );
          settled.forEach((outcome, idx) => {
            const uid = chunk[idx];
            if (outcome.status === 'fulfilled') {
              updateStmts.push(
                env.DB.prepare(
                  "UPDATE hot_slot_deliveries SET status = 'sent', sent_at = ?, next_attempt_at = 0 WHERE event_id = ? AND user_id = ?"
                ).bind(nowSec, ev.id, uid)
              );
            } else {
              const err = outcome.reason;
              if (err?.tgCode === 403 || err?.tgCode === 400) {
                updateStmts.push(
                  env.DB.prepare(
                    "UPDATE hot_slot_deliveries SET status = 'failed', next_attempt_at = 0 WHERE event_id = ? AND user_id = ?"
                  ).bind(ev.id, uid)
                );
              } else {
                const delay = Math.max(10, Number(err?.retryAfter) || 60);
                updateStmts.push(
                  env.DB.prepare(
                    "UPDATE hot_slot_deliveries SET status = 'claimed', claimed_at = ?, next_attempt_at = ? WHERE event_id = ? AND user_id = ?"
                  ).bind(nowSec, nowSec + delay, ev.id, uid)
                );
              }
            }
          });
        }

        remainingBudget -= claimedUsers.length;
        if (updateStmts.length > 0) {
          await env.DB.batch(updateStmts);
        }
      }
    }

    const pendingLeft = await env.DB.prepare(
      `SELECT EXISTS(
         SELECT 1 FROM notification_settings n
         LEFT JOIN hot_slot_deliveries d ON d.event_id = ? AND d.user_id = n.user_id
         WHERE n.hot_slots = 1 AND n.user_id != ?
           AND (n.hot_slot_machine_id IS NULL OR n.hot_slot_machine_id = ?)
           AND (d.user_id IS NULL OR d.status = 'claimed')
       ) AS has_pending`
    ).bind(ev.id, ev.created_by, ev.machine_id).first();
    if (!pendingLeft?.has_pending) {
      await env.DB.prepare("UPDATE hot_slot_events SET status = 'done' WHERE id = ?").bind(ev.id).run();
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Retention cleanup
  // ---------------------------------------------------------------------------
  await env.DB.batch([
    env.DB.prepare('DELETE FROM availability_watches WHERE end_utc <= ?').bind(nowIso),
    env.DB.prepare('DELETE FROM notification_deliveries WHERE claimed_at < ?').bind(nowSec - 14 * 86400),
    env.DB.prepare('DELETE FROM contact_replies WHERE expires_at < ?').bind(nowSec),
    env.DB.prepare('DELETE FROM hot_slot_events WHERE created_at < ?').bind(nowSec - 7 * 86400),
    env.DB.prepare('DELETE FROM watch_offers WHERE expires_at <= ?').bind(nowSec),
  ]);
}
