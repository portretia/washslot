import { CONFIG } from './config.js';

const MS = CONFIG.SLOT_MINUTES * 60_000;
const formatterCache = new Map();

function formatter(timezone) {
  if (!formatterCache.has(timezone)) {
    formatterCache.set(timezone, new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }));
  }
  return formatterCache.get(timezone);
}

function zonedParts(ms, timezone) {
  const parts = Object.fromEntries(formatter(timezone).formatToParts(new Date(ms))
    .filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
  return { year: parts.year, month: parts.month, day: parts.day,
    hour: parts.hour, minute: parts.minute, second: parts.second };
}

export function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) === date;
}

export function addDays(date, days) {
  if (!validDate(date)) throw new Error('Invalid date');
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Bitmask bit for weekday of an ISO YYYY-MM-DD date:
 * Monday = 1 (bit 0), Tuesday = 2 (bit 1), ..., Sunday = 64 (bit 6).
 */
export function dayOfWeekBit(dateStr) {
  if (!validDate(dateStr)) throw new Error('Invalid date');
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const monIdx = (dow + 6) % 7;
  return 1 << monIdx;
}

// Resolve a local midnight independently for each date, including a possible DST change.
export function midnightUtc(date, timezone = CONFIG.TIMEZONE) {
  if (!validDate(date)) throw new Error('Invalid date');
  const [y, m, d] = date.split('-').map(Number);
  const wanted = Date.UTC(y, m - 1, d);
  let guess = wanted;
  for (let i = 0; i < 5; i++) {
    const p = zonedParts(guess, timezone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const delta = wanted - shown;
    if (delta === 0) return guess;
    guess += delta;
  }
  // Fallback for DST transitions where 00:00:00 does not exist (spring-forward at midnight):
  // Find the earliest UTC millisecond instant belonging to this local calendar date.
  let low = wanted - 24 * 3600 * 1000;
  let high = wanted + 24 * 3600 * 1000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (localDate(mid, timezone) < date) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  if (localDate(low, timezone) === date) return low;
  throw new Error('Cannot resolve local midnight');
}

export function localDate(instant, timezone = CONFIG.TIMEZONE) {
  const p = zonedParts(new Date(instant).getTime(), timezone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function localHour(instant, timezone = CONFIG.TIMEZONE) {
  return zonedParts(new Date(instant).getTime(), timezone).hour;
}

export function localHourUtc(date, hour, timezone = CONFIG.TIMEZONE) {
  if (!validDate(date)) throw new Error('Invalid date');
  if (!Number.isInteger(hour) || hour < 0 || hour > 24) throw new Error('Invalid hour');
  if (hour === 0) return midnightUtc(date, timezone);
  if (hour === 24) return midnightUtc(addDays(date, 1), timezone);
  const [y, m, d] = date.split('-').map(Number);
  const wanted = Date.UTC(y, m - 1, d, hour, 0, 0);
  let guess = wanted;
  for (let i = 0; i < 5; i++) {
    const p = zonedParts(guess, timezone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const delta = wanted - shown;
    if (delta === 0) return guess;
    guess += delta;
  }
  let low = wanted - 24 * 3600 * 1000;
  let high = wanted + 24 * 3600 * 1000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const p = zonedParts(mid, timezone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (shown < wanted) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  if (localDate(low, timezone) === date) return low;
  throw new Error('Cannot resolve local hour');
}

export function isTaxFreeSlot(instant, timezone = CONFIG.TIMEZONE) {
  const hour = localHour(instant, timezone);
  return hour >= CONFIG.TAX_FREE_START_HOUR && hour < CONFIG.TAX_FREE_END_HOUR;
}

export function localTimeStr(instant, timezone = CONFIG.TIMEZONE) {
  const p = zonedParts(new Date(instant).getTime(), timezone);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

export function dayTimeline(date, timezone = CONFIG.TIMEZONE) {
  const from = midnightUtc(date, timezone);
  const to = midnightUtc(addDays(date, 1), timezone);
  const rows = [];
  for (let ms = from; ms < to; ms += MS) {
    const a = zonedParts(ms, timezone);
    const b = zonedParts(ms + MS, timezone);
    const clock = p => `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    rows.push({ startUtc: new Date(ms).toISOString(), endUtc: new Date(ms + MS).toISOString(), label: `${clock(a)}–${clock(b)}` });
  }
  return rows;
}

// The 1st day of every month (local time) is a service day: booking is disabled.
export function isServiceDate(date) {
  return typeof date === 'string' && date.slice(8, 10) === '01';
}

export function isServiceSlot(instant, timezone = CONFIG.TIMEZONE) {
  return isServiceDate(localDate(instant, timezone));
}

export const SERVICE_DAY_ERROR = 'Служебный день (1-е число месяца) — запись недоступна.';

export function countQuotaSlots(slotStarts, timezone = CONFIG.TIMEZONE) {
  let count = 0;
  for (const s of slotStarts) {
    if (!isTaxFreeSlot(s, timezone)) count++;
  }
  return count;
}

export function validateSlots(slotStarts, now = Date.now()) {
  if (!Array.isArray(slotStarts) || slotStarts.length < 1 || slotStarts.length > CONFIG.MAX_MERGED_SLOTS) {
    return { error: `Выберите от 1 до ${CONFIG.MAX_MERGED_SLOTS} получасовых слотов.` };
  }
  const ms = [];
  for (const value of slotStarts) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))
      return { error: 'Неверный формат времени.' };
    const valueMs = Date.parse(value);
    if (!Number.isFinite(valueMs) || new Date(valueMs).toISOString() !== value || valueMs % MS !== 0)
      return { error: 'Время должно начинаться на границе получаса.' };
    ms.push(valueMs);
  }
  ms.sort((a, b) => a - b);
  // A slot remains actionable until it ends; reject only fully elapsed slots.
  if (ms[0] + MS <= now) return { error: 'Прошедшее время забронировать нельзя.' };
  if (ms.some((value, i) => i > 0 && value - ms[i - 1] !== MS))
    return { error: 'Выберите слоты подряд, без пропусков.' };
  if (ms.some(value => isServiceSlot(value))) return { error: SERVICE_DAY_ERROR };
  const slots = ms.map(value => new Date(value).toISOString());
  if (countQuotaSlots(slots) > CONFIG.MAX_SLOTS) {
    return { error: 'Максимум 4 часа (8 слотов) в одной записи.' };
  }
  return {
    slots,
    start: new Date(ms[0]).toISOString(),
    end: new Date(ms[ms.length - 1] + MS).toISOString(),
  };
}

export function checkDailySlotLimit(existingUserSlotStarts, requestedSlotStarts, maxSlotsPerDay = CONFIG.MAX_SLOTS, timezone = CONFIG.TIMEZONE) {
  const countsByDay = new Map();
  for (const s of existingUserSlotStarts) {
    if (isTaxFreeSlot(s, timezone)) continue;
    const d = localDate(s, timezone);
    countsByDay.set(d, (countsByDay.get(d) || 0) + 1);
  }
  for (const s of requestedSlotStarts) {
    if (isTaxFreeSlot(s, timezone)) continue;
    const d = localDate(s, timezone);
    const current = countsByDay.get(d) || 0;
    if (current + 1 > maxSlotsPerDay) {
      const maxHours = (maxSlotsPerDay * CONFIG.SLOT_MINUTES) / 60;
      return {
        ok: false,
        error: `Лимит: максимум ${maxHours} часа (8 слотов) в сутки. На дату ${d} уже занято ${current} слотов.`,
        date: d,
        existingCount: current,
      };
    }
    countsByDay.set(d, current + 1);
  }
  return { ok: true };
}

export function computeHotSlotIntervals({ oldMachineId, oldSlots, newMachineId = null, newSlots = [], nowMs = Date.now() }) {
  if (!Array.isArray(oldSlots) || oldSlots.length === 0) return [];
  const newSet = newMachineId === oldMachineId ? new Set(newSlots) : null;
  const freed = newSet ? oldSlots.filter(s => !newSet.has(s)) : [...oldSlots];
  const horizonEndMs = nowMs + CONFIG.HOT_SLOT_HORIZON_HOURS * 3600_000;
  const freedMs = [...new Set(
    freed
      .map(s => Date.parse(s))
      .filter(ms => Number.isFinite(ms) && ms > nowMs && !isServiceSlot(ms))
  )].sort((a, b) => a - b);

  if (!freedMs.length) return [];

  const intervals = [];
  let runStartMs = freedMs[0];
  let runPrevMs = freedMs[0];
  let runCount = 1;

  const pushRun = () => {
    if (runCount >= CONFIG.HOT_SLOT_MIN_SLOTS && runStartMs <= horizonEndMs) {
      intervals.push({
        machineId: oldMachineId,
        startUtc: new Date(runStartMs).toISOString(),
        endUtc: new Date(runPrevMs + MS).toISOString(),
        slotsCount: runCount,
      });
    }
  };

  for (let i = 1; i < freedMs.length; i++) {
    const ms = freedMs[i];
    if (ms === runPrevMs + MS) {
      runPrevMs = ms;
      runCount += 1;
    } else {
      pushRun();
      runStartMs = ms;
      runPrevMs = ms;
      runCount = 1;
    }
  }
  pushRun();
  return intervals;
}
