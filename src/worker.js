import { CONFIG, validRoom } from './config.js';
import { normalizeAndCalculate, formatMinutesRu } from './calculatorEngine.js';
import { validateInitData } from './telegram.js';
import {
  dayTimeline,
  validateSlots,
  localDate,
  localHour,
  localTimeStr,
  checkDailySlotLimit,
  countQuotaSlots,
  computeHotSlotIntervals,
  addDays,
  midnightUtc,
  validDate,
  isServiceDate,
  isServiceSlot,
  SERVICE_DAY_ERROR,
} from './time.js';
import { dailyLimitAssertions, mergeNeighborAssertions, validateHorizon, mutationError } from './invariants.js';
import {
  findWindows,
  findMultiDayWindows,
  multiDaySearchBounds,
  doesBookingMatchWatch,
  localTimeRangeLabel,
  sendNotifications,
  searchBounds,
  saveOrigin,
  webAppSlotUrl,
} from './notifications.js';
import { getMachineGuide } from './machineGuides.js';

// ─── CORS ────────────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

function err(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

// ─── Auth helper ─────────────────────────────────────────────────────────────

async function auth(request, env) {
  let initData;
  let body = {};
  // Prefer Authorization so callers do not need to expose Telegram init data
  // in a URL. Keep accepting the existing `tma` scheme and legacy raw value.
  const authorization = request.headers.get('Authorization')?.trim() || '';
  const headerInitData = authorization.replace(/^tma\s+/i, '').trim();
  if (request.method === 'GET') {
    initData = headerInitData || new URL(request.url).searchParams.get('initData');
  } else {
    // DELETE and contact requests may intentionally have no body when the
    // credentials are supplied in Authorization. Parse JSON only when bytes
    // are present, preserving the existing body-based initData path.
    const rawBody = await request.text();
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw Object.assign(new Error('Неверный формат запроса.'), { status: 400 });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('Неверный формат запроса.'), { status: 400 });
    }
    initData = headerInitData || body.initData;
  }
  const result = await validateInitData(initData, env.TELEGRAM_BOT_TOKEN);
  if (!result.ok) {
    if (initData === 'demo' && env.ALLOW_DEMO_READ === '1') {
      if (request.method !== 'GET') throw Object.assign(new Error('Демо-режим — запись недоступна.'), { status: 403 });
      return { user: { id: 123456789, first_name: 'Демо', display_name: 'Демо', room: '101' }, body };
    }
    throw Object.assign(new Error(result.error), { status: 401 });
  }
  return { user: result.user, body };
}

// ─── Telegram Bot API helper ─────────────────────────────────────────────────

async function tgApi(botToken, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw Object.assign(
      new Error('Telegram не доставил сообщение. Получатель должен открыть бота и нажать «Старт».'),
      {
        status: 502,
        tgCode: data?.error_code || res.status,
        retryAfter: data?.parameters?.retry_after || null,
      },
    );
  }
  return data;
}

// ─── Route helpers ───────────────────────────────────────────────────────────

function matchRoute(method, pattern, reqMethod, pathname) {
  if (reqMethod !== method) return null;
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  if (patternParts.length !== pathParts.length) return null;
  const params = {};
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(':')) {
      params[patternParts[i].slice(1)] = pathParts[i];
    } else if (patternParts[i] !== pathParts[i]) {
      return null;
    }
  }
  return params;
}

// ─── Route implementations ──────────────────────────────────────────────────

// POST /api/register
async function handleRegister(request, env) {
  const { user, body } = await auth(request, env);
  const { displayName, room } = body;
  const normalizedRoom = typeof room === 'string' ? room.trim() : String(room ?? '').trim();
  if (!displayName || typeof displayName !== 'string' || displayName.trim().length === 0 || displayName.trim().length > 50) {
    return err('Введите имя.');
  }
  if (!validRoom(normalizedRoom)) {
    return err('Укажите реальную комнату (этажи 1–5, комнаты 1–21, например: 204).');
  }
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (telegram_id, first_name, username, display_name, room, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(telegram_id) DO UPDATE SET
       first_name = excluded.first_name,
       username = excluded.username,
       display_name = excluded.display_name,
       room = excluded.room,
       updated_at = excluded.updated_at`
  ).bind(
    user.id,
    user.first_name,
    user.username || null,
    displayName.trim(),
    normalizedRoom,
    now,
    now,
  ).run();

  const dbUser = await env.DB.prepare('SELECT * FROM users WHERE telegram_id = ?').bind(user.id).first();
  return json({ ok: true, user: dbUser });
}

// GET /api/me
async function handleGetMe(request, env) {
  const { user } = await auth(request, env);
  if (user.id === 123456789) return json({ ok: true, user: { ...user, seen_patch_version: null, default_machine_id: null } });
  if (user.first_name || Object.prototype.hasOwnProperty.call(user, 'username')) {
    await env.DB.prepare(`UPDATE users
      SET username = ?, first_name = COALESCE(?, first_name), updated_at = ?
      WHERE telegram_id = ?`)
      .bind(user.username || null, user.first_name || null, new Date().toISOString(), user.id).run();
  }
  const dbUser = await env.DB.prepare('SELECT * FROM users WHERE telegram_id = ?').bind(user.id).first();
  if (!dbUser) return err('Пользователь не найден. Зарегистрируйтесь.', 404);
  return json({ ok: true, user: dbUser });
}

// PATCH /api/me
async function handlePatchMe(request, env) {
  const { user, body } = await auth(request, env);
  const { displayName, room } = body;
  const normalizedRoom = typeof room === 'string' ? room.trim() : String(room ?? '').trim();
  if (!displayName || typeof displayName !== 'string' || displayName.trim().length === 0 || displayName.trim().length > 50) {
    return err('Введите имя.');
  }
  if (!validRoom(normalizedRoom)) {
    return err('Укажите реальную комнату (этажи 1–5, комнаты 1–21, например: 204).');
  }
  const now = new Date().toISOString();
  // Telegram may omit username on accounts that do not have one; storing NULL
  // keeps contact links and profile data in sync with the current account.
  const result = await env.DB.prepare(
    `UPDATE users SET display_name = ?, room = ?,
       first_name = COALESCE(?, first_name),
       username = ?, updated_at = ?
     WHERE telegram_id = ?`
  ).bind(displayName.trim(), normalizedRoom, user.first_name || null, user.username || null, now, user.id).run();
  if (!result.meta.changes) return err('Пользователь не найден. Зарегистрируйтесь.', 404);
  const dbUser = await env.DB.prepare('SELECT * FROM users WHERE telegram_id = ?').bind(user.id).first();
  return json({ ok: true, user: dbUser });
}

// GET /api/machines
async function handleMachines(request, env) {
  await auth(request, env);
  const { results } = await env.DB.prepare('SELECT * FROM machines WHERE active = 1 ORDER BY id ASC').all();
  const machines = results.map(m => ({ ...m, guide: getMachineGuide(m.id) }));
  return json({ ok: true, machines, config: {
    timezone: CONFIG.TIMEZONE, maxSlots: CONFIG.MAX_SLOTS, maxMergedSlots: CONFIG.MAX_MERGED_SLOTS,
    daysAhead: CONFIG.DAYS_AHEAD, daysBehind: CONFIG.DAYS_BEHIND, roomFloors: CONFIG.ROOM_FLOORS,
    roomFirst: CONFIG.ROOM_FIRST, roomLast: CONFIG.ROOM_LAST,
    taxFreeStartHour: CONFIG.TAX_FREE_START_HOUR, taxFreeEndHour: CONFIG.TAX_FREE_END_HOUR,
    hotSlotMinSlots: CONFIG.HOT_SLOT_MIN_SLOTS, hotSlotHorizonHours: CONFIG.HOT_SLOT_HORIZON_HOURS,
  } });
}

async function autoPruneOldData(env) {
  try {
    const cutoff = new Date(midnightUtc(addDays(localDate(Date.now()), -CONFIG.DAYS_BEHIND))).toISOString();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM booking_slots WHERE slot_start < ?').bind(cutoff),
      env.DB.prepare('DELETE FROM bookings WHERE end_utc < ?').bind(cutoff),
      env.DB.prepare('DELETE FROM booking_revision_claims WHERE booking_id NOT IN (SELECT id FROM bookings)'),
    ]);
  } catch (e) {
    console.error('autoPruneOldData error:', e);
  }
}

// GET /api/schedule
async function handleSchedule(request, env) {
  const { user } = await auth(request, env);
  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const machineId = Number(url.searchParams.get('machine_id'));
  // These checks are independent, so fetch both flags in one D1 round-trip.
  // The demo user still bypasses registration, while machine availability is
  // always enforced.
  const access = await env.DB.prepare(`
    SELECT
      EXISTS(SELECT 1 FROM users WHERE telegram_id = ?) AS registered,
      EXISTS(SELECT 1 FROM machines WHERE id = ? AND active = 1) AS machine_active
  `).bind(user.id, Number.isFinite(machineId) ? machineId : 0).first();
  if (user.id !== 123456789 && !access?.registered)
    return err('Сначала зарегистрируйтесь.', 403);
  if (!date || !machineId) return err('Укажите date и machine_id.');
  if (!access?.machine_active)
    return err('Машина недоступна.', 404);

  const today = localDate(new Date(), CONFIG.TIMEZONE);
  const minDate = addDays(today, -CONFIG.DAYS_BEHIND);
  const maxDate = addDays(today, CONFIG.DAYS_AHEAD);
  if (date < minDate || date > maxDate) {
    return err(`Доступен просмотр только от ${minDate} до ${maxDate}.`);
  }

  let slots;
  try {
    slots = dayTimeline(date);
  } catch {
    return err('Неверная дата.');
  }

  // Fetch booking_slots for this machine in a window extending 6h before and after the day
  // to properly resolve contiguous bookings crossing midnight.
  const dayFirstMs = new Date(slots[0].startUtc).getTime();
  const dayLastEndMs = new Date(slots[slots.length - 1].endUtc).getTime();
  const scheduleBufferMs = CONFIG.MAX_MERGED_SLOTS * CONFIG.SLOT_MINUTES * 60_000;
  const windowStartIso = new Date(dayFirstMs - scheduleBufferMs).toISOString();
  const windowEndIso = new Date(dayLastEndMs + scheduleBufferMs).toISOString();

  const { results: bookedSlots } = await env.DB.prepare(
    `SELECT bs.slot_start, bs.booking_id, b.user_id, b.start_utc AS b_start, b.end_utc AS b_end,
            b.revision, u.display_name, u.room, u.username
     FROM booking_slots bs
     JOIN bookings b ON b.id = bs.booking_id
     JOIN users u ON u.telegram_id = b.user_id
     WHERE bs.machine_id = ? AND bs.slot_start >= ? AND bs.slot_start < ?`
  ).bind(machineId, windowStartIso, windowEndIso).all();

  const slotMap = new Map();
  for (const row of bookedSlots) {
    slotMap.set(row.slot_start, row);
  }

  function getContiguousSpan(startUtc, bookingId) {
    let curStartMs = new Date(startUtc).getTime();
    while (true) {
      const prevIso = new Date(curStartMs - 30 * 60 * 1000).toISOString();
      const prev = slotMap.get(prevIso);
      if (prev && prev.booking_id === bookingId) {
        curStartMs -= 30 * 60 * 1000;
      } else {
        break;
      }
    }
    let curEndMs = new Date(startUtc).getTime() + 30 * 60 * 1000;
    while (true) {
      const nextIso = new Date(curEndMs).toISOString();
      const next = slotMap.get(nextIso);
      if (next && next.booking_id === bookingId) {
        curEndMs += 30 * 60 * 1000;
      } else {
        break;
      }
    }
    const count = Math.round((curEndMs - curStartMs) / (30 * 60 * 1000));
    return {
      fullStartUtc: new Date(curStartMs).toISOString(),
      fullEndUtc: new Date(curEndMs).toISOString(),
      fullSlotsCount: count,
    };
  }

  // Build result with grouping info strictly by booking_id
  const result = slots.map((slot, idx) => {
    const booked = slotMap.get(slot.startUtc);
    const bookingId = booked ? booked.booking_id : null;
    const userId = booked ? booked.user_id : null;
    const prevBookingId = idx > 0 ? (slotMap.get(slots[idx - 1].startUtc)?.booking_id || null) : null;
    const nextBookingId = idx < slots.length - 1 ? (slotMap.get(slots[idx + 1].startUtc)?.booking_id || null) : null;

    let span = null;
    if (bookingId) {
      span = getContiguousSpan(slot.startUtc, bookingId);
    }

    return {
      startUtc: slot.startUtc,
      endUtc: slot.endUtc,
      label: slot.label,
      status: booked ? 'booked' : 'free',
      bookingId,
      revision: booked ? booked.revision : null,
      userId,
      userName: booked ? booked.display_name : null,
      userRoom: booked ? booked.room : null,
      userUsername: booked ? booked.username : null,
      isMine: userId === user.id,
      fullStartUtc: span ? span.fullStartUtc : null,
      fullEndUtc: span ? span.fullEndUtc : null,
      fullSlotsCount: span ? span.fullSlotsCount : null,
      isGroupStart: bookingId !== null && bookingId !== prevBookingId,
      isGroupEnd: bookingId !== null && bookingId !== nextBookingId,
    };
  });

  // Occupancy status follows the next free half-hour, covering adjacent bookings and midnight crossings.
  const nowMs = Date.now();
  const currentStartIso = new Date(Math.floor(nowMs / (30 * 60 * 1000)) * (30 * 60 * 1000)).toISOString();
  let currentRow = slotMap.get(currentStartIso);
  let futureLookahead = null;
  if (!currentRow) {
    const horizonIso = new Date(Date.parse(currentStartIso) + 24 * 3600_000).toISOString();
    const { results } = await env.DB.prepare(
      `SELECT bs.slot_start, bs.booking_id, b.user_id
       FROM booking_slots bs JOIN bookings b ON b.id = bs.booking_id
       WHERE bs.machine_id = ? AND bs.slot_start >= ? AND bs.slot_start < ?`
    ).bind(machineId, currentStartIso, horizonIso).all();
    futureLookahead = new Set((results || []).map(r => r.slot_start));
    if (futureLookahead.has(currentStartIso)) currentRow = { slot_start: currentStartIso };
  }
  let currentEndUtc = null;
  if (currentRow) {
    let endMs = Date.parse(currentStartIso) + 30 * 60 * 1000;
    while (true) {
      const nextIso = new Date(endMs).toISOString();
      if (slotMap.has(nextIso) || futureLookahead?.has(nextIso)) {
        endMs += 30 * 60 * 1000;
      } else {
        if (!futureLookahead && endMs >= dayLastEndMs + scheduleBufferMs) {
          const horizonIso = new Date(endMs + 12 * 3600_000).toISOString();
          const { results } = await env.DB.prepare(
            `SELECT slot_start FROM booking_slots WHERE machine_id = ? AND slot_start >= ? AND slot_start < ?`
          ).bind(machineId, nextIso, horizonIso).all();
          futureLookahead = new Set((results || []).map(r => r.slot_start));
          if (futureLookahead.has(nextIso)) {
            endMs += 30 * 60 * 1000;
            continue;
          }
        }
        break;
      }
    }
    currentEndUtc = new Date(endMs).toISOString();
  }
  return json({ ok: true, slots: result, machineId, date, serviceDay: isServiceDate(date), nowStatus: {
    isBooked: !!currentRow, endUtc: currentEndUtc,
  } });
}

async function prepareHotSlotStatements(env, userId, intervals, origin, nowMs = Date.now()) {
  if (!intervals || !intervals.length) return { stmts: [], queued: false, intervals: [] };
  const nowSec = Math.floor(nowMs / 1000);
  const cooldownCutoff = nowSec - CONFIG.HOT_SLOT_COOLDOWN_SECONDS;
  const recentByUser = await env.DB.prepare(
    'SELECT 1 FROM hot_slot_events WHERE created_by = ? AND created_at > ? LIMIT 1'
  ).bind(userId, cooldownCutoff).first();
  if (recentByUser) {
    return { stmts: [], queued: false, reason: 'cooldown', intervals: [] };
  }

  const dedupCutoff = nowSec - CONFIG.HOT_SLOT_DEDUP_SECONDS;
  const stmts = [];
  const queuedIntervals = [];
  const safeOrigin = typeof origin === 'string' && /^https?:\/\/.+/.test(origin) ? origin : '';

  for (const iv of intervals) {
    const dup = await env.DB.prepare(
      'SELECT 1 FROM hot_slot_events WHERE machine_id = ? AND start_utc = ? AND end_utc = ? AND created_at > ? LIMIT 1'
    ).bind(iv.machineId, iv.startUtc, iv.endUtc, dedupCutoff).first();
    if (dup) continue;

    const eventId = crypto.randomUUID();
    stmts.push(
      env.DB.prepare(
        `INSERT INTO hot_slot_events (id, machine_id, start_utc, end_utc, created_by, origin, created_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
      ).bind(eventId, iv.machineId, iv.startUtc, iv.endUtc, userId, safeOrigin, nowSec, iv.endUtc)
    );
    queuedIntervals.push(iv);
  }

  if (stmts.length > 0 && safeOrigin) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO app_meta (key, value) VALUES ('origin', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).bind(safeOrigin)
    );
  }

  return { stmts, queued: queuedIntervals.length > 0, intervals: queuedIntervals };
}

// POST /api/book
function resetOverlappingWatchPendingStmt(env, machineId, rangeStartUtc, rangeEndUtc) {
  return env.DB.prepare(
    `UPDATE availability_watches
     SET pending_start_utc = NULL, pending_end_utc = NULL, pending_since = NULL, pending_machine_id = NULL
     WHERE COALESCE(pending_machine_id, machine_id) = ? AND pending_start_utc IS NOT NULL
       AND pending_start_utc < ? AND pending_end_utc > ?`
  ).bind(machineId, rangeEndUtc, rangeStartUtc);
}

function formatWatchResponse(rawWatch) {
  if (!rawWatch) return null;
  const startDate = localDate(rawWatch.start_utc);
  const endDate = localDate(rawWatch.end_utc);
  const rawEndHour = localHour(rawWatch.end_utc);
  const derivedToHour = endDate !== startDate && rawEndHour === 0 ? 24 : rawEndHour;
  const fromHour = Number(rawWatch.from_hour ?? localHour(rawWatch.start_utc));
  const toHour = Number(rawWatch.to_hour ?? derivedToHour);
  const daysMask = Number(rawWatch.days_mask ?? CONFIG.DEFAULT_WATCH_DAYS_MASK);
  const horizonDays = Number(rawWatch.horizon_days ?? CONFIG.DEFAULT_WATCH_HORIZON_DAYS);
  const isAnyMachine = Boolean(rawWatch.any_machine);
  return {
    ...rawWatch,
    any_machine: isAnyMachine ? 1 : 0,
    anyMachine: isAnyMachine,
    machineId: isAnyMachine ? 'all' : rawWatch.machine_id,
    startUtc: rawWatch.start_utc,
    endUtc: rawWatch.end_utc,
    slotsCount: rawWatch.slots_count,
    date: startDate,
    fromHour,
    toHour,
    daysMask,
    horizonDays,
    pendingStartUtc: rawWatch.pending_start_utc || null,
    pendingEndUtc: rawWatch.pending_end_utc || null,
    pendingSince: rawWatch.pending_since ?? null,
    pendingMachineId: rawWatch.pending_machine_id ?? null,
    lastNotifiedAt: rawWatch.last_notified_at ?? null,
  };
}

async function getNeighborStats(env, neighbor) {
  if (!neighbor) return { total: 0, quota: 0 };
  const { results } = await env.DB.prepare(
    'SELECT slot_start FROM booking_slots WHERE booking_id = ?'
  ).bind(neighbor.id).all();
  const slots = (results || []).map(r => r.slot_start);
  return { total: slots.length, quota: countQuotaSlots(slots) };
}

function canMergeBookingStats(total, quota) {
  return total <= CONFIG.MAX_MERGED_SLOTS && quota <= CONFIG.MAX_SLOTS;
}

async function bookSlotsForUser(env, userId, machineId, slotStarts, options = {}) {
  // Check user exists
  const dbUser = await env.DB.prepare('SELECT * FROM users WHERE telegram_id = ?').bind(userId).first();
  if (!dbUser) return { ok: false, status: 403, error: 'Сначала зарегистрируйтесь.' };

  // Check machine active
  const machine = await env.DB.prepare('SELECT * FROM machines WHERE id = ? AND active = 1').bind(machineId).first();
  if (!machine) return { ok: false, status: 400, error: 'Машина не найдена или неактивна.' };

  // Validate slots
  const validated = validateSlots(slotStarts);
  if (validated.error) return { ok: false, status: 400, error: validated.error };
  const horizonError = validateHorizon(validated.slots);
  if (horizonError) return { ok: false, status: 400, error: horizonError };

  // Pre-check user daily slot limit (friendly error message for the common non-concurrent case).
  // The ACTUAL atomic protection is dailyLimitAssertions() added to the batch below — the
  // booking_checks table with CHECK(within_daily_limit = 1) re-counts after insertion inside
  // the same D1 batch/transaction, so concurrent requests cannot bypass the limit.
  const firstSlotDate = localDate(validated.slots[0]);
  const lastSlotDate = localDate(validated.slots[validated.slots.length - 1]);
  const windowStartIso = new Date(midnightUtc(firstSlotDate)).toISOString();
  const windowEndIso = new Date(midnightUtc(addDays(lastSlotDate, 1))).toISOString();

  const existingUserSlots = await env.DB.prepare(
    `SELECT bs.slot_start
     FROM booking_slots bs
     JOIN bookings b ON b.id = bs.booking_id
     WHERE b.user_id = ? AND bs.slot_start >= ? AND bs.slot_start < ?`
  ).bind(userId, windowStartIso, windowEndIso).all();
  const existingSlotStarts = (existingUserSlots.results || []).map(r => r.slot_start);
  const limitCheck = checkDailySlotLimit(existingSlotStarts, validated.slots);
  if (!limitCheck.ok) return { ok: false, status: 400, error: limitCheck.error };

  let watchVersionToClose = options.closeWatchVersion || null;
  if (!watchVersionToClose) {
    const activeWatch = await env.DB.prepare(
      'SELECT * FROM availability_watches WHERE user_id = ? AND end_utc > ?'
    ).bind(userId, new Date().toISOString()).first();
    if (activeWatch && doesBookingMatchWatch(validated.slots, machineId, activeWatch)) {
      watchVersionToClose = activeWatch.created_at;
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const nowIso = new Date().toISOString();
    const leftNeighbor = await env.DB.prepare(
      `SELECT b.*, (SELECT COUNT(*) FROM booking_slots bs WHERE bs.booking_id = b.id) AS slots_count
       FROM bookings b
       WHERE b.user_id = ? AND b.machine_id = ? AND b.end_utc = ? AND b.end_utc > ?`
    ).bind(userId, machineId, validated.start, nowIso).first();
    const rightNeighbor = await env.DB.prepare(
      `SELECT b.*, (SELECT COUNT(*) FROM booking_slots bs WHERE bs.booking_id = b.id) AS slots_count
       FROM bookings b
       WHERE b.user_id = ? AND b.machine_id = ? AND b.start_utc = ? AND b.end_utc > ?`
    ).bind(userId, machineId, validated.end, nowIso).first();

    const newCount = validated.slots.length;
    const newQuota = countQuotaSlots(validated.slots);
    const leftStats = await getNeighborStats(env, leftNeighbor);
    const rightStats = await getNeighborStats(env, rightNeighbor);
    const leftCount = leftStats.total;
    const rightCount = rightStats.total;
    const canBoth = Boolean(leftNeighbor && rightNeighbor) &&
      canMergeBookingStats(leftCount + newCount + rightCount, leftStats.quota + newQuota + rightStats.quota);
    const canLeft = Boolean(leftNeighbor) &&
      canMergeBookingStats(leftCount + newCount, leftStats.quota + newQuota);
    const canRight = Boolean(rightNeighbor) &&
      canMergeBookingStats(newCount + rightCount, newQuota + rightStats.quota);

    let bookingId;
    let finalStart = validated.start;
    let finalEnd = validated.end;
    let totalCount = newCount;
    let totalQuota = newQuota;
    let merged = false;
    const stmts = [];

    if (canBoth) {
      merged = true;
      bookingId = leftNeighbor.id;
      finalStart = leftNeighbor.start_utc;
      finalEnd = rightNeighbor.end_utc;
      totalCount = leftCount + newCount + rightCount;
      totalQuota = leftStats.quota + newQuota + rightStats.quota;

      stmts.push(
        env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
          .bind(leftNeighbor.id, leftNeighbor.revision + 1),
        env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
          .bind(rightNeighbor.id, rightNeighbor.revision + 1),
      );
      for (const slot of validated.slots) {
        stmts.push(
          env.DB.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
            .bind(machineId, slot, bookingId)
        );
      }
      // Move slots before deleting absorbed booking to prevent ON DELETE CASCADE from removing them.
      stmts.push(
        env.DB.prepare('UPDATE booking_slots SET booking_id = ? WHERE booking_id = ?')
          .bind(bookingId, rightNeighbor.id),
        env.DB.prepare('UPDATE bookings SET end_utc = ?, revision = revision + 1 WHERE id = ?')
          .bind(finalEnd, bookingId),
        env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(rightNeighbor.id),
      );
    } else if (canLeft) {
      merged = true;
      bookingId = leftNeighbor.id;
      finalStart = leftNeighbor.start_utc;
      totalCount = leftCount + newCount;
      totalQuota = leftStats.quota + newQuota;

      stmts.push(
        env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
          .bind(leftNeighbor.id, leftNeighbor.revision + 1),
      );
      for (const slot of validated.slots) {
        stmts.push(
          env.DB.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
            .bind(machineId, slot, bookingId)
        );
      }
      stmts.push(
        env.DB.prepare('UPDATE bookings SET end_utc = ?, revision = revision + 1 WHERE id = ?')
          .bind(finalEnd, bookingId),
      );
    } else if (canRight) {
      merged = true;
      bookingId = rightNeighbor.id;
      finalEnd = rightNeighbor.end_utc;
      totalCount = newCount + rightCount;
      totalQuota = newQuota + rightStats.quota;

      stmts.push(
        env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
          .bind(rightNeighbor.id, rightNeighbor.revision + 1),
      );
      for (const slot of validated.slots) {
        stmts.push(
          env.DB.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
            .bind(machineId, slot, bookingId)
        );
      }
      stmts.push(
        env.DB.prepare('UPDATE bookings SET start_utc = ?, revision = revision + 1 WHERE id = ?')
          .bind(finalStart, bookingId),
      );
    } else {
      bookingId = crypto.randomUUID();
      stmts.push(
        env.DB.prepare(
          'INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
        ).bind(bookingId, userId, machineId, finalStart, finalEnd, nowIso)
      );
      for (const slot of validated.slots) {
        stmts.push(
          env.DB.prepare(
            'INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)'
          ).bind(machineId, slot, bookingId)
        );
      }
      stmts.push(
        env.DB.prepare(
          'INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, 0)'
        ).bind(bookingId)
      );
    }

    stmts.push(...dailyLimitAssertions(env, userId, validated.slots));
    stmts.push(...mergeNeighborAssertions(env, userId, machineId, bookingId, finalStart, finalEnd, totalCount, totalQuota, nowIso));
    stmts.push(resetOverlappingWatchPendingStmt(env, machineId, validated.start, validated.end));
    if (watchVersionToClose) {
      stmts.push(
        env.DB.prepare('DELETE FROM availability_watches WHERE user_id = ? AND created_at = ?')
          .bind(userId, watchVersionToClose)
      );
    }
    if (options.offerToken) {
      stmts.push(
        env.DB.prepare('UPDATE watch_offers SET booking_id = ? WHERE token = ? AND booking_id IS NULL')
          .bind(bookingId, options.offerToken)
      );
    }

    try {
      await env.DB.batch(stmts);
      const booking = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
      return { ok: true, booking, machine, merged, watchClosed: Boolean(watchVersionToClose) };
    } catch (e) {
      const msg = String(e?.message || '');
      const isMergeRace = msg.includes('no_mergeable_neighbor') ||
        msg.includes('booking_revision_claims') ||
        msg.includes('FOREIGN KEY');
      if (attempt === 0 && isMergeRace) continue;
      const failure = mutationError(e);
      if (failure) return { ok: false, status: failure[1] ?? 400, error: failure[0] };
      if (msg.includes('UNIQUE constraint failed')) {
        return { ok: false, status: 409, error: 'Одно или несколько выбранных времён уже заняты.' };
      }
      throw e;
    }
  }
}

async function handleBook(request, env) {
  const { user, body } = await auth(request, env);
  const { machineId, slotStarts } = body;
  const result = await bookSlotsForUser(env, user.id, machineId, slotStarts);
  if (!result.ok) return err(result.error, result.status);
  return json({ ok: true, booking: result.booking, merged: result.merged, watchClosed: result.watchClosed });
}

// GET /api/my-bookings
async function handleMyBookings(request, env) {
  const { user } = await auth(request, env);
  const now = new Date().toISOString();

  const { results } = await env.DB.prepare(
    `SELECT b.*, m.name AS machine_name
     FROM bookings b
     JOIN machines m ON m.id = b.machine_id
     WHERE b.user_id = ?
     ORDER BY b.start_utc DESC`
  ).bind(user.id).all();

  const bookings = results.map(b => {
    const startLocal = localDate(b.start_utc);
    // end_utc is exclusive: 23:30–00:00 is still a same-day booking.
    const endLocal = localDate(new Date(Date.parse(b.end_utc) - 1).toISOString());
    return {
      ...b,
      startLocal,
      endLocal,
      startTimeLocal: localTimeStr(b.start_utc),
      endTimeLocal: localTimeStr(b.end_utc),
      is_past: b.end_utc <= now,
      is_current: b.start_utc <= now && b.end_utc > now,
    };
  });

  return json({ ok: true, bookings });
}

// DELETE /api/bookings/:id
async function handleDeleteBooking(request, env, params) {
  const { user, body } = await auth(request, env);
  const bookingId = params.id;

  const booking = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) return err('Бронирование не найдено.', 404);
  if (booking.user_id !== user.id) return err('Это не ваше бронирование.', 403);
  if (body.revision !== undefined && body.revision !== booking.revision) return err('Запись уже изменена. Обновите расписание.', 409);

  const nowMs = Date.now();
  const nowStr = new Date(nowMs).toISOString();
  if (booking.end_utc <= nowStr) return err('Нельзя отменить прошедшее бронирование.');

  const oldSlotRows = await env.DB.prepare(
    'SELECT slot_start FROM booking_slots WHERE booking_id = ? ORDER BY slot_start ASC'
  ).bind(bookingId).all();
  const oldSlots = (oldSlotRows.results || []).map(r => r.slot_start);
  const hotIntervals = body.notifyHotSlot === true
    ? computeHotSlotIntervals({ oldMachineId: booking.machine_id, oldSlots, nowMs })
    : [];
  const hotPlan = await prepareHotSlotStatements(env, user.id, hotIntervals, new URL(request.url).origin, nowMs);

  // Keep the current slot as history when a running booking is shortened;
  // only slots that have not started yet are removed by cancellation.
  const startedCutoff = nowStr;

  // If already started (in progress): keep started/past slots so daily limit and history are not lost
  if (booking.start_utc <= nowStr) {
    const futureSlotsResult = await env.DB.prepare(
      'SELECT slot_start FROM booking_slots WHERE booking_id = ? AND slot_start > ?'
    ).bind(bookingId, startedCutoff).all();
    const futureSlots = futureSlotsResult.results || [];

    const lastKept = await env.DB.prepare(
      'SELECT MAX(slot_start) AS max_start FROM booking_slots WHERE booking_id = ? AND slot_start <= ?'
    ).bind(bookingId, startedCutoff).first();

    // Only future slots or active slot: cancel or truncate and reset overlapping watch pending timers
    const watchResetStmt = resetOverlappingWatchPendingStmt(env, booking.machine_id, booking.start_utc, booking.end_utc);
    const lastKeptMs = lastKept?.max_start ? Date.parse(lastKept.max_start) : NaN;
    if (!lastKept?.max_start || (futureSlots.length === 0 && lastKeptMs + CONFIG.SLOT_MINUTES * 60_000 > nowMs)) {
      try {
        await env.DB.batch([
          env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)').bind(bookingId, booking.revision + 1),
          env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(bookingId),
          watchResetStmt,
          ...hotPlan.stmts,
        ]);
      } catch (e) { const failure = mutationError(e); if (failure) return err(...failure); throw e; }
      return json({ ok: true, hotSlotQueued: hotPlan.queued });
    }

    const newEndMs = new Date(lastKept.max_start).getTime() + CONFIG.SLOT_MINUTES * 60_000;
    const newEndUtc = new Date(newEndMs).toISOString();

    try {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)').bind(bookingId, booking.revision + 1),
        env.DB.prepare('DELETE FROM booking_slots WHERE booking_id = ? AND slot_start > ?').bind(bookingId, startedCutoff),
        env.DB.prepare('UPDATE bookings SET end_utc = ?, revision = revision + 1 WHERE id = ?').bind(newEndUtc, bookingId),
        watchResetStmt,
        ...hotPlan.stmts,
      ]);
    } catch (e) { const failure = mutationError(e); if (failure) return err(...failure); throw e; }
    return json({ ok: true, truncated: true, endUtc: newEndUtc, hotSlotQueued: hotPlan.queued });
  }

  // Purely future booking: CASCADE will delete booking_slots and revision claims
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)').bind(bookingId, booking.revision + 1),
      env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(bookingId),
      resetOverlappingWatchPendingStmt(env, booking.machine_id, booking.start_utc, booking.end_utc),
      ...hotPlan.stmts,
    ]);
  } catch (e) { const failure = mutationError(e); if (failure) return err(...failure); throw e; }
  return json({ ok: true, hotSlotQueued: hotPlan.queued });
}

// PUT /api/bookings/:id
async function handleEditBooking(request, env, params) {
  const { user, body } = await auth(request, env);
  const bookingId = params.id;
  const { slotStarts, revision, machineId: rawMachineId } = body;
  if (!Array.isArray(slotStarts) || slotStarts.length < 1 || slotStarts.length > CONFIG.MAX_MERGED_SLOTS)
    return err(`Выберите от 1 до ${CONFIG.MAX_MERGED_SLOTS} получасовых слотов.`);

  const booking = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) return err('Бронирование не найдено.', 404);
  if (booking.user_id !== user.id) return err('Это не ваше бронирование.', 403);

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  if (booking.end_utc <= now) return err('Нельзя изменить прошедшее бронирование.');

  if (typeof revision !== 'number' || revision !== booking.revision) {
    return err('Версия бронирования устарела. Обновите страницу.', 409);
  }

  const targetMachineId = rawMachineId ? Number(rawMachineId) : booking.machine_id;
  const machine = await env.DB.prepare('SELECT * FROM machines WHERE id = ? AND active = 1').bind(targetMachineId).first();
  if (!machine) return err('Машина не найдена или неактивна.');

  const isStarted = booking.start_utc <= now;
  if (isStarted && targetMachineId !== booking.machine_id) {
    return err('Нельзя изменить машину для уже начавшейся стирки.');
  }

  const oldSlotRows = await env.DB.prepare(
    'SELECT slot_start FROM booking_slots WHERE booking_id = ? ORDER BY slot_start ASC'
  ).bind(bookingId).all();
  const oldSlots = (oldSlotRows.results || []).map(r => r.slot_start);

  const MS = CONFIG.SLOT_MINUTES * 60_000;
  const newRevision = booking.revision + 1;
  const stmts = [];

  // Claim new revision (PK prevents concurrent edits)
  stmts.push(
    env.DB.prepare(
      'INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)'
    ).bind(bookingId, newRevision)
  );

  let finalStart;
  let finalEnd;
  let allSlotsForLimitCheck = [];

  if (!isStarted) {
    // Purely future booking: validate slots as new future slots
    const validated = validateSlots(slotStarts, Date.parse(now));
    if (validated.error) return err(validated.error);

    allSlotsForLimitCheck = validated.slots;
    finalStart = validated.start;
    finalEnd = validated.end;

    // Delete all old slots
    stmts.push(
      env.DB.prepare('DELETE FROM booking_slots WHERE booking_id = ?').bind(bookingId)
    );

    // Insert new slots on targetMachineId
    for (const slot of validated.slots) {
      stmts.push(
        env.DB.prepare(
          'INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)'
        ).bind(targetMachineId, slot, bookingId)
      );
    }
  } else {
    // In-progress booking: past/started slots MUST be preserved
    const completedCutoff = new Date(Date.parse(now) - MS).toISOString();
    const pastSlotsResult = await env.DB.prepare(
      'SELECT slot_start FROM booking_slots WHERE booking_id = ? AND slot_start <= ? ORDER BY slot_start ASC'
    ).bind(bookingId, completedCutoff).all();
    const pastSlots = (pastSlotsResult.results || []).map(r => r.slot_start);

    // Filter out past slots to get proposed future slots
    const pastSet = new Set(pastSlots);
    const proposedFutureStarts = (Array.isArray(slotStarts) ? slotStarts : []).filter(s => !pastSet.has(s));

    const futureMs = [];
    for (const val of proposedFutureStarts) {
      if (typeof val !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(val)) {
        return err('Неверный формат времени.');
      }
      const vMs = Date.parse(val);
      if (!Number.isFinite(vMs) || new Date(vMs).toISOString() !== val || vMs % MS !== 0) {
        return err('Время должно начинаться на границе получаса.');
      }
      if (vMs + MS <= Date.parse(now)) {
        return err('Прошедшее время забронировать нельзя.');
      }
      futureMs.push(vMs);
    }
    futureMs.sort((a, b) => a - b);
    if (futureMs.some(ms => isServiceSlot(ms))) return err(SERVICE_DAY_ERROR);
    const sortedFutureSlots = futureMs.map(ms => new Date(ms).toISOString());

    // Check contiguity: future slots must immediately follow the last past slot and continue without gap
    if (sortedFutureSlots.length > 0) {
      const anchorMs = pastSlots.length
        ? Date.parse(pastSlots[pastSlots.length - 1]) + MS
        : Date.parse(booking.start_utc);
      if (futureMs[0] !== anchorMs) {
        return err('Новые слоты должны продолжать текущую стирку без разрыва.');
      }
      for (let i = 1; i < futureMs.length; i++) {
        if (futureMs[i] !== futureMs[i - 1] + MS) {
          return err('Новые слоты должны продолжать текущую стирку без разрыва.');
        }
      }
    }

    const totalSlots = [...pastSlots, ...sortedFutureSlots];
    if (totalSlots.length < 1) {
      return err('Стирка должна содержать хотя бы 1 слот.');
    }
    if (totalSlots.length > CONFIG.MAX_MERGED_SLOTS || countQuotaSlots(totalSlots) > CONFIG.MAX_SLOTS) {
      return err('Максимум 4 часа (8 слотов) в одной записи.');
    }

    allSlotsForLimitCheck = totalSlots;
    finalStart = booking.start_utc;
    const lastSlotMs = Date.parse(totalSlots[totalSlots.length - 1]);
    finalEnd = new Date(lastSlotMs + MS).toISOString();

    // Delete ONLY future slots of this booking
    stmts.push(
      env.DB.prepare('DELETE FROM booking_slots WHERE booking_id = ? AND slot_start > ?').bind(bookingId, completedCutoff)
    );

    // Insert new future slots
    for (const slot of sortedFutureSlots) {
      stmts.push(
        env.DB.prepare(
          'INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)'
        ).bind(booking.machine_id, slot, bookingId)
      );
    }
  }

  // Check user daily slot limit (excluding the booking's own slots being replaced)
  const firstDate = localDate(allSlotsForLimitCheck[0]);
  const lastDate = localDate(allSlotsForLimitCheck[allSlotsForLimitCheck.length - 1]);
  const windowStartIso = new Date(midnightUtc(firstDate)).toISOString();
  const windowEndIso = new Date(midnightUtc(addDays(lastDate, 1))).toISOString();

  const existingUserSlots = await env.DB.prepare(
    `SELECT bs.slot_start
     FROM booking_slots bs
     JOIN bookings b ON b.id = bs.booking_id
     WHERE b.user_id = ? AND b.id != ? AND bs.slot_start >= ? AND bs.slot_start < ?`
  ).bind(user.id, bookingId, windowStartIso, windowEndIso).all();
  const existingSlotStarts = (existingUserSlots.results || []).map(r => r.slot_start);

  const limitCheck = checkDailySlotLimit(existingSlotStarts, allSlotsForLimitCheck);
  if (!limitCheck.ok) return err(limitCheck.error);
  const horizonError = validateHorizon(allSlotsForLimitCheck);
  if (horizonError) return err(horizonError);

  // Check adjacent active/future bookings to merge up to MAX_SLOTS (8 slots).
  const leftNeighbor = await env.DB.prepare(
    `SELECT b.*, (SELECT COUNT(*) FROM booking_slots bs WHERE bs.booking_id = b.id) AS slots_count
     FROM bookings b
     WHERE b.user_id = ? AND b.machine_id = ? AND b.id != ? AND b.end_utc = ? AND b.end_utc > ?`
  ).bind(user.id, targetMachineId, bookingId, finalStart, now).first();
  const rightNeighbor = await env.DB.prepare(
    `SELECT b.*, (SELECT COUNT(*) FROM booking_slots bs WHERE bs.booking_id = b.id) AS slots_count
     FROM bookings b
     WHERE b.user_id = ? AND b.machine_id = ? AND b.id != ? AND b.start_utc = ? AND b.end_utc > ?`
  ).bind(user.id, targetMachineId, bookingId, finalEnd, now).first();

  const editedCount = allSlotsForLimitCheck.length;
  const editedQuota = countQuotaSlots(allSlotsForLimitCheck);
  const leftStats = await getNeighborStats(env, leftNeighbor);
  const rightStats = await getNeighborStats(env, rightNeighbor);
  const leftCount = leftStats.total;
  const rightCount = rightStats.total;
  const canBoth = Boolean(leftNeighbor && rightNeighbor) &&
    canMergeBookingStats(leftCount + editedCount + rightCount, leftStats.quota + editedQuota + rightStats.quota);
  const canLeft = Boolean(leftNeighbor) &&
    canMergeBookingStats(leftCount + editedCount, leftStats.quota + editedQuota);
  const canRight = Boolean(rightNeighbor) &&
    canMergeBookingStats(editedCount + rightCount, editedQuota + rightStats.quota);

  let merged = false;
  let totalCount = editedCount;
  let totalQuota = editedQuota;
  const absorbedIds = [];

  if (canBoth) {
    merged = true;
    finalStart = leftNeighbor.start_utc;
    finalEnd = rightNeighbor.end_utc;
    totalCount = leftCount + editedCount + rightCount;
    totalQuota = leftStats.quota + editedQuota + rightStats.quota;
    absorbedIds.push(leftNeighbor.id, rightNeighbor.id);
    stmts.push(
      env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
        .bind(leftNeighbor.id, leftNeighbor.revision + 1),
      env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
        .bind(rightNeighbor.id, rightNeighbor.revision + 1),
      env.DB.prepare('UPDATE booking_slots SET booking_id = ? WHERE booking_id = ?')
        .bind(bookingId, leftNeighbor.id),
      env.DB.prepare('UPDATE booking_slots SET booking_id = ? WHERE booking_id = ?')
        .bind(bookingId, rightNeighbor.id),
    );
  } else if (canLeft) {
    merged = true;
    finalStart = leftNeighbor.start_utc;
    totalCount = leftCount + editedCount;
    totalQuota = leftStats.quota + editedQuota;
    absorbedIds.push(leftNeighbor.id);
    stmts.push(
      env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
        .bind(leftNeighbor.id, leftNeighbor.revision + 1),
      env.DB.prepare('UPDATE booking_slots SET booking_id = ? WHERE booking_id = ?')
        .bind(bookingId, leftNeighbor.id),
    );
  } else if (canRight) {
    merged = true;
    finalEnd = rightNeighbor.end_utc;
    totalCount = editedCount + rightCount;
    totalQuota = editedQuota + rightStats.quota;
    absorbedIds.push(rightNeighbor.id);
    stmts.push(
      env.DB.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, ?)')
        .bind(rightNeighbor.id, rightNeighbor.revision + 1),
      env.DB.prepare('UPDATE booking_slots SET booking_id = ? WHERE booking_id = ?')
        .bind(bookingId, rightNeighbor.id),
    );
  }

  // Update booking record and delete absorbed neighbors after moving their slots.
  stmts.push(
    env.DB.prepare(
      'UPDATE bookings SET machine_id = ?, start_utc = ?, end_utc = ?, revision = ? WHERE id = ?'
    ).bind(targetMachineId, finalStart, finalEnd, newRevision, bookingId)
  );
  for (const absId of absorbedIds) {
    stmts.push(env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(absId));
  }

  const hotIntervals = body.notifyHotSlot === true
    ? computeHotSlotIntervals({
        oldMachineId: booking.machine_id,
        oldSlots,
        newMachineId: targetMachineId,
        newSlots: allSlotsForLimitCheck,
        nowMs,
      })
    : [];
  const hotPlan = await prepareHotSlotStatements(env, user.id, hotIntervals, new URL(request.url).origin, nowMs);

  stmts.push(...dailyLimitAssertions(env, user.id, allSlotsForLimitCheck));
  stmts.push(...mergeNeighborAssertions(env, user.id, targetMachineId, bookingId, finalStart, finalEnd, totalCount, totalQuota, now));
  stmts.push(
    resetOverlappingWatchPendingStmt(env, booking.machine_id, booking.start_utc, booking.end_utc),
    resetOverlappingWatchPendingStmt(env, targetMachineId, finalStart, finalEnd),
  );
  stmts.push(...hotPlan.stmts);

  try {
    await env.DB.batch(stmts);
  } catch (e) {
    const failure = mutationError(e);
    if (failure) return err(...failure);
    if (e.message && e.message.includes('UNIQUE constraint failed')) {
      if (e.message.includes('booking_revision_claims')) {
        return err('Кто-то уже редактирует это бронирование. Попробуйте снова.', 409);
      }
      return err('Одно или несколько выбранных времён уже заняты.', 409);
    }
    throw e;
  }

  const updated = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  return json({ ok: true, booking: updated, merged, hotSlotQueued: hotPlan.queued });
}

// Contacts are available only from one's own booking to its immediate neighbors.
async function neighbors(env, booking) {
  const previous = await env.DB.prepare(`SELECT b.id, b.user_id, b.start_utc, b.end_utc, u.display_name, u.room, u.username
    FROM bookings b JOIN users u ON u.telegram_id = b.user_id
    WHERE b.machine_id = ? AND b.end_utc <= ? AND b.id != ? AND b.user_id != ?
    ORDER BY b.end_utc DESC LIMIT 1`)
    .bind(booking.machine_id, booking.start_utc, booking.id, booking.user_id).first();
  const next = await env.DB.prepare(`SELECT b.id, b.user_id, b.start_utc, b.end_utc, u.display_name, u.room, u.username
    FROM bookings b JOIN users u ON u.telegram_id = b.user_id
    WHERE b.machine_id = ? AND b.start_utc >= ? AND b.id != ? AND b.user_id != ?
    ORDER BY b.start_utc ASC LIMIT 1`)
    .bind(booking.machine_id, booking.end_utc, booking.id, booking.user_id).first();
  return [previous, next].map((b, i) => b ? { ...b, direction: i ? 'После вас' : 'Перед вами' } : null).filter(Boolean);
}

async function handleNeighbors(request, env, params) {
  const { user } = await auth(request, env);
  const booking = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(params.id).first();
  if (!booking || booking.user_id !== user.id) return err('Запись не найдена.', 404);
  if (booking.end_utc <= new Date().toISOString()) return json({ ok: true, neighbors: [] });
  const list = await neighbors(env, booking);
  return json({ ok: true, neighbors: list.map(({ user_id, ...b }) => b) });
}

async function handleContact(request, env, params) {
  const { user, body } = await auth(request, env);
  const now = new Date().toISOString();

  // Find the requester's own booking that is a neighbor to the target
  let own;
  if (body.ownBookingId) {
    own = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(body.ownBookingId).first();
  } else {
    // Auto-detect: find the user's active/future booking on the same machine nearest to the target
    const target = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(params.bookingId).first();
    if (!target) return err('Бронирование не найдено.', 404);
    own = await env.DB.prepare(
      `SELECT * FROM bookings WHERE user_id = ? AND machine_id = ? AND end_utc > ?
       ORDER BY ABS(julianday(start_utc) - julianday(?)) LIMIT 1`
    ).bind(user.id, target.machine_id, now, target.start_utc).first();
  }

  if (!own || own.user_id !== user.id || own.end_utc <= now) return err('Выберите свою текущую или будущую запись.', 403);
  const owner = (await neighbors(env, own)).find(b => b.id === params.bookingId);
  if (!owner) return err('Связь доступна только с ближайшим соседом по вашей записи.', 403);
  const requester = await env.DB.prepare('SELECT * FROM users WHERE telegram_id = ?').bind(user.id).first();
  const nowSec = Math.floor(Date.now() / 1000);
  const claim = await env.DB.prepare(`INSERT INTO contact_cooldowns (user_id, last_at) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET last_at = excluded.last_at WHERE last_at <= ?`)
    .bind(user.id, nowSec, nowSec - CONFIG.CONTACT_COOLDOWN_SECONDS).run();
  if (!claim.meta.changes) return err('Подождите 5 минут перед следующим запросом.', 429);
  try {
    const sent = await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: owner.user_id,
      text: '🧺 ' + requester.display_name + ' (комн. ' + requester.room + ') хочет связаться по поводу стирки ' + localDate(owner.start_utc) + ' ' + localTimeStr(owner.start_utc) + '. Ответьте текстом на это сообщение — бот передаст ответ соседу.',
      reply_markup: { force_reply: true },
    });
    await env.DB.prepare('INSERT INTO contact_replies (chat_id, message_id, target_id, expires_at) VALUES (?, ?, ?, ?)')
      .bind(owner.user_id, sent.result.message_id, user.id, nowSec + 86400).run();
  } catch (e) {
    try {
      await env.DB.prepare('DELETE FROM contact_cooldowns WHERE user_id = ? AND last_at = ?').bind(user.id, nowSec).run();
    } catch { /* ignore cleanup failure to preserve original error */ }
    throw e;
  }
  return json({ ok: true, message: 'Запрос доставлен. Ответ придёт через бота.' });
}

// POST /webhook
async function handleWebhook(request, env) {
  const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
  if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response('Unauthorized', { status: 401 });
  }

  const update = await request.json();

  if (update.callback_query) {
    const cq = update.callback_query;
    const cqId = cq.id;
    const data = typeof cq.data === 'string' ? cq.data : '';
    const fromId = cq.from?.id;
    const msg = cq.message;
    const chatId = msg?.chat?.id;
    const msgId = msg?.message_id;

    if (msg?.chat?.type !== 'private' || !fromId || fromId !== chatId) {
      await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
        callback_query_id: cqId,
        text: 'Кнопка доступна только в личном чате с ботом.',
        show_alert: true,
      }).catch(() => {});
      return new Response('OK', { status: 200 });
    }

    if (data.startsWith('wb:')) {
      const token = data.slice(3);
      const offer = await env.DB.prepare(
        `SELECT o.*, m.name AS machine_name
         FROM watch_offers o
         LEFT JOIN machines m ON m.id = o.machine_id
         WHERE o.token = ?`
      ).bind(token).first();

      if (!offer || offer.user_id !== fromId) {
        await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
          callback_query_id: cqId,
          text: 'Предложение устарело или недоступно.',
          show_alert: true,
        }).catch(() => {});
        return new Response('OK', { status: 200 });
      }

      const originRow = await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'origin'").first();
      const origin = originRow?.value || new URL(request.url).origin;
      const dateStr = localDate(offer.start_utc);
      const slotUrl = webAppSlotUrl(origin, offer.start_utc, offer.machine_id);
      const webAppOnlyMarkup = slotUrl
        ? { inline_keyboard: [[{ text: '📱 В расписание', web_app: { url: slotUrl } }]] }
        : { inline_keyboard: [] };

      if (offer.booking_id) {
        await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
          callback_query_id: cqId,
          text: 'Эта запись уже оформлена вами.',
        }).catch(() => {});
        if (chatId && msgId) {
          await tgApi(env.TELEGRAM_BOT_TOKEN, 'editMessageReplyMarkup', {
            chat_id: chatId,
            message_id: msgId,
            reply_markup: webAppOnlyMarkup,
          }).catch(() => {});
        }
        return new Response('OK', { status: 200 });
      }

      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      if (offer.expires_at <= nowSec || Date.parse(offer.start_utc) <= nowMs) {
        await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
          callback_query_id: cqId,
          text: 'Время этого окна уже прошло. Поиск продолжается.',
          show_alert: true,
        }).catch(() => {});
        if (chatId && msgId) {
          await tgApi(env.TELEGRAM_BOT_TOKEN, 'editMessageReplyMarkup', {
            chat_id: chatId,
            message_id: msgId,
            reply_markup: webAppOnlyMarkup,
          }).catch(() => {});
        }
        return new Response('OK', { status: 200 });
      }

      const slotMs = CONFIG.SLOT_MINUTES * 60_000;
      const slotStarts = [];
      for (let t = Date.parse(offer.start_utc); t < Date.parse(offer.end_utc); t += slotMs) {
        slotStarts.push(new Date(t).toISOString());
      }

      const result = await bookSlotsForUser(env, fromId, offer.machine_id, slotStarts, {
        closeWatchVersion: offer.watch_version,
        offerToken: offer.token,
      });

      if (result.ok) {
        const rangeLabel = localTimeRangeLabel(offer.start_utc, offer.end_utc);
        await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
          callback_query_id: cqId,
          text: '✅ Время забронировано!',
        }).catch(() => {});
        if (chatId && msgId) {
          await tgApi(env.TELEGRAM_BOT_TOKEN, 'editMessageText', {
            chat_id: chatId,
            message_id: msgId,
            text: `✅ Запись оформлена!\n\n🫧 ${offer.machine_name || 'Стиральная машина'}\n📅 ${dateStr} • ${rangeLabel}`,
            reply_markup: webAppOnlyMarkup,
          }).catch(() => {});
        }
        return new Response('OK', { status: 200 });
      }

      // Guard against rapid parallel double-clicks on the same offer
      const refreshedOffer = await env.DB.prepare('SELECT booking_id FROM watch_offers WHERE token = ?')
        .bind(token).first();
      if (refreshedOffer?.booking_id) {
        await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
          callback_query_id: cqId,
          text: 'Эта запись уже оформлена вами.',
        }).catch(() => {});
        if (chatId && msgId) {
          await tgApi(env.TELEGRAM_BOT_TOKEN, 'editMessageReplyMarkup', {
            chat_id: chatId,
            message_id: msgId,
            reply_markup: webAppOnlyMarkup,
          }).catch(() => {});
        }
        return new Response('OK', { status: 200 });
      }

      const alertText = result.status === 409
        ? 'Увы, это время только что заняли. Поиск продолжается — напишу, когда появится другое окно.'
        : `${result.error} Поиск остаётся активным.`;
      await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', {
        callback_query_id: cqId,
        text: alertText,
        show_alert: true,
      }).catch(() => {});
      if (chatId && msgId) {
        await tgApi(env.TELEGRAM_BOT_TOKEN, 'editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: msgId,
          reply_markup: webAppOnlyMarkup,
        }).catch(() => {});
      }
      return new Response('OK', { status: 200 });
    }

    await tgApi(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', { callback_query_id: cqId }).catch(() => {});
    return new Response('OK', { status: 200 });
  }

  if (update.message && update.message.text) {
    const text = update.message.text.trim();
    const chatId = update.message.chat.id;
    if (update.message.chat.type !== 'private' || update.message.from?.id !== chatId) return new Response('OK');

    const replyId = update.message.reply_to_message?.message_id;
    if (replyId && text && !text.startsWith('/')) {
      const route = await env.DB.prepare('SELECT * FROM contact_replies WHERE chat_id = ? AND message_id = ? AND expires_at > ?')
        .bind(chatId, replyId, Math.floor(Date.now() / 1000)).first();
      if (route) {
        const sender = await env.DB.prepare('SELECT display_name, room FROM users WHERE telegram_id = ?').bind(chatId).first();
        const sent = await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
          chat_id: route.target_id,
          text: `🧺 ${sender?.display_name || 'Сосед'} (комн. ${sender?.room || '—'}):\n${text.slice(0, 3500)}\n\nОтветьте на это сообщение, чтобы продолжить разговор.`,
          reply_markup: { force_reply: true },
        });
        await env.DB.prepare('INSERT OR IGNORE INTO contact_replies (chat_id, message_id, target_id, expires_at) VALUES (?, ?, ?, ?)')
          .bind(route.target_id, sent.result.message_id, chatId, route.expires_at).run();
      }
      return new Response('OK');
    }

    if (text === '/start' || text.startsWith('/start ')) {
      // Determine the worker origin from the request URL
      const origin = new URL(request.url).origin;
      await saveOrigin(env, origin).catch(() => {});
      await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
        chat_id: chatId,
        text: '🧺 Добро пожаловать! Нажмите кнопку ниже, чтобы открыть приложение для записи на стирку.',
        reply_markup: {
          inline_keyboard: [[
            {
              text: '📱 Открыть приложение',
              web_app: { url: origin },
            },
          ]],
        },
      });
    }
  }

  return new Response('OK', { status: 200 });
}

async function handlePreferences(request, env) {
  const { user, body } = await auth(request, env);
  if (user.id !== 123456789 && !await env.DB.prepare('SELECT telegram_id FROM users WHERE telegram_id = ?').bind(user.id).first()) {
    return err('Сначала зарегистрируйтесь.', 403);
  }
  await saveOrigin(env, new URL(request.url).origin).catch(() => {});

  let demoDefaultMachineId = null;
  if (request.method === 'PATCH') {
    const hasReminders = typeof body.reminders === 'boolean';
    const hasHotSlots = typeof body.hotSlots === 'boolean';
    const hasHotSlotMachine = body.hotSlotMachineId !== undefined;
    const hasDefaultMachine = body.defaultMachineId !== undefined;
    if (!hasReminders && !hasHotSlots && !hasHotSlotMachine && !hasDefaultMachine) {
      return err('Укажите настройку уведомлений.');
    }

    if (hasDefaultMachine) {
      const machineId = Number(body.defaultMachineId);
      if (!Number.isInteger(machineId) || machineId <= 0) {
        return err('Выберите доступную машину.');
      }
      const activeMachine = await env.DB.prepare(
        'SELECT id FROM machines WHERE id = ? AND active = 1'
      ).bind(machineId).first();
      if (!activeMachine) {
        return err('Выберите доступную машину.');
      }
      if (user.id === 123456789) {
        demoDefaultMachineId = machineId;
      } else {
        await env.DB.prepare(
          'UPDATE users SET default_machine_id = ?, updated_at = ? WHERE telegram_id = ?'
        ).bind(machineId, new Date().toISOString(), user.id).run();
      }
    }

    let nextHotSlotMachineId = null;
    if (hasHotSlotMachine) {
      if (body.hotSlotMachineId === null || body.hotSlotMachineId === 'all') {
        nextHotSlotMachineId = null;
      } else {
        const parsedId = Number(body.hotSlotMachineId);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
          return err('Выберите доступную машину.');
        }
        const activeMachine = await env.DB.prepare(
          'SELECT id FROM machines WHERE id = ? AND active = 1'
        ).bind(parsedId).first();
        if (!activeMachine) {
          return err('Выберите доступную машину.');
        }
        nextHotSlotMachineId = parsedId;
      }
    }

    if (hasReminders || hasHotSlots || hasHotSlotMachine) {
      const updateClauses = [];
      if (hasReminders) updateClauses.push('reminders = excluded.reminders');
      if (hasHotSlots) updateClauses.push('hot_slots = excluded.hot_slots');
      if (hasHotSlotMachine) updateClauses.push('hot_slot_machine_id = excluded.hot_slot_machine_id');
      await env.DB.prepare(`
        INSERT INTO notification_settings (user_id, reminders, hot_slots, hot_slot_machine_id) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET ${updateClauses.join(', ')}
      `).bind(
        user.id,
        hasReminders ? (body.reminders ? 1 : 0) : 0,
        hasHotSlots ? (body.hotSlots ? 1 : 0) : 0,
        hasHotSlotMachine ? nextHotSlotMachineId : null,
      ).run();
    }
  }

  const setting = await env.DB.prepare(
    'SELECT reminders, hot_slots, hot_slot_machine_id FROM notification_settings WHERE user_id = ?'
  ).bind(user.id).first();
  const rawWatch = await env.DB.prepare(
    'SELECT * FROM availability_watches WHERE user_id = ? AND end_utc > ?'
  ).bind(user.id, new Date().toISOString()).first();
  const userRow = user.id === 123456789
    ? { default_machine_id: demoDefaultMachineId }
    : await env.DB.prepare('SELECT default_machine_id FROM users WHERE telegram_id = ?').bind(user.id).first();

  const watch = formatWatchResponse(rawWatch);

  return json({
    ok: true,
    reminders: !!setting?.reminders,
    hotSlots: !!setting?.hot_slots,
    hotSlotMachineId: setting?.hot_slot_machine_id ?? null,
    defaultMachineId: userRow?.default_machine_id ?? null,
    watch,
  });
}

async function handleAvailability(request, env) {
  const { user, body } = await auth(request, env);
  if (user.id !== 123456789 && !await env.DB.prepare('SELECT telegram_id FROM users WHERE telegram_id = ?').bind(user.id).first()) {
    return err('Сначала зарегистрируйтесь.', 403);
  }
  await saveOrigin(env, new URL(request.url).origin).catch(() => {});

  const query = new URL(request.url).searchParams;
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM availability_watches WHERE user_id = ?').bind(user.id).run();
    return json({ ok: true });
  }

  const count = Number(body.slotsCount ?? query.get('slots'));
  if (!Number.isInteger(count) || count < 1 || count > CONFIG.MAX_SLOTS) {
    return err('Выберите длительность стирки от 30 минут до 4 часов.');
  }

  const rawFrom = body.fromHour ?? query.get('fromHour');
  const rawTo = body.toHour ?? query.get('toHour');
  const fromHour = rawFrom === null || rawFrom === undefined || rawFrom === ''
    ? CONFIG.DEFAULT_WATCH_FROM_HOUR
    : Number(rawFrom);
  const toHour = rawTo === null || rawTo === undefined || rawTo === ''
    ? CONFIG.DEFAULT_WATCH_TO_HOUR
    : Number(rawTo);

  if (!Number.isInteger(fromHour) || !Number.isInteger(toHour) || fromHour < 0 || fromHour > 23 || toHour < 1 || toHour > 24 || fromHour >= toHour) {
    return err('Укажите корректный интервал часов (например, с 08:00 до 23:00).');
  }
  if ((toHour - fromHour) * 2 < count) {
    return err('Выбранный интервал короче нужной длительности стирки.');
  }

  const rawDaysMask = body.daysMask ?? query.get('daysMask');
  const daysMask = rawDaysMask === null || rawDaysMask === undefined || rawDaysMask === ''
    ? CONFIG.DEFAULT_WATCH_DAYS_MASK
    : Number(rawDaysMask);
  if (!Number.isInteger(daysMask) || daysMask < 1 || daysMask > 127) {
    return err('Выберите хотя бы один день недели.');
  }

  const explicitDate = body.date || query.get('date') || null;
  const nowMs = Date.now();
  const today = localDate(nowMs);

  let from;
  let to;
  let horizonDays;

  if (explicitDate) {
    if (!validDate(explicitDate) || explicitDate < today || explicitDate > addDays(today, CONFIG.DAYS_AHEAD)) {
      return err('Выберите будущую дату и длительность от 30 минут до 4 часов.');
    }
    if (isServiceDate(explicitDate)) return err(SERVICE_DAY_ERROR);
    const bounds = searchBounds(explicitDate, fromHour, toHour);
    from = bounds.from;
    to = bounds.to;
    horizonDays = 1;
  } else {
    const rawHorizon = body.horizonDays ?? query.get('horizonDays');
    horizonDays = rawHorizon === null || rawHorizon === undefined || rawHorizon === ''
      ? CONFIG.DEFAULT_WATCH_HORIZON_DAYS
      : Number(rawHorizon);
    if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > CONFIG.DAYS_AHEAD) {
      return err(`Укажите горизонт поиска от 1 до ${CONFIG.DAYS_AHEAD} дней.`);
    }
    const bounds = multiDaySearchBounds(horizonDays, nowMs);
    from = bounds.fromUtc;
    to = bounds.toUtc;

    // Verify at least one day in the selected horizon matches daysMask and isn't a service day
    let hasMatchingNonServiceDay = false;
    for (let offset = 0; offset < horizonDays; offset++) {
      const d = addDays(today, offset);
      if (isServiceDate(d)) continue;
      const [y, m, day] = d.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, day)).getUTCDay();
      const bit = 1 << ((dow + 6) % 7);
      if ((bit & daysMask) !== 0) {
        hasMatchingNonServiceDay = true;
        break;
      }
    }
    if (!hasMatchingNonServiceDay) {
      return err('На выбранном горизонте нет подходящих дней для выбранных дней недели.');
    }
  }

  const activeMachines = (await env.DB.prepare('SELECT * FROM machines WHERE active = 1 ORDER BY id ASC').all()).results || [];
  if (!activeMachines.length) return err('Нет доступных стиральных машин.');

  if (request.method === 'POST') {
    const anyMachine = body.anyMachine === true || body.machineId === 'all' || body.machineId === null;
    let targetMachines;
    let storedMachineId;
    if (anyMachine) {
      targetMachines = activeMachines;
      storedMachineId = activeMachines[0].id;
    } else {
      const requestedMachineId = body.machineId !== undefined && body.machineId !== '' ? Number(body.machineId) : activeMachines[0].id;
      const machine = activeMachines.find(m => m.id === requestedMachineId);
      if (!machine) return err('Машина недоступна.');
      targetMachines = [machine];
      storedMachineId = machine.id;
    }
    if (Date.parse(to) <= nowMs) return err('Выбранное время уже прошло.');

    const existingWindows = explicitDate
      ? (await Promise.all(
          targetMachines.map(async m => {
            const wins = await findWindows(env, user.id, m.id, from, to, count, nowMs, 5, { daysMask, fromHour, toHour });
            return wins.map(w => ({ ...w, machineName: m.name }));
          })
        ))
          .flat()
          .sort((a, b) => a.pickStartUtc.localeCompare(b.pickStartUtc) || a.machineId - b.machineId)
          .slice(0, 5)
      : await findMultiDayWindows(
          env,
          user.id,
          targetMachines,
          { fromUtc: from, toUtc: to, slotsCount: count, daysMask, fromHour, toHour, maxResults: 5 },
          nowMs
        );

    if (existingWindows.length > 0 && body.forceWatch !== true) {
      return json({
        ok: true,
        alreadyAvailable: true,
        windows: existingWindows,
      });
    }

    const prevWatch = await env.DB.prepare('SELECT created_at FROM availability_watches WHERE user_id = ?').bind(user.id).first();
    const nowIso = new Date(nowMs).toISOString();
    const watchVersion = prevWatch?.created_at && prevWatch.created_at >= nowIso
      ? new Date(Date.parse(prevWatch.created_at) + 1).toISOString()
      : nowIso;

    await env.DB.prepare(
      `INSERT INTO availability_watches (
         user_id, machine_id, any_machine, start_utc, end_utc, slots_count, created_at,
         days_mask, from_hour, to_hour, horizon_days,
         pending_start_utc, pending_end_utc, pending_since, pending_machine_id, last_notified_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)
       ON CONFLICT(user_id) DO UPDATE SET
         machine_id = excluded.machine_id,
         any_machine = excluded.any_machine,
         start_utc = excluded.start_utc,
         end_utc = excluded.end_utc,
         slots_count = excluded.slots_count,
         created_at = excluded.created_at,
         days_mask = excluded.days_mask,
         from_hour = excluded.from_hour,
         to_hour = excluded.to_hour,
         horizon_days = excluded.horizon_days,
         pending_start_utc = NULL,
         pending_end_utc = NULL,
         pending_since = NULL,
         pending_machine_id = NULL,
         last_notified_at = NULL`
    ).bind(
      user.id,
      storedMachineId,
      anyMachine ? 1 : 0,
      from,
      to,
      count,
      watchVersion,
      daysMask,
      fromHour,
      toHour,
      horizonDays
    ).run();

    const saved = await env.DB.prepare('SELECT * FROM availability_watches WHERE user_id = ?').bind(user.id).first();
    return json({
      ok: true,
      alreadyAvailable: existingWindows.length > 0,
      windows: existingWindows,
      watch: formatWatchResponse(saved),
    });
  }

  const rawMachineId = query.get('machineId');
  const isAllMachines = !rawMachineId || rawMachineId === 'all';
  const targetMachines = isAllMachines
    ? activeMachines
    : activeMachines.filter(m => m.id === Number(rawMachineId));
  if (!isAllMachines && !targetMachines.length) return err('Машина недоступна.');

  const allWindows = explicitDate
    ? (await Promise.all(
        targetMachines.map(async m => {
          const wins = await findWindows(env, user.id, m.id, from, to, count, nowMs, 5, { daysMask, fromHour, toHour });
          return wins.map(w => ({ ...w, machineName: m.name }));
        })
      ))
        .flat()
        .sort((a, b) => a.pickStartUtc.localeCompare(b.pickStartUtc) || a.machineId - b.machineId)
        .slice(0, 5)
    : await findMultiDayWindows(
        env,
        user.id,
        targetMachines,
        { fromUtc: from, toUtc: to, slotsCount: count, daysMask, fromHour, toHour, maxResults: 5 },
        nowMs
      );

  const first = allWindows[0] || null;
  const compatWindow = first
    ? {
        machineId: first.machineId,
        machineName: first.machineName,
        slotStarts: first.slotStarts,
        startUtc: first.pickStartUtc,
        endUtc: first.pickEndUtc,
      }
    : null;

  return json({ ok: true, window: compatWindow, windows: allWindows });
}

// POST /api/patch-note-seen
async function handlePatchNoteSeen(request, env) {
  const { user, body } = await auth(request, env);
  const version = typeof body.version === 'string' ? body.version.trim() : '';
  if (!version || version.length > 64) {
    return err('Укажите корректную версию обновления.');
  }
  await env.DB.prepare('UPDATE users SET seen_patch_version = ? WHERE telegram_id = ?')
    .bind(version, user.id).run();
  return json({ ok: true, seenPatchVersion: version });
}

function clipText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function sanitizeBugContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const safeErrors = Array.isArray(raw.recentErrors)
    ? raw.recentErrors
        .slice(-10)
        .filter(item => item && typeof item === 'object')
        .map(item => ({
          t: clipText(String(item.t || ''), 32) || '',
          type: clipText(String(item.type || 'err'), 24) || 'err',
          msg: clipText(String(item.msg || ''), 200) || '',
        }))
        .filter(item => item.msg)
    : [];

  const clean = {
    appVersion: clipText(raw.appVersion, 48),
    screen: clipText(raw.screen, 32),
    selectedDate: clipText(raw.selectedDate, 16),
    selectedMachine: raw.selectedMachine != null && Number.isFinite(Number(raw.selectedMachine))
      ? Number(raw.selectedMachine)
      : null,
    platform: clipText(raw.platform, 32),
    tgVersion: clipText(raw.tgVersion, 24),
    viewport: clipText(raw.viewport, 24),
    userAgent: clipText(raw.userAgent, 180),
    recentErrors: safeErrors,
  };

  let serialized = JSON.stringify(clean);
  while (serialized.length > CONFIG.BUG_REPORT_MAX_CONTEXT_BYTES && clean.recentErrors.length > 0) {
    clean.recentErrors.shift();
    serialized = JSON.stringify(clean);
  }
  if (serialized.length > CONFIG.BUG_REPORT_MAX_CONTEXT_BYTES) {
    clean.userAgent = null;
    serialized = JSON.stringify(clean);
  }
  return serialized.length <= CONFIG.BUG_REPORT_MAX_CONTEXT_BYTES ? serialized : null;
}

// POST /api/bug-report
async function handleBugReport(request, env) {
  const { user, body } = await auth(request, env);
  const dbUser = await env.DB.prepare(
    'SELECT display_name, room, username FROM users WHERE telegram_id = ?'
  ).bind(user.id).first();
  if (!dbUser) return err('Сначала зарегистрируйтесь.', 403);

  const rawCategory = body.category == null || body.category === '' ? 'bug' : body.category;
  if (!['bug', 'idea', 'other'].includes(rawCategory)) {
    return err('Выберите категорию: баг, идея или другое.');
  }

  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (message.length < CONFIG.BUG_REPORT_MIN_LEN || message.length > CONFIG.BUG_REPORT_MAX_LEN) {
    return err(`Опишите проблему подробнее (от ${CONFIG.BUG_REPORT_MIN_LEN} до ${CONFIG.BUG_REPORT_MAX_LEN} символов).`);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const lastReport = await env.DB.prepare(
    'SELECT created_at FROM bug_reports WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
  ).bind(user.id).first();
  if (lastReport && nowSec - Number(lastReport.created_at) < CONFIG.BUG_REPORT_COOLDOWN_SECONDS) {
    return err('Вы недавно уже отправляли сообщение. Подождите пару минут.', 429);
  }

  const id = crypto.randomUUID();
  const contextJson = sanitizeBugContext(body.context);
  await env.DB.prepare(
    `INSERT INTO bug_reports (id, user_id, category, message, context_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?)`
  ).bind(id, user.id, rawCategory, message, contextJson, nowSec).run();

  const adminId = typeof env.ADMIN_TELEGRAM_ID === 'string' ? env.ADMIN_TELEGRAM_ID.trim() : '';
  if (/^\d+$/.test(adminId) && env.TELEGRAM_BOT_TOKEN) {
    const catLabels = { bug: '🐞 Баг', idea: '💡 Идея', other: '💬 Другое' };
    const senderLabel = `${dbUser.display_name} (комн. ${dbUser.room}${dbUser.username ? `, @${dbUser.username}` : ''})`;
    await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: Number(adminId),
      text: `${catLabels[rawCategory]}\nОт: ${senderLabel}\n\n${message}`,
    }).catch(() => {});
  }

  return json({ ok: true, id });
}

// POST /api/calculator-report
async function handleCalculatorReport(request, env) {
  const { user, body } = await auth(request, env);
  const dbUser = await env.DB.prepare(
    'SELECT display_name, room, username FROM users WHERE telegram_id = ?'
  ).bind(user.id).first();
  if (!dbUser) return err('Сначала зарегистрируйтесь.', 403);

  const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
  if (kind !== 'mismatch' && kind !== 'confirm') {
    return err('Неверный тип отчёта.');
  }

  const calc = normalizeAndCalculate(body.config);
  if (calc.error) {
    return err(calc.error, 400);
  }

  const shownMinutes = calc.minutes;
  const isExactShown = calc.isExact ? 1 : 0;
  if (body.shownMinutes == null || !Number.isInteger(Number(body.shownMinutes))) {
    return err('Укажите расчётное время из калькулятора.', 400);
  }
  if (
    Number(body.shownMinutes) !== shownMinutes ||
    (body.isExactShown !== undefined && Boolean(body.isExactShown) !== calc.isExact)
  ) {
    return err('Данные калькулятора обновились — перезагрузите приложение и попробуйте снова.', 409);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  let reportedMinutes = shownMinutes;
  let comment = null;

  if (kind === 'confirm') {
    if (calc.isExact) {
      return err('Для этого набора параметров время уже отмечено как точное.', 400);
    }
    const existingConfirm = await env.DB.prepare(
      `SELECT id FROM calculator_time_reports
       WHERE user_id = ? AND config_key = ? AND shown_minutes = ? AND kind = 'confirm' AND status = 'open'
       LIMIT 1`
    ).bind(user.id, calc.configKey, shownMinutes).first();
    if (existingConfirm) {
      return json({ ok: true, alreadyConfirmed: true });
    }
  } else {
    const parsedReported = Number(body.reportedMinutes);
    if (
      !Number.isInteger(parsedReported) ||
      parsedReported < CONFIG.CALC_REPORT_MIN_MINUTES ||
      parsedReported > CONFIG.CALC_REPORT_MAX_MINUTES
    ) {
      return err(`Укажите реальное время стирки от ${CONFIG.CALC_REPORT_MIN_MINUTES} мин до ${Math.floor(CONFIG.CALC_REPORT_MAX_MINUTES / 60)} ч.`);
    }
    if (parsedReported === shownMinutes) {
      return err('Указанное время совпадает с расчётным в калькуляторе.');
    }
    reportedMinutes = parsedReported;

    if (body.comment != null && body.comment !== '') {
      if (typeof body.comment !== 'string') {
        return err('Неверный формат комментария.');
      }
      const trimmed = body.comment.trim();
      if (trimmed.length > CONFIG.CALC_REPORT_COMMENT_MAX_LEN) {
        return err(`Комментарий не длиннее ${CONFIG.CALC_REPORT_COMMENT_MAX_LEN} символов.`);
      }
      comment = trimmed || null;
    }
  }

  const recentCount = await env.DB.prepare(
    'SELECT COUNT(*) AS cnt FROM calculator_time_reports WHERE user_id = ? AND created_at > ?'
  ).bind(user.id, nowSec - 3600).first();
  if (Number(recentCount?.cnt || 0) >= CONFIG.CALC_REPORT_HOURLY_LIMIT) {
    if (kind === 'confirm') {
      const retryConfirm = await env.DB.prepare(
        `SELECT id FROM calculator_time_reports
         WHERE user_id = ? AND config_key = ? AND shown_minutes = ? AND kind = 'confirm' AND status = 'open'
         LIMIT 1`
      ).bind(user.id, calc.configKey, shownMinutes).first();
      if (retryConfirm) {
        return json({ ok: true, alreadyConfirmed: true });
      }
    }
    return err('Слишком много отправок за последний час. Попробуйте позже.', 429);
  }

  const id = crypto.randomUUID();
  const configJson = JSON.stringify(calc.normalizedConfig);

  if (kind === 'confirm') {
    const insertRes = await env.DB.prepare(
      `INSERT OR IGNORE INTO calculator_time_reports
       (id, user_id, kind, program_id, config_key, config_json, shown_minutes, reported_minutes, is_exact_shown, comment, status, created_at)
       VALUES (?, ?, 'confirm', ?, ?, ?, ?, ?, ?, NULL, 'open', ?)`
    ).bind(id, user.id, calc.program.id, calc.configKey, configJson, shownMinutes, shownMinutes, isExactShown, nowSec).run();
    if ((insertRes?.meta?.changes || 0) === 0) {
      return json({ ok: true, alreadyConfirmed: true });
    }
  } else {
    await env.DB.prepare(
      `INSERT INTO calculator_time_reports
       (id, user_id, kind, program_id, config_key, config_json, shown_minutes, reported_minutes, is_exact_shown, comment, status, created_at)
       VALUES (?, ?, 'mismatch', ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
    ).bind(id, user.id, calc.program.id, calc.configKey, configJson, shownMinutes, reportedMinutes, isExactShown, comment, nowSec).run();
  }

  const adminId = typeof env.ADMIN_TELEGRAM_ID === 'string' ? env.ADMIN_TELEGRAM_ID.trim() : '';
  if (/^\d+$/.test(adminId) && env.TELEGRAM_BOT_TOKEN) {
    const senderLabel = `${dbUser.display_name} (комн. ${dbUser.room}${dbUser.username ? `, @${dbUser.username}` : ''})`;
    const title = kind === 'confirm' ? '✅ Подтверждение замера (5 этаж)' : '🚩 Несовпадение времени (5 этаж)';
    const timeLine = kind === 'confirm'
      ? `Время на дисплее: ${formatMinutesRu(shownMinutes)} (${shownMinutes} мин)`
      : `Калькулятор: ${formatMinutesRu(shownMinutes)} (${shownMinutes} мин)\nНа дисплее: ${formatMinutesRu(reportedMinutes)} (${reportedMinutes} мин)`;
    const text = `${title}\nОт: ${senderLabel}\nКонфиг: ${calc.summaryRu}\n${timeLine}${comment ? `\nКомментарий: ${comment}` : ''}`;
    await tgApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: Number(adminId),
      text,
    }).catch(() => {});
  }

  return json({ ok: true, id });
}

// ─── Main fetch handler ─────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      // ── Webhook ──
      if (path === '/webhook' && method === 'POST') {
        return await handleWebhook(request, env);
      }

      // ── API routes ──
      let params;
      if (path === '/api/preferences' && ['GET', 'PATCH'].includes(method)) return await handlePreferences(request, env);
      if (path === '/api/availability' && ['GET', 'POST', 'DELETE'].includes(method)) return await handleAvailability(request, env);
      if ((params = matchRoute('GET', '/api/bookings/:id/neighbors', method, path))) return await handleNeighbors(request, env, params);

      if (path === '/api/register' && method === 'POST') {
        return await handleRegister(request, env);
      }

      if (path === '/api/me' && method === 'GET') {
        return await handleGetMe(request, env);
      }

      if (path === '/api/me' && method === 'PATCH') {
        return await handlePatchMe(request, env);
      }

      if (path === '/api/patch-note-seen' && method === 'POST') {
        return await handlePatchNoteSeen(request, env);
      }

      if (path === '/api/bug-report' && method === 'POST') {
        return await handleBugReport(request, env);
      }

      if (path === '/api/calculator-report' && method === 'POST') {
        return await handleCalculatorReport(request, env);
      }

      if (path === '/api/machines' && method === 'GET') {
        return await handleMachines(request, env);
      }

      if (path === '/api/schedule' && method === 'GET') {
        return await handleSchedule(request, env);
      }

      if (path === '/api/book' && method === 'POST') {
        return await handleBook(request, env);
      }

      if (path === '/api/my-bookings' && method === 'GET') {
        return await handleMyBookings(request, env);
      }

      if ((params = matchRoute('DELETE', '/api/bookings/:id', method, path))) {
        return await handleDeleteBooking(request, env, params);
      }

      if ((params = matchRoute('PUT', '/api/bookings/:id', method, path))) {
        return await handleEditBooking(request, env, params);
      }

      if ((params = matchRoute('POST', '/api/contact/:bookingId', method, path))) {
        return await handleContact(request, env, params);
      }

      // No API route matched — let Assets binding handle static files
      // (wrangler.toml run_worker_first only routes /api/* and /webhook here)
      return err('Маршрут не найден.', 404);

    } catch (e) {
      // Auth errors or unexpected errors
      const status = e.status || 500;
      if (status === 500) console.error(e);
      const message = status === 500 ? 'Не удалось выполнить запрос. Попробуйте ещё раз.' : e.message;
      return json({ ok: false, error: message }, status);
    }
  },

  async scheduled(event, env, ctx) {
    if (!event.cron || event.cron === '0 3 * * *') ctx.waitUntil(autoPruneOldData(env));
    if (event.cron === '* * * * *') ctx.waitUntil(sendNotifications(env, tgApi));
  },
};
