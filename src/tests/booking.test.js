// booking.test.js — comprehensive tests for config, time, and telegram modules
// Uses only Node.js built-in test runner: node --test

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, validRoom, rooms } from '../config.js';
import {
  validDate, addDays, midnightUtc, localDate, localHour, localHourUtc, isTaxFreeSlot, isServiceSlot,
  dayTimeline, validateSlots, checkDailySlotLimit, computeHotSlotIntervals,
} from '../time.js';
import { validateInitData } from '../telegram.js';
import worker from '../worker.js';
import {
  searchBounds,
  multiDaySearchBounds,
  findWindows,
  findMultiDayWindowsInMemory,
  doesBookingMatchWatch,
  sendNotifications,
  isQuietHours,
  webAppSlotUrl,
} from '../notifications.js';
import { MACHINE_GUIDES, getMachineGuide } from '../machineGuides.js';
import { normalizeAndCalculate } from '../calculatorEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// config.js
// ---------------------------------------------------------------------------
describe('config.js — validRoom', () => {
  it('accepts valid rooms on every floor', () => {
    assert.ok(validRoom('101'));
    assert.ok(validRoom('121'));
    assert.ok(validRoom('301'));
    assert.ok(validRoom('521'));
  });

  it('rejects room 0 on any floor', () => {
    assert.ok(!validRoom('100'));
    assert.ok(!validRoom('500'));
  });

  it('rejects rooms beyond last number', () => {
    assert.ok(!validRoom('122'));
    assert.ok(!validRoom('199'));
  });

  it('rejects non-existent floors', () => {
    assert.ok(!validRoom('601'));
    assert.ok(!validRoom('001'));
    assert.ok(!validRoom('901'));
  });

  it('rejects non-three-digit strings', () => {
    assert.ok(!validRoom('10'));
    assert.ok(!validRoom('1001'));
    assert.ok(!validRoom('abc'));
    assert.ok(!validRoom(''));
  });

  it('rejects non-string input', () => {
    assert.ok(!validRoom(101));
    assert.ok(!validRoom(null));
    assert.ok(!validRoom(undefined));
  });
});

describe('config.js — rooms()', () => {
  it('returns 105 rooms (5 floors × 21 rooms)', () => {
    const list = rooms();
    assert.equal(list.length, 105);
  });

  it('first room is 101, last is 521', () => {
    const list = rooms();
    assert.equal(list[0], '101');
    assert.equal(list[list.length - 1], '521');
  });

  it('all returned rooms pass validRoom', () => {
    for (const r of rooms()) {
      assert.ok(validRoom(r), `${r} should be valid`);
    }
  });
});

describe('config.js — limits', () => {
  it('has DAYS_AHEAD set to 14 and DAYS_BEHIND set to 7', () => {
    assert.equal(CONFIG.DAYS_AHEAD, 14);
    assert.equal(CONFIG.DAYS_BEHIND, 7);
  });
});

// ---------------------------------------------------------------------------
// time.js
// ---------------------------------------------------------------------------
describe('time.js — validDate', () => {
  it('accepts valid ISO dates', () => {
    assert.ok(validDate('2026-01-15'));
    assert.ok(validDate('2026-12-31'));
    assert.ok(validDate('2024-02-29')); // leap year
  });

  it('rejects invalid calendar dates', () => {
    assert.ok(!validDate('2026-02-29')); // non-leap
    assert.ok(!validDate('2026-13-01'));
    assert.ok(!validDate('2026-00-01'));
    assert.ok(!validDate('2026-01-32'));
  });

  it('rejects wrong format', () => {
    assert.ok(!validDate('26-01-15'));
    assert.ok(!validDate('2026/01/15'));
    assert.ok(!validDate(''));
    assert.ok(!validDate(null));
  });
});

describe('time.js — addDays', () => {
  it('adds days normally', () => {
    assert.equal(addDays('2026-09-28', 1), '2026-09-29');
    assert.equal(addDays('2026-09-28', 7), '2026-10-05');
  });

  it('handles month boundary', () => {
    assert.equal(addDays('2026-01-31', 1), '2026-02-01');
  });

  it('handles year boundary', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  });

  it('subtracts days with negative value', () => {
    assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  });

  it('throws on invalid date', () => {
    assert.throws(() => addDays('nope', 1), /Invalid date/);
  });
});

describe('time.js — midnightUtc', () => {
  it('returns UTC instant whose local representation is midnight in Europe/Moscow', () => {
    const ms = midnightUtc('2026-09-28', 'Europe/Moscow');
    // Moscow is UTC+3, so local midnight = 21:00 UTC previous day
    const utc = new Date(ms);
    assert.equal(utc.getUTCHours(), 21);
    assert.equal(utc.getUTCMinutes(), 0);
    assert.equal(utc.getUTCDate(), 27); // previous day in UTC
  });

  it('returns UTC instant for UTC timezone', () => {
    const ms = midnightUtc('2026-06-15', 'UTC');
    const utc = new Date(ms);
    assert.equal(utc.getUTCHours(), 0);
    assert.equal(utc.getUTCMinutes(), 0);
    assert.equal(utc.getUTCDate(), 15);
  });

  it('handles DST spring-forward where local 00:00 is skipped', () => {
    // 2018-11-04 in America/Sao_Paulo sprang forward from 23:59:59 to 01:00:00
    const ms = midnightUtc('2018-11-04', 'America/Sao_Paulo');
    assert.equal(localDate(ms, 'America/Sao_Paulo'), '2018-11-04');
    assert.equal(ms, 1541300400000); // 2018-11-04T03:00:00.000Z
  });

  it('throws on invalid date', () => {
    assert.throws(() => midnightUtc('bad'), /Invalid date/);
  });
});

describe('time.js — localDate', () => {
  it('converts UTC instant to local date string', () => {
    // 2026-09-28 00:00 Moscow = 2026-09-27 21:00 UTC
    const ms = midnightUtc('2026-09-28', 'Europe/Moscow');
    assert.equal(localDate(ms, 'Europe/Moscow'), '2026-09-28');
  });

  it('round-trips with midnightUtc', () => {
    const date = '2026-06-15';
    const ms = midnightUtc(date, 'Europe/Moscow');
    assert.equal(localDate(ms, 'Europe/Moscow'), date);
  });

  it('converts epoch 0 (UTC) to 1970-01-01 for UTC timezone', () => {
    assert.equal(localDate(0, 'UTC'), '1970-01-01');
  });
});

describe('time.js — dayTimeline', () => {
  it('returns exactly 48 half-hour slots', () => {
    const slots = dayTimeline('2026-09-28');
    assert.equal(slots.length, 48);
  });

  it('first slot starts at 00:00 and last starts at 23:30', () => {
    const slots = dayTimeline('2026-09-28');
    assert.ok(slots[0].label.startsWith('00:00'));
    assert.ok(slots[47].label.startsWith('23:30'));
  });

  it('every slot has valid ISO startUtc and endUtc', () => {
    for (const slot of dayTimeline('2026-09-28')) {
      assert.ok(slot.startUtc.endsWith('Z'));
      assert.ok(slot.endUtc.endsWith('Z'));
      assert.ok(Date.parse(slot.startUtc) < Date.parse(slot.endUtc));
    }
  });

  it('slots are contiguous (endUtc of one equals startUtc of next)', () => {
    const slots = dayTimeline('2026-09-28');
    for (let i = 1; i < slots.length; i++) {
      assert.equal(slots[i].startUtc, slots[i - 1].endUtc,
        `gap between slot ${i - 1} and ${i}`);
    }
  });
});

describe('time.js — validateSlots', () => {
  // Helper: build a contiguous block of N slots starting at a given UTC time
  function makeSlots(startMs, count) {
    const ms = CONFIG.SLOT_MINUTES * 60_000;
    return Array.from({ length: count }, (_, i) =>
      new Date(startMs + i * ms).toISOString());
  }

  const future = Date.UTC(2099, 0, 5, 0, 0, 0); // well in the future (not a service day)
  const now = Date.UTC(2026, 8, 28, 12, 0, 0);   // fixed "now" for tests

  it('rejects slots on a service day (1st of month, Moscow time)', () => {
    // 2099-02-01 10:00 MSK
    const result = validateSlots(makeSlots(Date.UTC(2099, 1, 1, 7, 0, 0), 2), now);
    assert.ok(result.error);
    assert.match(result.error, /Служебный день/);
  });

  it('rejects a cross-midnight range that enters a service day', () => {
    // 2099-01-31 23:30 MSK → 2099-02-01 00:00 MSK
    const result = validateSlots(makeSlots(Date.UTC(2099, 0, 31, 20, 30, 0), 2), now);
    assert.match(result.error || '', /Служебный день/);
  });

  it('accepts 1 valid future slot', () => {
    const result = validateSlots(makeSlots(future, 1), now);
    assert.ok(!result.error, result.error);
    assert.equal(result.slots.length, 1);
  });

  it('accepts MAX_SLOTS contiguous future slots', () => {
    const result = validateSlots(makeSlots(future, CONFIG.MAX_SLOTS), now);
    assert.ok(!result.error, result.error);
    assert.equal(result.slots.length, CONFIG.MAX_SLOTS);
  });

  it('rejects empty array', () => {
    const result = validateSlots([], now);
    assert.ok(result.error);
  });

  it('rejects more than MAX_SLOTS daytime slots, allows extending into 00:00-04:00, and rejects > MAX_MERGED_SLOTS', () => {
    // 10:00 MSK (07:00 UTC) -> 9 daytime slots exceed MAX_SLOTS
    const daytimeMs = Date.UTC(2099, 0, 5, 7, 0, 0);
    const dayResult = validateSlots(makeSlots(daytimeMs, CONFIG.MAX_SLOTS + 1), now);
    assert.ok(dayResult.error);

    // 20:30 MSK (17:30 UTC) .. 02:00 MSK = 7 evening taxed slots + 4 night tax-free slots (11 total) -> allowed!
    const eveNightMs = Date.UTC(2099, 0, 5, 17, 30, 0);
    const nightExt = validateSlots(makeSlots(eveNightMs, 11), now);
    assert.ok(!nightExt.error, nightExt.error);
    assert.equal(nightExt.slots.length, 11);

    // > MAX_MERGED_SLOTS (17) is always rejected
    const tooLong = validateSlots(makeSlots(Date.UTC(2099, 0, 5, 17, 0, 0), CONFIG.MAX_MERGED_SLOTS + 1), now);
    assert.ok(tooLong.error);
  });

  it('rejects non-contiguous slots', () => {
    const ms = CONFIG.SLOT_MINUTES * 60_000;
    // Take slots 0 and 2 (skip 1)
    const slots = [
      new Date(future).toISOString(),
      new Date(future + 2 * ms).toISOString(),
    ];
    const result = validateSlots(slots, now);
    assert.ok(result.error);
    assert.match(result.error, /подряд|пропус/i);
  });

  it('rejects past slots', () => {
    const past = Date.UTC(2020, 0, 1, 0, 0, 0);
    const result = validateSlots(makeSlots(past, 1), now);
    assert.ok(result.error);
    assert.match(result.error, /прошедшее/i);
  });

  it('rejects slots not on 30-minute boundary', () => {
    const off = new Date(future + 5 * 60_000).toISOString(); // 5 min offset
    const result = validateSlots([off], now);
    assert.ok(result.error);
    assert.match(result.error, /получас/i);
  });

  it('rejects non-array input', () => {
    const result = validateSlots('bad', now);
    assert.ok(result.error);
  });

  it('returns correct start/end ISO strings', () => {
    const ms = CONFIG.SLOT_MINUTES * 60_000;
    const slots = makeSlots(future, 3);
    const result = validateSlots(slots, now);
    assert.equal(result.start, new Date(future).toISOString());
    assert.equal(result.end, new Date(future + 3 * ms).toISOString());
  });

  // Cross-midnight note:
  // A booking like 23:00–01:00 spans two calendar days. The server stores
  // UTC ISO instants, so contiguous slots naturally cross midnight without
  // special handling. This test confirms that contiguous UTC slots work
  // regardless of the calendar-day boundary.
  it('accepts contiguous slots that cross midnight in UTC', () => {
    // 23:00 and 23:30 UTC on 2099-01-01
    const slot23_00 = Date.UTC(2099, 0, 1, 23, 0, 0);
    const slot23_30 = Date.UTC(2099, 0, 1, 23, 30, 0);
    const slot00_00 = Date.UTC(2099, 0, 2, 0, 0, 0);
    const result = validateSlots([
      new Date(slot23_00).toISOString(),
      new Date(slot23_30).toISOString(),
      new Date(slot00_00).toISOString(),
    ], now);
    assert.ok(!result.error, result.error);
    assert.equal(result.slots.length, 3);
  });
});

describe('time.js — checkDailySlotLimit', () => {
  // Helper: make slots on 2026-09-28 in Moscow (UTC+3 -> local 10:00 is UTC 07:00)
  function moscowSlot(hour, minute, day = 28) {
    const utcHour = hour - 3;
    return new Date(Date.UTC(2026, 8, day, utcHour, minute, 0)).toISOString();
  }

  it('allows user to book up to 8 slots (4 hours) on a single day', () => {
    // User already has 4 slots (2h)
    const existing = [
      moscowSlot(10, 0), moscowSlot(10, 30),
      moscowSlot(11, 0), moscowSlot(11, 30),
    ];
    // User requests another 4 slots (2h) on same day
    const requested = [
      moscowSlot(14, 0), moscowSlot(14, 30),
      moscowSlot(15, 0), moscowSlot(15, 30),
    ];
    const res = checkDailySlotLimit(existing, requested);
    assert.equal(res.ok, true);
  });

  it('rejects when total slots on same day exceed 8 (4 hours)', () => {
    // User already has 5 slots (2.5h)
    const existing = [
      moscowSlot(10, 0), moscowSlot(10, 30),
      moscowSlot(11, 0), moscowSlot(11, 30),
      moscowSlot(12, 0),
    ];
    // User requests 4 slots (2h), total = 9 > 8
    const requested = [
      moscowSlot(14, 0), moscowSlot(14, 30),
      moscowSlot(15, 0), moscowSlot(15, 30),
    ];
    const res = checkDailySlotLimit(existing, requested);
    assert.equal(res.ok, false);
    assert.match(res.error, /максимум 4 часа/i);
  });

  it('counts cross-midnight slots toward their respective calendar days', () => {
    // User already has 7 slots on day 28 (starting at 10:00)
    const existingDay28 = Array.from({ length: 7 }, (_, i) => moscowSlot(10 + Math.floor(i / 2), (i % 2) * 30, 28));
    // User requests cross-midnight booking: 23:30 (day 28) and 00:00 (day 29)
    // 23:30 is 8th slot on day 28 (allowed). 00:00 is tax-free on day 29 (allowed).
    const requested = [
      moscowSlot(23, 30, 28),
      moscowSlot(0, 0, 29),
    ];
    const res = checkDailySlotLimit(existingDay28, requested);
    assert.equal(res.ok, true);
  });

  it('excludes 00:00–04:00 (tax-free) slots from the 4h daily quota', () => {
    // 8 night slots: 00:00–04:00 MSK
    const nightSlots = Array.from({ length: 8 }, (_, i) => moscowSlot(Math.floor(i / 2), (i % 2) * 30, 28));
    assert.equal(nightSlots.every(s => isTaxFreeSlot(s)), true);
    assert.equal(isTaxFreeSlot(moscowSlot(4, 0, 28)), false);

    // 8 daytime slots: 14:00–18:00 MSK
    const daySlots = Array.from({ length: 8 }, (_, i) => moscowSlot(14 + Math.floor(i / 2), (i % 2) * 30, 28));
    assert.equal(checkDailySlotLimit(nightSlots, daySlots).ok, true);

    // Adding 9th daytime slot (18:00–18:30) still fails
    const extraDay = [moscowSlot(18, 0, 28)];
    assert.equal(checkDailySlotLimit([...nightSlots, ...daySlots], extraDay).ok, false);
  });
});

describe('time.js — localHourUtc & computeHotSlotIntervals', () => {
  it('resolves Moscow hours including 00 and 24 boundaries', () => {
    const d = '2099-10-10';
    assert.equal(localHourUtc(d, 0), midnightUtc(d));
    assert.equal(localHourUtc(d, 24), midnightUtc(addDays(d, 1)));
    assert.equal(localHour(localHourUtc(d, 8)), 8);
    assert.equal(localHour(localHourUtc(d, 23)), 23);
  });

  it('computes freed contiguous intervals >= 1h within 24h and ignores service days', () => {
    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const nowMs = midnightUtc('2099-10-10') + 20 * MS; // 10:00 MSK
    const slotAt = (offsetSlots) => new Date(midnightUtc('2099-10-10') + offsetSlots * MS).toISOString();

    // 1) Shift 12:00–16:00 -> 13:00–17:00 frees 12:00–13:00 (2 slots = 1h)
    const oldShift = Array.from({ length: 8 }, (_, i) => slotAt(24 + i));
    const newShift = Array.from({ length: 8 }, (_, i) => slotAt(26 + i));
    const shifted = computeHotSlotIntervals({
      oldMachineId: 1, oldSlots: oldShift, newMachineId: 1, newSlots: newShift, nowMs,
    });
    assert.equal(shifted.length, 1);
    assert.equal(shifted[0].slotsCount, 2);
    assert.equal(shifted[0].startUtc, slotAt(24));
    assert.equal(shifted[0].endUtc, slotAt(26));

    // 2) Shrinking 12:00–16:00 -> 12:30–15:30 frees two separate 30-min slots (< 1h) -> []
    const shrunk = computeHotSlotIntervals({
      oldMachineId: 1, oldSlots: oldShift, newMachineId: 1, newSlots: oldShift.slice(1, 7), nowMs,
    });
    assert.equal(shrunk.length, 0);

    // 3) Beyond 24h -> []
    const farSlots = [slotAt(70), slotAt(71)]; // +25h from 10:00
    assert.equal(computeHotSlotIntervals({ oldMachineId: 1, oldSlots: farSlots, nowMs }).length, 0);

    // 4) Service day (1st of month) -> []
    const serviceDayMidnight = midnightUtc('2099-11-01');
    const serviceSlots = [
      new Date(serviceDayMidnight + 20 * MS).toISOString(),
      new Date(serviceDayMidnight + 21 * MS).toISOString(),
    ];
    assert.equal(computeHotSlotIntervals({
      oldMachineId: 1, oldSlots: serviceSlots, nowMs: serviceDayMidnight + 10 * MS,
    }).length, 0);

    // 5) Started slot is excluded, only future slots count
    const inProgress = [slotAt(20), slotAt(21), slotAt(22)]; // 10:00 (started at nowMs), 10:30, 11:00
    const freedInProgress = computeHotSlotIntervals({ oldMachineId: 1, oldSlots: inProgress, nowMs });
    assert.equal(freedInProgress.length, 1);
    assert.equal(freedInProgress[0].startUtc, slotAt(21));
    assert.equal(freedInProgress[0].slotsCount, 2);
  });
});

describe('notifications.js — searchBounds', () => {
  it('limits availability search to the requested local calendar day', () => {
    const date = '2099-10-08';
    const bounds = searchBounds(date);
    assert.equal(bounds.from, new Date(midnightUtc(date)).toISOString());
    assert.equal(bounds.to, new Date(midnightUtc(addDays(date, 1))).toISOString());
  });

  it('findMultiDayWindowsInMemory filters weekdays, skips 1st-of-month service day, and respects tax-free night quota', () => {
    // 2099-07-31 = Fri, 2099-08-01 = Sat (service day 1st), 2099-08-02 = Sun, 2099-08-03 = Mon
    const nowMs = midnightUtc('2099-07-30');
    const fromUtc = new Date(midnightUtc('2099-07-31')).toISOString();
    const toUtc = new Date(midnightUtc('2099-08-04')).toISOString();

    const weekendWins = findMultiDayWindowsInMemory({
      machineId: 1,
      fromUtc,
      toUtc,
      slotsCount: 4, // 2h
      daysMask: 96, // Sat (32) + Sun (64)
      fromHour: 8,
      toHour: 23,
      maxResults: 5,
      nowMs,
    });
    assert.ok(weekendWins.length >= 1);
    assert.ok(weekendWins.every(w => w.date === '2099-08-02'));
    assert.equal(weekendWins[0].startUtc, new Date(localHourUtc('2099-08-02', 8)).toISOString());

    // Exhaust 4h daytime quota on 2099-08-02 -> 08:00-23:00 returns none, 00:00-04:00 tax-free still returns 2 windows
    const userTaxedSlotsByDay = new Map([['2099-08-02', 8]]);
    const dayExhausted = findMultiDayWindowsInMemory({
      machineId: 1,
      fromUtc,
      toUtc,
      slotsCount: 4,
      daysMask: 96,
      fromHour: 8,
      toHour: 23,
      userTaxedSlotsByDay,
      maxResults: 5,
      nowMs,
    });
    assert.equal(dayExhausted.length, 0);

    const nightFree = findMultiDayWindowsInMemory({
      machineId: 1,
      fromUtc,
      toUtc,
      slotsCount: 4,
      daysMask: 96,
      fromHour: 0,
      toHour: 4,
      userTaxedSlotsByDay,
      maxResults: 5,
      nowMs,
    });
    assert.equal(nightFree.length, 2);
    assert.ok(nightFree.every(w => w.date === '2099-08-02'));
  });
});

// ---------------------------------------------------------------------------
// telegram.js
// ---------------------------------------------------------------------------

// crypto.subtle helpers to craft a valid initData signature for tests
async function hmacSign(key, data) {
  const enc = new TextEncoder();
  const raw = typeof key === 'string' ? enc.encode(key) : key;
  const imported = await crypto.subtle.importKey(
    'raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, enc.encode(data)));
}

function toHex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function buildInitData(botToken, overrides = {}) {
  const authDate = overrides.authDate ?? Math.floor(Date.now() / 1000);
  const user = overrides.user ?? JSON.stringify({ id: 123456789, first_name: 'Тест' });
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('user', user);
  if (overrides.extraParams) {
    for (const [k, v] of Object.entries(overrides.extraParams)) params.set(k, v);
  }
  // Build check string: sorted key=value lines, excluding "hash"
  const checkEntries = [...params.entries()]
    .filter(([k]) => k !== 'hash')
    .sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = checkEntries.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmacSign('WebAppData', botToken);
  const hash = toHex(await hmacSign(secret, dataCheckString));
  params.set('hash', hash);
  return params.toString();
}

describe('telegram.js — validateInitData', () => {
  const BOT_TOKEN = 'TEST_BOT_TOKEN_1234567890:ABCdefGHIjklMNOpqrSTUvwxYZ';

  it('rejects empty string', async () => {
    const result = await validateInitData('', BOT_TOKEN);
    assert.equal(result.ok, false);
  });

  it('rejects null/undefined', async () => {
    const result = await validateInitData(null, BOT_TOKEN);
    assert.equal(result.ok, false);
  });

  it('rejects missing bot token', async () => {
    const result = await validateInitData('auth_date=1&hash=aaa&user={}', '');
    assert.equal(result.ok, false);
  });

  it('rejects data without hash', async () => {
    const params = new URLSearchParams();
    params.set('auth_date', '1000000000');
    params.set('user', '{"id":1,"first_name":"A"}');
    const result = await validateInitData(params.toString(), BOT_TOKEN);
    assert.equal(result.ok, false);
  });

  it('rejects expired auth_date', async () => {
    const initData = await buildInitData(BOT_TOKEN, {
      authDate: 1000000000, // very old
    });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const result = await validateInitData(initData, BOT_TOKEN, nowSeconds);
    assert.equal(result.ok, false);
    assert.match(result.error, /устарел/i);
  });

  it('rejects wrong hash (tampered data)', async () => {
    const initData = await buildInitData(BOT_TOKEN);
    // Replace hash with a fake one
    const tampered = initData.replace(/hash=[^&]+/, 'hash=' + 'a'.repeat(64));
    const result = await validateInitData(tampered, BOT_TOKEN);
    assert.equal(result.ok, false);
    assert.match(result.error, /подпись/i);
  });

  it('accepts valid initData with correct signature', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const initData = await buildInitData(BOT_TOKEN, { authDate: nowSeconds });
    const result = await validateInitData(initData, BOT_TOKEN, nowSeconds);
    assert.equal(result.ok, true);
    assert.equal(result.user.id, 123456789);
    assert.equal(result.user.first_name, 'Тест');
  });

  it('accepts initData that is still within max age', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const authDate = nowSeconds - CONFIG.INIT_DATA_MAX_AGE_SECONDS + 60; // 60s before expiry
    const initData = await buildInitData(BOT_TOKEN, { authDate });
    const result = await validateInitData(initData, BOT_TOKEN, nowSeconds);
    assert.equal(result.ok, true);
  });

  it('rejects auth_date from the future (beyond tolerance)', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const authDate = nowSeconds + 120; // 2 min in the future, beyond 60s tolerance
    const initData = await buildInitData(BOT_TOKEN, { authDate });
    const result = await validateInitData(initData, BOT_TOKEN, nowSeconds);
    assert.equal(result.ok, false);
  });

  it('rejects invalid user JSON', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const initData = await buildInitData(BOT_TOKEN, {
      authDate: nowSeconds,
      user: 'not-json',
    });
    const result = await validateInitData(initData, BOT_TOKEN, nowSeconds);
    assert.equal(result.ok, false);
  });

  it('rejects user without id', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const initData = await buildInitData(BOT_TOKEN, {
      authDate: nowSeconds,
      user: JSON.stringify({ first_name: 'Тест' }),
    });
    const result = await validateInitData(initData, BOT_TOKEN, nowSeconds);
    assert.equal(result.ok, false);
  });
});

// ---------------------------------------------------------------------------
// worker.js Integration Tests (using in-memory SQLite D1 mock)
// ---------------------------------------------------------------------------
describe('worker.js — Integration & Security Tests', () => {
  const BOT_TOKEN = 'TEST_BOT_TOKEN_1234567890:ABCdefGHIjklMNOpqrSTUvwxYZ';

  function createTestEnv() {
    const db = new DatabaseSync(':memory:');
    const schemaPath = path.join(__dirname, '../../migrations/0001_init.sql');
    db.exec(fs.readFileSync(schemaPath, 'utf8'));
    const schema2Path = path.join(__dirname, '../../migrations/0002_reliability.sql');
    db.exec(fs.readFileSync(schema2Path, 'utf8'));
    const schema3Path = path.join(__dirname, '../../migrations/0003_features.sql');
    db.exec(fs.readFileSync(schema3Path, 'utf8'));
    const schema4Path = path.join(__dirname, '../../migrations/0004_patch_note.sql');
    db.exec(fs.readFileSync(schema4Path, 'utf8'));
    const schema5Path = path.join(__dirname, '../../migrations/0005_smart_watch.sql');
    db.exec(fs.readFileSync(schema5Path, 'utf8'));
    const schema6Path = path.join(__dirname, '../../migrations/0006_bug_reports.sql');
    db.exec(fs.readFileSync(schema6Path, 'utf8'));
    const schema7Path = path.join(__dirname, '../../migrations/0007_two_machines.sql');
    db.exec(fs.readFileSync(schema7Path, 'utf8'));
    const schema8Path = path.join(__dirname, '../../migrations/0008_default_machine.sql');
    db.exec(fs.readFileSync(schema8Path, 'utf8'));
    const schema9Path = path.join(__dirname, '../../migrations/0009_watch_any_machine.sql');
    db.exec(fs.readFileSync(schema9Path, 'utf8'));
    const schema10Path = path.join(__dirname, '../../migrations/0010_hot_slot_machine_and_time_reports.sql');
    db.exec(fs.readFileSync(schema10Path, 'utf8'));

    class PreparedStatement {
      constructor(query, params = []) {
        this.query = query;
        this.params = params;
      }
      bind(...params) {
        return new PreparedStatement(this.query, params);
      }
      async first() {
        const stmt = db.prepare(this.query);
        return stmt.get(...this.params);
      }
      async all() {
        const stmt = db.prepare(this.query);
        return { results: stmt.all(...this.params) };
      }
      async run() {
        const stmt = db.prepare(this.query);
        const res = stmt.run(...this.params);
        return { meta: { changes: res.changes } };
      }
    }

    const env = {
      DB: {
        prepare: (q) => new PreparedStatement(q),
        async batch(stmts) {
          db.exec('BEGIN TRANSACTION');
          try {
            const results = [];
            for (const s of stmts) {
              if (/^\s*(SELECT|PRAGMA)\b/i.test(s.query)) {
                results.push(await s.all());
              } else {
                results.push(await s.run());
              }
            }
            db.exec('COMMIT');
            return results;
          } catch (e) {
            db.exec('ROLLBACK');
            throw e;
          }
        },
      },
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: 'test_webhook_secret',
    };
    const ctx = { waitUntil: (p) => p };

    return { db, env, ctx };
  }

  async function callWorker(env, ctx, method, urlPath, body = null, initData = null) {
    const headers = {};
    let reqBody = undefined;
    let fullPath = urlPath;
    if (method === 'GET') {
      if (initData) {
        const sep = fullPath.includes('?') ? '&' : '?';
        fullPath += `${sep}initData=${encodeURIComponent(initData)}`;
      }
    } else {
      headers['Content-Type'] = 'application/json';
      const payload = body ? { ...body } : {};
      if (initData) payload.initData = initData;
      reqBody = JSON.stringify(payload);
    }
    const req = new Request(`http://localhost${fullPath}`, {
      method,
      headers,
      body: reqBody,
    });
    const res = await worker.fetch(req, env, ctx);
    const data = await res.json();
    return { status: res.status, data };
  }

  async function makeInitData(user = { id: 1001, first_name: 'Иван', username: 'ivan_dorm' }) {
    return buildInitData(BOT_TOKEN, { user: JSON.stringify(user) });
  }

  it('accepts header-only authenticated requests for routes with optional bodies', async () => {
    const { env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1099, first_name: 'Иван', username: 'ivan_header' });
    const req = new Request('http://localhost/api/contact/missing-booking', {
      method: 'POST',
      headers: { Authorization: `tma ${initData}` },
    });
    const res = await worker.fetch(req, env, ctx);
    const data = await res.json();

    // Authentication must run before the route's normal not-found response;
    // parsing an absent JSON body as an error would incorrectly return 400.
    assert.equal(res.status, 404);
    assert.equal(data.ok, false);
    assert.match(data.error, /не найдено/i);
  });

  it('finds the nearest foreign neighbor beyond an adjacent booking by the same user', async () => {
    const { db, env, ctx } = createTestEnv();
    const ownUser = { id: 1100, first_name: 'Иван', username: 'ivan_neighbors' };
    const initData = await makeInitData(ownUser);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Иван', room: '204' }, initData);

    const foreignUser = { id: 1101, first_name: 'Анна', username: 'anna_neighbors' };
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO users
      (telegram_id, first_name, username, display_name, room, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      foreignUser.id, foreignUser.first_name, foreignUser.username,
      'Анна', '205', stamp, stamp,
    );

    const day = addDays(localDate(new Date(), CONFIG.TIMEZONE), 3);
    const base = midnightUtc(day);
    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const iso = offset => new Date(base + offset * MS).toISOString();
    const bookings = [
      // Foreign booking is two slots before the user's adjacent booking.
      ['foreign-before', foreignUser.id, iso(18), iso(20)],
      ['own-before', ownUser.id, iso(20), iso(22)],
      ['own-main', ownUser.id, iso(22), iso(24)],
    ];
    for (const [id, userId, start, end] of bookings) {
      db.prepare(`INSERT INTO bookings
        (id, user_id, machine_id, start_utc, end_utc, revision, created_at)
        VALUES (?, ?, 1, ?, ?, 0, ?)`).run(id, userId, start, end, stamp);
    }

    const response = await callWorker(
      env, ctx, 'GET', '/api/bookings/own-main/neighbors', null, initData,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.neighbors.map(n => n.id), ['foreign-before']);
  });

  it('merges adjacent future bookings of the same user up to 8 slots, but keeps >8 slot pairs separate in schedule', async () => {
    const { env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1001, first_name: 'Иван', username: 'ivan_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Иван', room: '204' }, initData);

    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let targetDay = addDays(today, 2);
    if (targetDay.endsWith('-01') || addDays(targetDay, 1).endsWith('-01')) targetDay = addDays(today, 4);
    const dayMidnightMs = midnightUtc(targetDay);
    const MS = CONFIG.SLOT_MINUTES * 60_000;

    // Booking 1: 10:00 - 10:30 (1 slot)
    const b1Res = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [new Date(dayMidnightMs + 20 * MS).toISOString()],
    }, initData);
    assert.equal(b1Res.status, 200);

    // Booking 2: 11:00 - 11:30 (1 slot, gap at 10:30)
    const b2Res = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [new Date(dayMidnightMs + 22 * MS).toISOString()],
    }, initData);
    assert.equal(b2Res.status, 200);
    assert.notEqual(b2Res.data.booking.id, b1Res.data.booking.id);

    // Booking 3: 10:30 - 11:00 bridges b1 and b2 -> all 3 merge into 1 booking (10:00–11:30)
    const b3Res = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [new Date(dayMidnightMs + 21 * MS).toISOString()],
    }, initData);
    assert.equal(b3Res.status, 200);
    assert.equal(b3Res.data.merged, true);
    assert.equal(b3Res.data.booking.id, b1Res.data.booking.id);
    assert.equal(b3Res.data.booking.start_utc, new Date(dayMidnightMs + 20 * MS).toISOString());
    assert.equal(b3Res.data.booking.end_utc, new Date(dayMidnightMs + 23 * MS).toISOString());

    const myRes = await callWorker(env, ctx, 'GET', '/api/my-bookings', null, initData);
    assert.equal(myRes.data.bookings.length, 1);

    // Evening 20:00–00:00 (8 taxed slots) + night 00:00–02:00 (4 tax-free slots) = 12 total, 8 taxed -> MERGES into one 20:00–02:00 booking!
    const nextDay = addDays(targetDay, 1);
    const nextMidnightMs = midnightUtc(nextDay);
    const eve8Slots = Array.from({ length: 8 }, (_, i) => new Date(nextMidnightMs + (40 + i) * MS).toISOString());
    const night4Slots = Array.from({ length: 4 }, (_, i) => new Date(nextMidnightMs + (48 + i) * MS).toISOString());
    const eveRes = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: eve8Slots }, initData);
    assert.equal(eveRes.status, 200);
    const nightRes = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: night4Slots }, initData);
    assert.equal(nightRes.status, 200);
    assert.equal(nightRes.data.merged, true);
    assert.equal(nightRes.data.booking.id, eveRes.data.booking.id);
    assert.equal(nightRes.data.booking.end_utc, night4Slots[3].replace(':30:00.000Z', ':00:00.000Z').length ? new Date(Date.parse(night4Slots[3]) + MS).toISOString() : '');

    // Extending further to 04:00 (16 total, 8 taxed) merges and PUT edit preserves 12-slot merged booking;
    // adding 04:00–04:30 (slot 56, 9th taxed slot) MUST stay separate!
    const nightLateSlots = Array.from({ length: 4 }, (_, i) => new Date(nextMidnightMs + (52 + i) * MS).toISOString());
    const lateMerge = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: nightLateSlots }, initData);
    assert.equal(lateMerge.status, 200);
    assert.equal(lateMerge.data.merged, true);
    assert.equal(lateMerge.data.booking.id, eveRes.data.booking.id);

    const morningSlot = new Date(nextMidnightMs + 56 * MS).toISOString();
    const sepRes = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [morningSlot] }, initData);
    assert.equal(sepRes.status, 200);
    assert.equal(sepRes.data.merged, false);
    assert.notEqual(sepRes.data.booking.id, eveRes.data.booking.id);

    // Edit the merged 16-slot booking cleanly back to 12 slots (20:00–02:00) via PUT
    const trimRes = await callWorker(env, ctx, 'PUT', `/api/bookings/${eveRes.data.booking.id}`, {
      slotStarts: [...eve8Slots, ...night4Slots],
      revision: lateMerge.data.booking.revision,
    }, initData);
    assert.equal(trimRes.status, 200);
    assert.equal(trimRes.data.booking.end_utc, new Date(Date.parse(night4Slots[3]) + MS).toISOString());

    // Schedule shows merged 20:00–02:00 as one contiguous block with fullSlotsCount = 12 across midnight;
    // the separate 04:00–04:30 booking starts its own block (isGroupStart = true, fullSlotsCount = 1).
    const schedAfterMidnight = await callWorker(
      env, ctx, 'GET', `/api/schedule?date=${addDays(nextDay, 1)}&machine_id=1`, null, initData
    );
    const s00 = schedAfterMidnight.data.slots.find(s => s.startUtc === night4Slots[0]);
    const s04 = schedAfterMidnight.data.slots.find(s => s.startUtc === morningSlot);
    assert.equal(s00.bookingId, eveRes.data.booking.id);
    assert.equal(s00.fullSlotsCount, 12);
    assert.equal(s04.bookingId, sepRes.data.booking.id);
    assert.equal(s04.isGroupStart, true);
    assert.equal(s04.fullSlotsCount, 1);
    assert.equal(s00.userUsername, 'ivan_dorm');
    assert.equal(s00.userName, 'Иван');
    assert.equal(s00.userRoom, '204');
  });

  it('keeps schedule registration and inactive-machine checks after combining reads', async () => {
    const { db, env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1110, first_name: 'Тест' });
    const date = localDate(Date.now());
    const unregistered = await callWorker(env, ctx, 'GET', `/api/schedule?date=${date}&machine_id=1`, null, initData);
    assert.equal(unregistered.status, 403);
    const missingParams = await callWorker(env, ctx, 'GET', '/api/schedule', null, initData);
    assert.equal(missingParams.status, 403);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Тест', room: '204' }, initData);
    db.exec('UPDATE machines SET active = 0 WHERE id = 2');
    const inactive = await callWorker(env, ctx, 'GET', `/api/schedule?date=${date}&machine_id=2`, null, initData);
    assert.equal(inactive.status, 404);
    const invalid = await callWorker(env, ctx, 'GET', '/api/schedule', null, initData);
    assert.equal(invalid.status, 400);
  });

  it('cancelling in-progress booking preserves started slots, truncates end_utc, and prevents daily limit bypass', async () => {
    const { db, env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1002, first_name: 'Анна', username: 'anna_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Анна', room: '305' }, initData);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const nowMs = Date.now();
    const currentSlotStartMs = Math.floor(nowMs / MS) * MS;
    const pastSlotStartIso = new Date(currentSlotStartMs).toISOString();
    const futureSlotStartIso = new Date(currentSlotStartMs + MS).toISOString();
    const bookingEndIso = new Date(currentSlotStartMs + 2 * MS).toISOString();
    const bookingId = 'active-wash-cancel';

    // Insert an active booking with 1 started slot and 1 future slot
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(bookingId, 1002, 1, pastSlotStartIso, bookingEndIso, new Date().toISOString());
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
      .run(1, pastSlotStartIso, bookingId);
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
      .run(1, futureSlotStartIso, bookingId);
    db.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, 0)')
      .run(bookingId);

    // Cancel the booking
    const delRes = await callWorker(env, ctx, 'DELETE', `/api/bookings/${bookingId}`, null, initData);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.ok, true);
    assert.equal(delRes.data.truncated, true);

    // Verify DB: past slot is kept, future slot is deleted, booking end_utc is truncated
    const remainingSlots = db.prepare('SELECT slot_start FROM booking_slots WHERE booking_id = ?').all(bookingId);
    assert.equal(remainingSlots.length, 1);
    assert.equal(remainingSlots[0].slot_start, pastSlotStartIso);

    const updatedBooking = db.prepare('SELECT end_utc FROM bookings WHERE id = ?').get(bookingId);
    assert.equal(updatedBooking.end_utc, new Date(currentSlotStartMs + MS).toISOString());

    // Daily limit test: insert quota-counted daytime slots (starting at 04:00 MSK) on machine 2
    // so that combined with kept slot (or full 8 if currently in tax-free night hours) daily limit is reached.
    const today = localDate(pastSlotStartIso);
    const todayMidnightMs = midnightUtc(today);
    const quotaStartOffset = 8; // 04:00 MSK (first non-tax-free slot)
    const pastIsQuota = !isTaxFreeSlot(pastSlotStartIso);
    const earlierCount = pastIsQuota ? 7 : 8;
    const earlierBookingId = 'earlier-today-b';
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(
        earlierBookingId,
        1002,
        2,
        new Date(todayMidnightMs + quotaStartOffset * MS).toISOString(),
        new Date(todayMidnightMs + (quotaStartOffset + earlierCount) * MS).toISOString(),
        new Date().toISOString(),
      );
    for (let i = 0; i < earlierCount; i++) {
      db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
        .run(2, new Date(todayMidnightMs + (quotaStartOffset + i) * MS).toISOString(), earlierBookingId);
    }

    // Try to book a future quota-counted slot on today -> MUST fail with daily limit!
    const testTargetSlot = (!isTaxFreeSlot(futureSlotStartIso) && localDate(futureSlotStartIso) === today)
      ? futureSlotStartIso
      : new Date(todayMidnightMs + 20 * MS).toISOString(); // 10:00 MSK (if currently night)
    const tryBookRes = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1,
      slotStarts: [testTargetSlot],
    }, initData);
    assert.equal(tryBookRes.status, 400);
    assert.equal(tryBookRes.data.ok, false);
    assert.match(tryBookRes.data.error, /Лимит/);

    // But user CAN book 8 slots on tomorrow (different day; skip a service day)
    let tomorrow = addDays(today, 1);
    if (tomorrow.endsWith('-01')) tomorrow = addDays(today, 2);
    const tomorrowMidnightMs = midnightUtc(tomorrow);
    const tomorrow8Slots = Array.from({ length: 8 }, (_, i) => new Date(tomorrowMidnightMs + (i + 2) * MS).toISOString());
    const validTomorrowRes = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: tomorrow8Slots }, initData);
    assert.equal(validTomorrowRes.status, 200);
    assert.equal(validTomorrowRes.data.ok, true);
  });

  it('editing in-progress booking allows extending and shortening without past-slot validation errors', async () => {
    const { db, env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1003, first_name: 'Олег', username: 'oleg_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Олег', room: '410' }, initData);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const nowMs = Date.now();
    const currentSlotStartMs = Math.floor(nowMs / MS) * MS;
    const pastSlotStartIso = new Date(currentSlotStartMs).toISOString();
    const futureSlot1Iso = new Date(currentSlotStartMs + MS).toISOString();
    const futureSlot2Iso = new Date(currentSlotStartMs + 2 * MS).toISOString();
    const bookingEndIso = new Date(currentSlotStartMs + 2 * MS).toISOString();
    const bookingId = 'active-wash-edit';

    // Insert active booking: pastSlot + futureSlot1 (1 hour)
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(bookingId, 1003, 1, pastSlotStartIso, bookingEndIso, new Date().toISOString());
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
      .run(1, pastSlotStartIso, bookingId);
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
      .run(1, futureSlot1Iso, bookingId);
    db.prepare('INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, 0)')
      .run(bookingId);

    // 1. Rejects changing machine for in-progress booking
    const badMachineRes = await callWorker(env, ctx, 'PUT', `/api/bookings/${bookingId}`, {
      slotStarts: [pastSlotStartIso, futureSlot1Iso, futureSlot2Iso],
      revision: 0,
      machineId: 2,
    }, initData);
    assert.equal(badMachineRes.status, 400);
    assert.match(badMachineRes.data.error, /Нельзя изменить машину/);

    // 2. Extends in-progress booking by adding futureSlot2 (sending all slots including past slot)
    const extendRes = await callWorker(env, ctx, 'PUT', `/api/bookings/${bookingId}`, {
      slotStarts: [pastSlotStartIso, futureSlot1Iso, futureSlot2Iso],
      revision: 0,
      machineId: 1,
    }, initData);
    assert.equal(extendRes.status, 200);
    assert.equal(extendRes.data.ok, true);
    assert.equal(extendRes.data.booking.end_utc, new Date(currentSlotStartMs + 3 * MS).toISOString());
    assert.equal(extendRes.data.booking.revision, 1);

    // Verify all 3 slots exist in booking_slots
    const slotsAfterExtend = db.prepare('SELECT slot_start FROM booking_slots WHERE booking_id = ? ORDER BY slot_start').all(bookingId);
    assert.equal(slotsAfterExtend.length, 3);
    assert.equal(slotsAfterExtend[0].slot_start, pastSlotStartIso);
    assert.equal(slotsAfterExtend[1].slot_start, futureSlot1Iso);
    assert.equal(slotsAfterExtend[2].slot_start, futureSlot2Iso);

    // 3. Shortens in-progress booking to end immediately (only past slot remains)
    const shortenRes = await callWorker(env, ctx, 'PUT', `/api/bookings/${bookingId}`, {
      slotStarts: [pastSlotStartIso],
      revision: 1,
      machineId: 1,
    }, initData);
    assert.equal(shortenRes.status, 200);
    assert.equal(shortenRes.data.ok, true);
    assert.equal(shortenRes.data.booking.end_utc, new Date(currentSlotStartMs + MS).toISOString());

    const slotsAfterShorten = db.prepare('SELECT slot_start FROM booking_slots WHERE booking_id = ?').all(bookingId);
    assert.equal(slotsAfterShorten.length, 1);
    assert.equal(slotsAfterShorten[0].slot_start, pastSlotStartIso);
  });

  it('editing future booking correctly updates machineId and slots', async () => {
    const { db, env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1004, first_name: 'Елена', username: 'elena_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Елена', room: '115' }, initData);

    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let tomorrow = addDays(today, 2);
    if (tomorrow.endsWith('-01')) tomorrow = addDays(today, 3); // skip service day
    const tomorrowMidnightMs = midnightUtc(tomorrow);
    const MS = CONFIG.SLOT_MINUTES * 60_000;

    const initialSlots = [
      new Date(tomorrowMidnightMs + 10 * MS).toISOString(),
      new Date(tomorrowMidnightMs + 11 * MS).toISOString(),
    ];

    // Book on machine 1
    const bookRes = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: initialSlots }, initData);
    assert.equal(bookRes.status, 200);
    const bookingId = bookRes.data.booking.id;

    // Edit to machine 2 with new slots
    const newSlots = [
      new Date(tomorrowMidnightMs + 14 * MS).toISOString(),
      new Date(tomorrowMidnightMs + 15 * MS).toISOString(),
    ];
    const editRes = await callWorker(env, ctx, 'PUT', `/api/bookings/${bookingId}`, {
      slotStarts: newSlots,
      revision: 0,
      machineId: 2,
    }, initData);
    assert.equal(editRes.status, 200);
    assert.equal(editRes.data.ok, true);
    assert.equal(editRes.data.booking.machine_id, 2);

    // Verify DB
    const slotsInDb = db.prepare('SELECT machine_id, slot_start FROM booking_slots WHERE booking_id = ?').all(bookingId);
    assert.equal(slotsInDb.length, 2);
    assert.equal(slotsInDb[0].machine_id, 2);
    assert.equal(slotsInDb[1].machine_id, 2);
  });

  it('autoPruneOldData prunes entries older than 7 days without revision_claims table error', async () => {
    const { db, env, ctx } = createTestEnv();
    const oldCutoffMs = Date.now() - 10 * 24 * 3600 * 1000;
    const oldStartIso = new Date(oldCutoffMs).toISOString();
    const oldEndIso = new Date(oldCutoffMs + 3600 * 1000).toISOString();

    db.prepare("INSERT INTO users (telegram_id, first_name, display_name, room, created_at, updated_at) VALUES (999, 'Old', 'Old', '101', ?, ?)")
      .run(oldStartIso, oldStartIso);
    db.prepare("INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES ('old-b', 999, 1, ?, ?, 0, ?)")
      .run(oldStartIso, oldEndIso, oldStartIso);
    db.prepare("INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (1, ?, 'old-b')")
      .run(oldStartIso);
    db.prepare("INSERT INTO booking_revision_claims (booking_id, revision) VALUES ('old-b', 0)")
      .run();

    // Trigger scheduled handler
    await worker.scheduled({}, env, ctx);

    // Verify old booking, slots, and revision claims are pruned
    const b = db.prepare("SELECT * FROM bookings WHERE id = 'old-b'").get();
    assert.equal(b, undefined);
    const slots = db.prepare("SELECT * FROM booking_slots WHERE booking_id = 'old-b'").all();
    assert.equal(slots.length, 0);
    const claims = db.prepare("SELECT * FROM booking_revision_claims WHERE booking_id = 'old-b'").all();
    assert.equal(claims.length, 0);
  });

  it('merges via PUT into adjacent future booking, merges <=8 cross-midnight, and never merges with past bookings', async () => {
    const { db, env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1005, first_name: 'Пётр', username: 'petr_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Пётр', room: '210' }, initData);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let day = addDays(today, 3);
    if (day.endsWith('-01') || addDays(day, 1).endsWith('-01')) day = addDays(today, 5);
    const midnight = midnightUtc(day);
    const slotAt = idx => new Date(midnight + idx * MS).toISOString();

    // 1) Past booking (ended 1h ago) touching a new future booking must NOT merge
    const pastEndMs = Math.floor(Date.now() / MS) * MS;
    const pastStartIso = new Date(pastEndMs - 2 * MS).toISOString();
    const pastEndIso = new Date(pastEndMs).toISOString();
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, 1, ?, ?, 0, ?)')
      .run('past-b', 1005, pastStartIso, pastEndIso, pastStartIso);
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (1, ?, ?)')
      .run(pastStartIso, 'past-b');
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (1, ?, ?)')
      .run(new Date(pastEndMs - MS).toISOString(), 'past-b');

    const afterPastRes = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1,
      slotStarts: [pastEndIso],
    }, initData);
    // If current slot is on a service day, skip this sub-assertion; otherwise it must not merge with past-b
    if (!isServiceSlot(pastEndMs)) {
      assert.equal(afterPastRes.status, 200);
      assert.equal(afterPastRes.data.merged, false);
      assert.notEqual(afterPastRes.data.booking.id, 'past-b');
    }

    // 2) Two separate future bookings (10:00 and 12:00), move 12:00 to 10:30 via PUT -> merges into first
    const b1 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [slotAt(20)] }, initData);
    const b2 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [slotAt(24)] }, initData);
    assert.equal(b1.status, 200);
    assert.equal(b2.status, 200);
    const putRes = await callWorker(env, ctx, 'PUT', `/api/bookings/${b2.data.booking.id}`, {
      slotStarts: [slotAt(21)],
      revision: 0,
      machineId: 1,
    }, initData);
    assert.equal(putRes.status, 200);
    assert.equal(putRes.data.merged, true);
    assert.equal(putRes.data.booking.start_utc, slotAt(20));
    assert.equal(putRes.data.booking.end_utc, slotAt(22));
    const oldStillExists = db.prepare('SELECT id FROM bookings WHERE id = ?').get(b1.data.booking.id);
    assert.equal(oldStillExists, undefined);

    // 3) Cross-midnight 23:30–00:00 + 00:00–01:00 (total 3 <= 8) merges into one booking
    const cm1 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [slotAt(47)] }, initData);
    const cm2 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [slotAt(48), slotAt(49)] }, initData);
    assert.equal(cm1.status, 200);
    assert.equal(cm2.status, 200);
    assert.equal(cm2.data.merged, true);
    assert.equal(cm2.data.booking.id, cm1.data.booking.id);
    assert.equal(cm2.data.booking.start_utc, slotAt(47));
    assert.equal(cm2.data.booking.end_utc, slotAt(50));
  });

  it('supports 00:00–04:00 tax-free night slots without reducing 4h daytime quota', async () => {
    const { env, ctx } = createTestEnv();
    const initData = await makeInitData({ id: 1006, first_name: 'Света', username: 'sveta_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Света', room: '312' }, initData);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let day1 = addDays(today, 2);
    if (day1.endsWith('-01') || addDays(day1, 1).endsWith('-01')) day1 = addDays(today, 4);
    const day2 = addDays(day1, 1);
    const m1 = midnightUtc(day1);
    const m2 = midnightUtc(day2);

    // Day 1: 20:00–00:00 (8 daytime slots)
    const eveSlots = Array.from({ length: 8 }, (_, i) => new Date(m1 + (40 + i) * MS).toISOString());
    const r1 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: eveSlots }, initData);
    assert.equal(r1.status, 200);

    // Day 2: 00:00–04:00 (8 tax-free slots) + 14:00–18:00 (8 daytime slots) -> 8h total on Day 2!
    const nightSlots = Array.from({ length: 8 }, (_, i) => new Date(m2 + i * MS).toISOString());
    const r2 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: nightSlots }, initData);
    assert.equal(r2.status, 200);

    const daySlots = Array.from({ length: 8 }, (_, i) => new Date(m2 + (28 + i) * MS).toISOString());
    const r3 = await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: daySlots }, initData);
    assert.equal(r3.status, 200);

    // 9th daytime slot on Day 2 (18:00–18:30) MUST fail with daily limit!
    const extraDay = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1,
      slotStarts: [new Date(m2 + 36 * MS).toISOString()],
    }, initData);
    assert.equal(extraDay.status, 400);
    assert.match(extraDay.data.error, /Лимит/);
  });

  it('hot slots: opt-in checkbox, anonymous cron broadcast, stale cancellation, 403/429 handling, and cooldown', async () => {
    const { db, env, ctx } = createTestEnv();
    const authorInit = await makeInitData({ id: 2001, first_name: 'Автор', username: 'author_secret' });
    const sub1Init = await makeInitData({ id: 2002, first_name: 'Подписчик1', username: 'sub1' });
    const sub2Init = await makeInitData({ id: 2003, first_name: 'Подписчик2', username: 'sub2' });
    const blockedInit = await makeInitData({ id: 2004, first_name: 'Заблочил', username: 'blocked' });

    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Автор Секретный', room: '501' }, authorInit);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Подписчик1', room: '102' }, sub1Init);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Подписчик2', room: '103' }, sub2Init);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Заблочил', room: '104' }, blockedInit);

    // Enable hot_slots for sub1, sub2, blocked, and author (author must still NOT receive own event)
    for (const init of [authorInit, sub1Init, sub2Init, blockedInit]) {
      const p = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: true }, init);
      assert.equal(p.status, 200);
      assert.equal(p.data.hotSlots, true);
    }

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    let baseStartMs = Math.ceil((Date.now() + 2 * 3600_000) / MS) * MS;
    if (isServiceSlot(baseStartMs) || isServiceSlot(baseStartMs + 3 * MS)) {
      baseStartMs += 24 * 3600_000;
    }
    const slot = idx => new Date(baseStartMs + idx * MS).toISOString();

    // 1) Cancel WITHOUT notifyHotSlot -> no hot_slot_events
    const bNoNotify = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [slot(0), slot(1)],
    }, authorInit);
    const delNoNotify = await callWorker(env, ctx, 'DELETE', `/api/bookings/${bNoNotify.data.booking.id}`, {
      revision: 0, notifyHotSlot: false,
    }, authorInit);
    assert.equal(delNoNotify.status, 200);
    assert.equal(delNoNotify.data.hotSlotQueued, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hot_slot_events').get().c, 0);

    // 2) Cancel WITH notifyHotSlot: true -> queues event; cron sends anonymously and handles 403/429
    const bNotify = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [slot(0), slot(1), slot(2)],
    }, authorInit);
    const delNotify = await callWorker(env, ctx, 'DELETE', `/api/bookings/${bNotify.data.booking.id}`, {
      revision: 0, notifyHotSlot: true,
    }, authorInit);
    assert.equal(delNotify.status, 200);
    assert.equal(delNotify.data.hotSlotQueued, true);

    const sentPayloads = [];
    let sub2RateLimitedOnce = false;
    const mockTgApi = async (token, method, payload) => {
      if (payload.chat_id === 2004) {
        throw Object.assign(new Error('Forbidden'), { tgCode: 403 });
      }
      if (payload.chat_id === 2003 && !sub2RateLimitedOnce) {
        sub2RateLimitedOnce = true;
        throw Object.assign(new Error('Too Many Requests'), { tgCode: 429, retryAfter: 30 });
      }
      sentPayloads.push(payload);
      return { ok: true, result: { message_id: sentPayloads.length } };
    };

    // Before 2-minute delay elapses, cron must NOT send anything yet
    await sendNotifications(env, mockTgApi, Date.now() + 60_000);
    assert.equal(sentPayloads.length, 0);

    // After 2-minute delay elapses: sub1 gets message with deep-link URL (NO 1-tap callback_data);
    // author (2001) never gets one; blocked (2004) marked failed; sub2 (2003) queued for retry
    const tAfterDelay = Date.now() + 125_000;
    await sendNotifications(env, mockTgApi, tAfterDelay);

    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].chat_id, 2002);
    assert.equal(sentPayloads[0].disable_notification, isQuietHours(tAfterDelay));
    const hotBtn = sentPayloads[0].reply_markup?.inline_keyboard?.[0]?.[0];
    assert.ok(hotBtn?.web_app?.url);
    assert.match(hotBtn.web_app.url, /\?date=.*slot=/);
    assert.equal(hotBtn?.callback_data, undefined);
    assert.doesNotMatch(sentPayloads[0].text, /Автор|author_secret|501/);
    assert.match(sentPayloads[0].text, /3 этаж/);

    const evRow = db.prepare('SELECT * FROM hot_slot_events').get();
    assert.equal(evRow.status, 'pending'); // sub2 still pending retry
    assert.equal(db.prepare("SELECT status FROM hot_slot_deliveries WHERE user_id = 2004").get().status, 'failed');
    assert.equal(db.prepare("SELECT status FROM hot_slot_deliveries WHERE user_id = 2002").get().status, 'sent');

    // Make sub2 retry ready and run cron again -> sub2 receives, blocked & sub1 are not re-sent, event closes
    db.prepare('UPDATE hot_slot_deliveries SET next_attempt_at = 1 WHERE user_id = 2003').run();
    await sendNotifications(env, mockTgApi, tAfterDelay + 5_000);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1].chat_id, 2003);
    assert.equal(db.prepare('SELECT status FROM hot_slot_events WHERE id = ?').get(evRow.id).status, 'done');

    // 3) Author cooldown blocks immediate second hot-slot event within 15 min
    const bCooldown = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [slot(4), slot(5)],
    }, authorInit);
    const delCooldown = await callWorker(env, ctx, 'DELETE', `/api/bookings/${bCooldown.data.booking.id}`, {
      revision: 0, notifyHotSlot: true,
    }, authorInit);
    assert.equal(delCooldown.status, 200);
    assert.equal(delCooldown.data.hotSlotQueued, false);

    // 4) Stale event cancelled automatically if another user takes the slots before 2-min cron delay fires
    const author2Init = await makeInitData({ id: 2005, first_name: 'Автор2', username: 'author2' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Автор2', room: '105' }, author2Init);
    const bStale = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [slot(6), slot(7)],
    }, author2Init);
    const delStale = await callWorker(env, ctx, 'DELETE', `/api/bookings/${bStale.data.booking.id}`, {
      revision: 0, notifyHotSlot: true,
    }, author2Init);
    assert.equal(delStale.data.hotSlotQueued, true);

    // Someone immediately books slot(6) during the 2-minute delay -> only 30 min left (< 1h)
    await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [slot(6)] }, sub1Init);
    const beforeCount = sentPayloads.length;
    await sendNotifications(env, mockTgApi, tAfterDelay + 10_000);
    assert.equal(sentPayloads.length, beforeCount);
    const staleEv = db.prepare("SELECT status FROM hot_slot_events WHERE created_by = 2005").get();
    assert.equal(staleEv.status, 'cancelled');
  });

  it('availability search respects hour ranges (default 08:00–23:00), avoids night false-positives, and dedups with hot slots', async () => {
    const { db, env, ctx } = createTestEnv();
    const userA = await makeInitData({ id: 3001, first_name: 'Алекс', username: 'alex_w' });
    const userB = await makeInitData({ id: 3002, first_name: 'Борис', username: 'boris_w' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Алекс', room: '201' }, userA);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Борис', room: '202' }, userB);
    await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: true }, userA);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let targetDate = addDays(today, 1);
    if (targetDate.endsWith('-01')) targetDate = addDays(today, 2);
    const m = midnightUtc(targetDate);

    // Book entire daytime 08:00–23:00 on machine 1 & 2, leaving night 00:00–08:00 free
    const daytimeSlots = Array.from({ length: 30 }, (_, i) => new Date(m + (16 + i) * MS).toISOString());
    for (const mid of [1, 2]) {
      for (let chunk = 0; chunk < daytimeSlots.length; chunk += 8) {
        const uid = 4000 + mid * 10 + chunk;
        db.prepare("INSERT INTO users (telegram_id, first_name, display_name, room, created_at, updated_at) VALUES (?, 'U', 'U', '101', ?, ?)")
          .run(uid, new Date().toISOString(), new Date().toISOString());
        const slice = daytimeSlots.slice(chunk, chunk + 8);
        const bid = `fill-${mid}-${chunk}`;
        db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
          .run(bid, uid, mid, slice[0], new Date(Date.parse(slice[slice.length - 1]) + MS).toISOString(), new Date().toISOString());
        for (const s of slice) {
          db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)').run(mid, s, bid);
        }
      }
    }

    // Default 08:00–23:00 search must return NO windows (must NOT return 02:00–06:00 night!)
    const dayAvail = await callWorker(
      env, ctx, 'GET', `/api/availability?date=${targetDate}&slots=4&machineId=1`, null, userA
    );
    assert.equal(dayAvail.status, 200);
    assert.equal(dayAvail.data.window, null);
    assert.equal(dayAvail.data.windows.length, 0);

    // Night 00:00–04:00 search explicitly finds the 2 non-overlapping 2h windows (00–02 and 02–04)
    const nightAvail = await callWorker(
      env, ctx, 'GET', `/api/availability?date=${targetDate}&slots=4&machineId=1&fromHour=0&toHour=4`, null, userA
    );
    assert.equal(nightAvail.status, 200);
    assert.equal(nightAvail.data.windows.length, 2);

    // Save watch on 08:00–23:00 (currently full -> saved)
    const saveWatch = await callWorker(env, ctx, 'POST', '/api/availability', {
      date: targetDate, machineId: 1, slotsCount: 4, fromHour: 8, toHour: 23,
    }, userA);
    assert.equal(saveWatch.status, 200);
    assert.equal(saveWatch.data.alreadyAvailable, false);

    // Verify /api/preferences exposes both camelCase and snake_case fields
    const prefs = await callWorker(env, ctx, 'GET', '/api/preferences', null, userA);
    assert.equal(prefs.data.hotSlots, true);
    assert.equal(prefs.data.watch.fromHour, 8);
    assert.equal(prefs.data.watch.toHour, 23);
    assert.equal(prefs.data.watch.startUtc, prefs.data.watch.start_utc);

    // Cancel one daytime 2h block (12:00–14:00) on machine 1 with notifyHotSlot: true
    // userA has BOTH active watch AND hot_slots=1 -> must receive ONLY 1 message (the personal watch)!
    const b12 = db.prepare('SELECT id FROM bookings WHERE machine_id = 1 AND start_utc = ?')
      .get(new Date(m + 24 * MS).toISOString());
    db.prepare('DELETE FROM booking_slots WHERE booking_id = ?').run(b12.id);
    db.prepare('DELETE FROM bookings WHERE id = ?').run(b12.id);
    const evId = crypto.randomUUID();
    db.prepare(`INSERT INTO hot_slot_events (id, machine_id, start_utc, end_utc, created_by, origin, created_at, expires_at, status)
      VALUES (?, 1, ?, ?, 3002, 'https://example.workers.dev', ?, ?, 'pending')`)
      .run(evId, new Date(m + 24 * MS).toISOString(), new Date(m + 28 * MS).toISOString(),
        Math.floor(Date.now() / 1000), new Date(m + 28 * MS).toISOString());

    const baseMs = Date.now();
    const sent = [];
    // T0: watch spots freed block & starts 5-minute stability timer (no hot-slot yet due to 2-min delay)
    await sendNotifications(env, async (_t, _m, payload) => {
      sent.push(payload);
      return { ok: true, result: { message_id: sent.length } };
    }, baseMs);
    assert.equal(sent.length, 0);

    // T0 + 310s (> 5m): personal watch notifies userA (with 1-tap button), hot slot dedups userA as 'skipped'!
    await sendNotifications(env, async (_t, _m, payload) => {
      sent.push(payload);
      return { ok: true, result: { message_id: sent.length } };
    }, baseMs + 310_000);

    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Появилось свободное время/);
    assert.match(sent[0].reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || '', /^wb:/);
    assert.equal(db.prepare('SELECT status FROM hot_slot_deliveries WHERE event_id = ? AND user_id = 3001').get(evId).status, 'skipped');

    // Saving a watch when window is ALREADY free returns alreadyAvailable: true without inserting watch
    const alreadyRes = await callWorker(env, ctx, 'POST', '/api/availability', {
      date: targetDate, machineId: 1, slotsCount: 4, fromHour: 8, toHour: 23,
    }, userB);
    assert.equal(alreadyRes.status, 200);
    assert.equal(alreadyRes.data.alreadyAvailable, true);
    assert.ok(alreadyRes.data.windows.length >= 1);
  });

  it('POST /api/patch-note-seen persists seen_patch_version and returns it from GET /api/me', async () => {
    const { env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3010, first_name: 'Нина', username: 'nina_dorm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Нина', room: '215' }, userInit);

    const meBefore = await callWorker(env, ctx, 'GET', '/api/me', null, userInit);
    assert.equal(meBefore.status, 200);
    assert.equal(meBefore.data.user.seen_patch_version, null);

    const markRes = await callWorker(env, ctx, 'POST', '/api/patch-note-seen', { version: '2026-11-28-v1.2' }, userInit);
    assert.equal(markRes.status, 200);
    assert.equal(markRes.data.seenPatchVersion, '2026-11-28-v1.2');

    const meAfter = await callWorker(env, ctx, 'GET', '/api/me', null, userInit);
    assert.equal(meAfter.data.user.seen_patch_version, '2026-11-28-v1.2');
  });

  it('smart watch enforces 5-min continuous delay, resets on mutation, persists across notifies without duplicates, and works without hot_slots', async () => {
    const { db, env, ctx } = createTestEnv();
    const watcherInit = await makeInitData({ id: 3101, first_name: 'Ольга', username: 'olga_w' });
    const otherInit = await makeInitData({ id: 3102, first_name: 'Пётр', username: 'petr_w' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Ольга', room: '211' }, watcherInit);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Пётр', room: '212' }, otherInit);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let targetDate = addDays(today, 2);
    if (targetDate.endsWith('-01')) targetDate = addDays(today, 3);
    const m = midnightUtc(targetDate);

    // Fill 08:00–23:00 on machine 1 across a multi-day range using targetDate + adjacent days within 3d horizon
    const fillerUid = 3999;
    db.prepare("INSERT INTO users (telegram_id, first_name, display_name, room, created_at, updated_at) VALUES (?, 'Fill', 'Fill', '101', ?, ?)")
      .run(fillerUid, new Date().toISOString(), new Date().toISOString());
    for (let offset = 0; offset < 3; offset++) {
      const d = addDays(today, offset);
      if (d.endsWith('-01')) continue;
      const dm = midnightUtc(d);
      for (let slotIdx = 16; slotIdx < 46; slotIdx += 6) {
        const len = Math.min(6, 46 - slotIdx);
        const bid = `wfill-${offset}-${slotIdx}`;
        const s0 = new Date(dm + slotIdx * MS).toISOString();
        const sEnd = new Date(dm + (slotIdx + len) * MS).toISOString();
        db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, 1, ?, ?, 0, ?)')
          .run(bid, fillerUid, s0, sEnd, new Date().toISOString());
        for (let k = 0; k < len; k++) {
          db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (1, ?, ?)')
            .run(new Date(dm + (slotIdx + k) * MS).toISOString(), bid);
        }
      }
    }

    // Watcher has hot_slots = 0, saves 3-day 2h watch (10:00–23:00 covered in 08–23)
    const saveRes = await callWorker(env, ctx, 'POST', '/api/availability', {
      machineId: 1, slotsCount: 4, horizonDays: 3, daysMask: 127, fromHour: 8, toHour: 23,
    }, watcherInit);
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.data.alreadyAvailable, false);
    assert.ok(saveRes.data.watch);

    // Clear 11:00–13:00 (slots 22..25) WITHOUT notifyHotSlot -> personal watch still triggers!
    const bBlock = db.prepare('SELECT id FROM bookings WHERE machine_id = 1 AND start_utc = ?')
      .get(new Date(m + 22 * MS).toISOString());
    db.prepare('DELETE FROM booking_slots WHERE booking_id = ?').run(bBlock.id);
    db.prepare('DELETE FROM bookings WHERE id = ?').run(bBlock.id);

    const sent = [];
    const mockTg = async (_t, _m, payload) => {
      sent.push(payload);
      return { ok: true, result: { message_id: sent.length } };
    };

    const t0 = Date.now();
    await sendNotifications(env, mockTg, t0);
    assert.equal(sent.length, 0);
    let wRow = db.prepare('SELECT * FROM availability_watches WHERE user_id = 3101').get();
    assert.equal(wRow.pending_start_utc, new Date(m + 22 * MS).toISOString());
    assert.equal(wRow.pending_since, Math.floor(t0 / 1000));

    // At T0 + 4m, another user touches slot 23 (book + immediate delete) -> pending_since MUST reset!
    const pokeRes = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [new Date(m + 23 * MS).toISOString()],
    }, otherInit);
    assert.equal(pokeRes.status, 200);
    wRow = db.prepare('SELECT * FROM availability_watches WHERE user_id = 3101').get();
    assert.equal(wRow.pending_since, null);

    const delPoke = await callWorker(env, ctx, 'DELETE', `/api/bookings/${pokeRes.data.booking.id}`, {
      revision: 0, notifyHotSlot: false,
    }, otherInit);
    assert.equal(delPoke.status, 200);

    // At T0 + 4m10s: re-arms pending_since; at T0 + 6m: < 5m since re-arm so STILL 0 sends!
    await sendNotifications(env, mockTg, t0 + 250_000);
    assert.equal(sent.length, 0);
    await sendNotifications(env, mockTg, t0 + 360_000);
    assert.equal(sent.length, 0);

    // At T0 + 9m20s (>= 5m since T0 + 4m10s): fires 1st watch notification with wb:<token> + watch PERSISTS!
    await sendNotifications(env, mockTg, t0 + 560_000);
    assert.equal(sent.length, 1);
    assert.match(sent[0].reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || '', /^wb:/);
    wRow = db.prepare('SELECT * FROM availability_watches WHERE user_id = 3101').get();
    assert.ok(wRow, 'watch must remain active after sending notification');
    assert.ok(wRow.last_notified_at);

    // At T0 + 26m (after 15m cooldown) with ONLY the same window still open: NO duplicate alert!
    await sendNotifications(env, mockTg, t0 + 1_560_000);
    assert.equal(sent.length, 1);

    // Open a NEW window (14:00–16:00, slots 28..31) -> after 5m continuous stability, alerts for the NEW window!
    const bBlock2 = db.prepare('SELECT id FROM bookings WHERE machine_id = 1 AND start_utc = ?')
      .get(new Date(m + 28 * MS).toISOString());
    db.prepare('DELETE FROM booking_slots WHERE booking_id = ?').run(bBlock2.id);
    db.prepare('DELETE FROM bookings WHERE id = ?').run(bBlock2.id);

    await sendNotifications(env, mockTg, t0 + 1_600_000);
    assert.equal(sent.length, 1);
    await sendNotifications(env, mockTg, t0 + 1_910_000);
    assert.equal(sent.length, 2);
    assert.notEqual(
      sent[1].reply_markup.inline_keyboard[0][0].callback_data,
      sent[0].reply_markup.inline_keyboard[0][0].callback_data,
    );
  });

  it('/webhook callback_query (wb:<token>) validates owner/chat, books 1-tap, handles idempotency, and keeps watch on 409 conflict', async () => {
    const { db, env, ctx } = createTestEnv();
    const ownerInit = await makeInitData({ id: 3201, first_name: 'Игорь', username: 'igor_cb' });
    const thiefInit = await makeInitData({ id: 3202, first_name: 'Вор', username: 'thief_cb' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Игорь', room: '301' }, ownerInit);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Вор', room: '302' }, thiefInit);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let targetDate = addDays(today, 2);
    if (targetDate.endsWith('-01')) targetDate = addDays(today, 3);
    const m = midnightUtc(targetDate);

    // Seed an active watch + 2 pending offers
    const watchVer = new Date().toISOString();
    const dayBounds = searchBounds(targetDate, 8, 23);
    db.prepare(
      `INSERT INTO availability_watches (user_id, machine_id, start_utc, end_utc, slots_count, created_at, days_mask, from_hour, to_hour, horizon_days)
       VALUES (3201, 1, ?, ?, 4, ?, 127, 8, 23, 3)`
    ).run(dayBounds.from, dayBounds.to, watchVer);

    const s1 = new Date(m + 20 * MS).toISOString();
    const e1 = new Date(m + 24 * MS).toISOString();
    const s2 = new Date(m + 30 * MS).toISOString();
    const e2 = new Date(m + 34 * MS).toISOString();
    const nowSec = Math.floor(Date.now() / 1000);
    db.prepare(
      `INSERT INTO watch_offers (token, user_id, machine_id, start_utc, end_utc, watch_version, booking_id, created_at, expires_at)
       VALUES ('tok1', 3201, 1, ?, ?, ?, NULL, ?, ?), ('tok2', 3201, 1, ?, ?, ?, NULL, ?, ?)`
    ).run(s1, e1, watchVer, nowSec, nowSec + 7200, s2, e2, watchVer, nowSec, nowSec + 7200);

    const tgCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const method = String(url).split('/').pop();
      tgCalls.push({ method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const postWebhook = async (update) => {
      const req = new Request('https://example.workers.dev/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': env.TELEGRAM_WEBHOOK_SECRET,
        },
        body: JSON.stringify(update),
      });
      return worker.fetch(req, env, ctx);
    };

    try {
      // 1) Group chat rejected
      const groupRes = await postWebhook({
        callback_query: { id: 'cq0', from: { id: 3201 }, data: 'wb:tok1', message: { chat: { id: -100, type: 'group' }, message_id: 1 } },
      });
      assert.equal(groupRes.status, 200);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM bookings WHERE user_id = 3201').get().cnt, 0);

      // 2) Wrong user rejected
      await postWebhook({
        callback_query: { id: 'cq1', from: { id: 3202 }, data: 'wb:tok1', message: { chat: { id: 3202, type: 'private' }, message_id: 2 } },
      });
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM bookings WHERE user_id = 3201').get().cnt, 0);
      assert.match(tgCalls[tgCalls.length - 1].body.text, /недоступно/i);

      // 3) Conflict on tok2 leaves watch ACTIVE and strips ⚡ button
      await callWorker(env, ctx, 'POST', '/api/book', { machineId: 1, slotStarts: [s2] }, thiefInit);
      await postWebhook({
        callback_query: { id: 'cq2', from: { id: 3201 }, data: 'wb:tok2', message: { chat: { id: 3201, type: 'private' }, message_id: 3 } },
      });
      assert.ok(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3201').get(), 'watch stays active on conflict');
      const cq2Ans = tgCalls.find(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cq2');
      assert.match(cq2Ans.body.text, /только что заняли/);
      const cq2Markup = tgCalls.find(c => c.method === 'editMessageReplyMarkup' && c.body.message_id === 3);
      assert.ok(cq2Markup);
      assert.equal(cq2Markup.body.reply_markup.inline_keyboard[0][0].callback_data, undefined);

      // 4) Valid 1-tap booking on tok1 succeeds, records booking_id, closes watch, edits message
      await postWebhook({
        callback_query: { id: 'cq3', from: { id: 3201 }, data: 'wb:tok1', message: { chat: { id: 3201, type: 'private' }, message_id: 4 } },
      });
      const bookings = db.prepare('SELECT * FROM bookings WHERE user_id = 3201').all();
      assert.equal(bookings.length, 1);
      assert.equal(db.prepare("SELECT booking_id FROM watch_offers WHERE token = 'tok1'").get().booking_id, bookings[0].id);
      assert.equal(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3201').get(), undefined);
      const cq3Edit = tgCalls.find(c => c.method === 'editMessageText' && c.body.message_id === 4);
      assert.match(cq3Edit.body.text, /Запись оформлена/);

      // 5) Re-clicking tok1 after user creates a NEW watch does not double-book or close the new watch
      await callWorker(env, ctx, 'POST', '/api/availability', {
        machineId: 1, slotsCount: 4, horizonDays: 3, daysMask: 127, fromHour: 18, toHour: 23, forceWatch: true,
      }, ownerInit);
      await postWebhook({
        callback_query: { id: 'cq4', from: { id: 3201 }, data: 'wb:tok1', message: { chat: { id: 3201, type: 'private' }, message_id: 4 } },
      });
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM bookings WHERE user_id = 3201').get().cnt, 1);
      assert.ok(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3201').get(), 'newer watch untouched');
      const cq4Ans = tgCalls.find(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cq4');
      assert.match(cq4Ans.body.text, /уже оформлена/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('POST /api/book auto-closes matching active watch and /api/availability supports multi-day forceWatch', async () => {
    const { db, env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3301, first_name: 'Катя', username: 'katya_auto' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Катя', room: '405' }, userInit);

    // Without forceWatch when slots are open -> returns alreadyAvailable without saving
    const checkOnly = await callWorker(env, ctx, 'POST', '/api/availability', {
      machineId: 1, slotsCount: 4, horizonDays: 3, daysMask: 127, fromHour: 18, toHour: 23,
    }, userInit);
    assert.equal(checkOnly.status, 200);
    assert.equal(checkOnly.data.alreadyAvailable, true);
    assert.equal(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3301').get(), undefined);

    // With forceWatch: true -> saves multi-day watch
    const forced = await callWorker(env, ctx, 'POST', '/api/availability', {
      machineId: 1, slotsCount: 4, horizonDays: 3, daysMask: 127, fromHour: 18, toHour: 23, forceWatch: true,
    }, userInit);
    assert.equal(forced.status, 200);
    assert.ok(forced.data.watch);

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let targetDate = addDays(today, 2);
    if (targetDate.endsWith('-01')) targetDate = addDays(today, 3);
    const m = midnightUtc(targetDate);

    // Non-matching morning 1-slot booking -> watch stays active
    const nonMatch = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: [new Date(m + 20 * MS).toISOString()],
    }, userInit);
    assert.equal(nonMatch.status, 200);
    assert.equal(nonMatch.data.watchClosed, false);
    assert.ok(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3301').get());

    // Matching evening 2h booking (18:00–20:00 = slots 36..39) -> watchClosed atomically
    const matchSlots = [36, 37, 38, 39].map(i => new Date(m + i * MS).toISOString());
    const matchRes = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 1, slotStarts: matchSlots,
    }, userInit);
    assert.equal(matchRes.status, 200);
    assert.equal(matchRes.data.watchClosed, true);
    assert.equal(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3301').get(), undefined);
  });

  it('delivers booking start/end reminders once when reminders = 1', async () => {
    const { db, env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3401, first_name: 'Анна', username: 'anna_rem' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Анна', room: '502' }, userInit);
    await callWorker(env, ctx, 'PATCH', '/api/preferences', { reminders: true }, userInit);

    const nowMs = Date.now();
    const startUtc = new Date(nowMs + 5 * 60_000).toISOString();
    const endUtc = new Date(nowMs + 65 * 60_000).toISOString();
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, 3401, 1, ?, ?, 0, ?)')
      .run('rem-b1', startUtc, endUtc, new Date(nowMs).toISOString());

    const sent = [];
    const tg = async (_t, _m, p) => { sent.push(p); return { ok: true, result: { message_id: sent.length } }; };
    await sendNotifications(env, tg, nowMs);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Скоро стирка/);
    assert.match(sent[0].text, /3 этаж/);

    // Duplicate tick does not re-send start reminder
    await sendNotifications(env, tg, nowMs + 60_000);
    assert.equal(sent.length, 1);

    // 5 minutes before end -> sends ending reminder once
    await sendNotifications(env, tg, nowMs + 60 * 60_000);
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /заканчивается/);
    assert.match(sent[1].text, /3 этаж/);
  });

  it('POST /api/bug-report validates, stores sanitized context in D1, enforces cooldown, and forwards when ADMIN_TELEGRAM_ID is set', async () => {
    const { db, env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3501, first_name: 'Макс', username: 'max_bug' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Макс', room: '205' }, userInit);

    const shortRes = await callWorker(env, ctx, 'POST', '/api/bug-report', {
      category: 'bug',
      message: 'ой',
    }, userInit);
    assert.equal(shortRes.status, 400);

    const badCatRes = await callWorker(env, ctx, 'POST', '/api/bug-report', {
      category: 'spam',
      message: 'Не работает кнопка выбора времени',
    }, userInit);
    assert.equal(badCatRes.status, 400);

    env.ADMIN_TELEGRAM_ID = '999000111';
    const tgSent = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      tgSent.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const okRes = await callWorker(env, ctx, 'POST', '/api/bug-report', {
        category: 'bug',
        message: 'При выборе 23:00 кнопка иногда не нажимается',
        context: {
          appVersion: '2026-11-28-v1.3',
          screen: 'schedule',
          selectedDate: '2026-11-29',
          selectedMachine: 1,
          secretFieldShouldDrop: 'top-secret',
          recentErrors: Array.from({ length: 12 }, (_, i) => ({
            t: '12:00:00',
            type: 'api',
            msg: `err-${i}`,
          })),
        },
      }, userInit);
      assert.equal(okRes.status, 200);
      assert.ok(okRes.data.id);

      const saved = db.prepare('SELECT * FROM bug_reports WHERE id = ?').get(okRes.data.id);
      assert.equal(saved.user_id, 3501);
      assert.equal(saved.category, 'bug');
      assert.equal(saved.status, 'open');
      const parsedCtx = JSON.parse(saved.context_json);
      assert.equal(parsedCtx.appVersion, '2026-11-28-v1.3');
      assert.equal(parsedCtx.secretFieldShouldDrop, undefined);
      assert.equal(parsedCtx.recentErrors.length, 10);
      assert.equal(parsedCtx.recentErrors[0].msg, 'err-2');

      assert.equal(tgSent.length, 1);
      assert.equal(tgSent[0].body.chat_id, 999000111);
      assert.match(tgSent[0].body.text, /Макс \(комн\. 205, @max_bug\)/);

      // Cooldown blocks immediate second report
      const cdRes = await callWorker(env, ctx, 'POST', '/api/bug-report', {
        category: 'idea',
        message: 'Ещё одна идея сразу следом',
      }, userInit);
      assert.equal(cdRes.status, 429);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('migrations/0007_two_machines.sql activates both floors on fresh and upgraded DBs without losing existing bookings', async () => {
    // 1) Fresh DB (0001–0007)
    const fresh = createTestEnv();
    const userInit = await makeInitData({ id: 3601, first_name: 'Кирилл', username: 'kirill_m' });
    const freshRes = await callWorker(fresh.env, fresh.ctx, 'GET', '/api/machines', null, userInit);
    assert.equal(freshRes.status, 200);
    assert.deepEqual(
      freshRes.data.machines.map(m => ({ id: m.id, name: m.name, active: m.active })),
      [
        { id: 1, name: '3 этаж', active: 1 },
        { id: 2, name: '5 этаж', active: 1 },
      ],
    );

    // 2) Upgraded DB (0001–0006 with an existing booking on machine 1 -> apply 0007 twice for idempotency)
    const db = new DatabaseSync(':memory:');
    for (const file of [
      '0001_init.sql', '0002_reliability.sql', '0003_features.sql',
      '0004_patch_note.sql', '0005_smart_watch.sql', '0006_bug_reports.sql',
    ]) {
      db.exec(fs.readFileSync(path.join(__dirname, '../../migrations', file), 'utf8'));
    }

    const nowIso = new Date().toISOString();
    const startUtc = new Date(Date.now() + 3600_000).toISOString();
    const endUtc = new Date(Date.now() + 5400_000).toISOString();
    db.prepare('INSERT INTO users (telegram_id, first_name, username, display_name, room, created_at, updated_at) VALUES (3601, ?, ?, ?, ?, ?, ?)')
      .run('Кирилл', 'kirill_m', 'Кирилл', '305', nowIso, nowIso);
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, 3601, 1, ?, ?, 0, ?)')
      .run('pre-0007-booking', startUtc, endUtc, nowIso);
    db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (1, ?, ?)')
      .run(startUtc, 'pre-0007-booking');

    const mig7 = fs.readFileSync(path.join(__dirname, '../../migrations/0007_two_machines.sql'), 'utf8');
    db.exec(mig7);
    db.exec(mig7); // idempotent re-run
    const mig8 = fs.readFileSync(path.join(__dirname, '../../migrations/0008_default_machine.sql'), 'utf8');
    db.exec(mig8);
    const mig9 = fs.readFileSync(path.join(__dirname, '../../migrations/0009_watch_any_machine.sql'), 'utf8');
    db.exec(mig9);
    const mig10 = fs.readFileSync(path.join(__dirname, '../../migrations/0010_hot_slot_machine_and_time_reports.sql'), 'utf8');
    db.exec(mig10);

    const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
    assert.ok(userCols.includes('default_machine_id'));
    const watchCols = db.prepare('PRAGMA table_info(availability_watches)').all().map(c => c.name);
    assert.ok(watchCols.includes('any_machine'));
    assert.ok(watchCols.includes('pending_machine_id'));

    class UpStmt {
      constructor(q, p = []) { this.q = q; this.p = p; }
      bind(...p) { return new UpStmt(this.q, p); }
      async first() { return db.prepare(this.q).get(...this.p); }
      async all() { return { results: db.prepare(this.q).all(...this.p) }; }
      async run() { return { meta: { changes: db.prepare(this.q).run(...this.p).changes } }; }
    }
    const upEnv = {
      DB: { prepare: q => new UpStmt(q) },
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: 'test_webhook_secret',
    };
    const upCtx = { waitUntil: p => p };

    const upMachines = await callWorker(upEnv, upCtx, 'GET', '/api/machines', null, userInit);
    assert.equal(upMachines.status, 200);
    assert.deepEqual(
      upMachines.data.machines.map(m => ({ id: m.id, name: m.name, active: m.active })),
      [
        { id: 1, name: '3 этаж', active: 1 },
        { id: 2, name: '5 этаж', active: 1 },
      ],
    );

    const myBookings = await callWorker(upEnv, upCtx, 'GET', '/api/my-bookings', null, userInit);
    assert.equal(myBookings.status, 200);
    assert.equal(myBookings.data.bookings.length, 1);
    assert.equal(myBookings.data.bookings[0].id, 'pre-0007-booking');
    assert.equal(myBookings.data.bookings[0].machine_name, '3 этаж');
  });

  it('machineGuides.js and GET /api/machines expose exact verified wash program catalogs', async () => {
    const { env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3602, first_name: 'Дарья', username: 'daria_g' });
    const res = await callWorker(env, ctx, 'GET', '/api/machines', null, userInit);
    assert.equal(res.status, 200);
    assert.equal(res.data.machines.length, 2);

    assert.equal(getMachineGuide(999), null);
    assert.deepEqual(res.data.machines[0].guide, MACHINE_GUIDES[1]);
    assert.deepEqual(res.data.machines[1].guide, MACHINE_GUIDES[2]);

    // Machine 1 (3 этаж): exactly 13 programs, all numeric durationMin, spin capped at 800
    const g1 = res.data.machines[0].guide;
    assert.equal(g1.floorLabel, '3 этаж');
    assert.equal(g1.maxSpinRpm, 800);
    assert.match(g1.subtitle, /800/);
    assert.match(g1.spinRecommendation, /600/);
    assert.match(g1.spinRecommendation, /800/);
    assert.equal(g1.programs.length, 13);
    assert.ok(g1.programs.every(p => typeof p.durationMin === 'number' && Number.isFinite(p.durationMin)));
    assert.ok(g1.programs.every(p => p.maxSpinRpm <= 800));

    // Machine 2 (5 этаж): calculator mode backed by Gorenje G200 SimpliCare dataset
    const g2 = res.data.machines[1].guide;
    assert.equal(g2.mode, 'calculator');
    assert.equal(g2.floorLabel, '5 этаж');
    assert.equal(g2.maxLoadKg, 9);
    assert.equal(g2.maxSpinRpm, 1000);
    assert.match(g2.subtitle, /Gorenje G200 SimpliCare/);
    assert.doesNotMatch(g2.subtitle, /1200/);
    assert.match(g2.spinRecommendation, /800/);
    assert.match(g2.spinRecommendation, /1000/);
    assert.doesNotMatch(g2.spinRecommendation, /1200/);
    assert.equal(g2.programs, undefined);
    assert.ok(g2.calculator);
    assert.equal(g2.calculator.machine.programsCount, 15);
    assert.equal(g2.calculator.programs.length, 15);
    assert.deepEqual(
      g2.calculator.programs.map(p => p.dialOrder),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    );
    assert.equal(g2.calculator.controls.touchButtonsLeftToRight.length, 7);
    assert.equal(g2.calculator.controls.buttonCombos.length, 2);
    assert.equal(g2.calculator.controls.displayIndicators.length, 6);
    assert.equal(g2.calculator.controls.detergentDrawerLeftToRight.length, 3);
    assert.equal(g1.durationSummaryNote, undefined);
  });

  it('GET/PATCH /api/preferences persists defaultMachineId, validates active machines, and handles demo user cleanly', async () => {
    const { db, env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3650, first_name: 'Тимур', username: 'timur_dm' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Тимур', room: '510' }, userInit);

    // Initial state: null
    const meBefore = await callWorker(env, ctx, 'GET', '/api/me', null, userInit);
    assert.equal(meBefore.status, 200);
    assert.equal(meBefore.data.user.default_machine_id, null);

    const prefBefore = await callWorker(env, ctx, 'GET', '/api/preferences', null, userInit);
    assert.equal(prefBefore.status, 200);
    assert.equal(prefBefore.data.defaultMachineId, null);

    // PATCH with only { defaultMachineId: 2 }
    const patchOk = await callWorker(env, ctx, 'PATCH', '/api/preferences', { defaultMachineId: 2 }, userInit);
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.data.defaultMachineId, 2);

    const meAfter = await callWorker(env, ctx, 'GET', '/api/me', null, userInit);
    assert.equal(meAfter.status, 200);
    assert.equal(meAfter.data.user.default_machine_id, 2);

    // Rejects invalid / non-existent machine ID
    const badId = await callWorker(env, ctx, 'PATCH', '/api/preferences', { defaultMachineId: 99 }, userInit);
    assert.equal(badId.status, 400);
    assert.match(badId.data.error, /доступную машину/);

    const zeroId = await callWorker(env, ctx, 'PATCH', '/api/preferences', { defaultMachineId: 0 }, userInit);
    assert.equal(zeroId.status, 400);

    // Rejects inactive machine ID
    db.exec('UPDATE machines SET active = 0 WHERE id = 2');
    const inactiveId = await callWorker(env, ctx, 'PATCH', '/api/preferences', { defaultMachineId: 2 }, userInit);
    assert.equal(inactiveId.status, 400);
    db.exec('UPDATE machines SET active = 1 WHERE id = 2');

    // Unauthenticated 'demo' initData is rejected by default (401) unless ALLOW_DEMO_READ === '1'
    const demoMeBlocked = await callWorker(env, ctx, 'GET', '/api/me', null, 'demo');
    assert.equal(demoMeBlocked.status, 401);

    const demoScheduleBlocked = await callWorker(env, ctx, 'GET', '/api/schedule?date=2026-12-09&machine_id=1', null, 'demo');
    assert.equal(demoScheduleBlocked.status, 401);

    // Opt-in demo user (123456789): GET /api/me & GET /api/preferences with ALLOW_DEMO_READ=1, and signed PATCH on standard env
    const demoEnv = { ...env, ALLOW_DEMO_READ: '1' };
    const demoMe = await callWorker(demoEnv, ctx, 'GET', '/api/me', null, 'demo');
    assert.equal(demoMe.status, 200);
    assert.equal(demoMe.data.user.default_machine_id, null);

    const demoPrefGet = await callWorker(demoEnv, ctx, 'GET', '/api/preferences', null, 'demo');
    assert.equal(demoPrefGet.status, 200);
    assert.equal(demoPrefGet.data.defaultMachineId, null);

    const signedDemoInit = await makeInitData({ id: 123456789, first_name: 'Демо' });
    const demoPrefPatch = await callWorker(env, ctx, 'PATCH', '/api/preferences', { defaultMachineId: 2 }, signedDemoInit);
    assert.equal(demoPrefPatch.status, 200);
    assert.equal(demoPrefPatch.data.defaultMachineId, 2);
  });

  it('multi-floor Finder & Watch (any_machine=1): GET machineId=all, cron detects free window on 5 этаж, sets pending_machine_id=2, notifies with machineId=2, and booking on 5 этаж auto-closes watch', async () => {
    const { db, env, ctx } = createTestEnv();
    const userInit = await makeInitData({ id: 3801, first_name: 'Роман', username: 'roman_any' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Роман', room: '404' }, userInit);
    db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('origin', 'https://example.workers.dev')").run();

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const today = localDate(new Date(), CONFIG.TIMEZONE);
    let targetDate = addDays(today, 2);
    if (targetDate.endsWith('-01')) targetDate = addDays(today, 3);
    const m = midnightUtc(targetDate);

    // 1) GET /api/availability?machineId=all returns windows from both 3 этаж and 5 этаж
    const allRes = await callWorker(
      env, ctx, 'GET', `/api/availability?date=${targetDate}&slots=2&fromHour=10&toHour=12&machineId=all`, null, userInit
    );
    assert.equal(allRes.status, 200);
    const foundMachineIds = new Set(allRes.data.windows.map(w => w.machineId));
    assert.ok(foundMachineIds.has(1), 'should include 3 этаж');
    assert.ok(foundMachineIds.has(2), 'should include 5 этаж');

    // 2) Fill 08:00–23:00 on BOTH machines so POST /api/availability saves an any_machine=1 watch
    const fillerUid = 3899;
    const nowIso = new Date().toISOString();
    db.prepare("INSERT INTO users (telegram_id, first_name, display_name, room, created_at, updated_at) VALUES (?, 'Fill', 'Fill', '101', ?, ?)")
      .run(fillerUid, nowIso, nowIso);
    for (const mid of [1, 2]) {
      for (let slotIdx = 16; slotIdx < 46; slotIdx += 6) {
        const len = Math.min(6, 46 - slotIdx);
        const bid = `anyfill-${mid}-${slotIdx}`;
        const s0 = new Date(m + slotIdx * MS).toISOString();
        const sEnd = new Date(m + (slotIdx + len) * MS).toISOString();
        db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
          .run(bid, fillerUid, mid, s0, sEnd, nowIso);
        for (let k = 0; k < len; k++) {
          db.prepare('INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)')
            .run(mid, new Date(m + (slotIdx + k) * MS).toISOString(), bid);
        }
      }
    }

    const saveWatch = await callWorker(env, ctx, 'POST', '/api/availability', {
      date: targetDate, machineId: 'all', anyMachine: true, slotsCount: 4, fromHour: 8, toHour: 23,
    }, userInit);
    assert.equal(saveWatch.status, 200);
    assert.equal(saveWatch.data.alreadyAvailable, false);
    assert.equal(saveWatch.data.watch.anyMachine, true);
    assert.equal(saveWatch.data.watch.any_machine, 1);
    assert.equal(saveWatch.data.watch.machineId, 'all');

    // 3) Free 11:00–14:00 (slots 22..27) ONLY on machine 2 (5 этаж), keeping machine 1 (3 этаж) completely full
    const bM2 = db.prepare('SELECT id FROM bookings WHERE machine_id = 2 AND start_utc = ?')
      .get(new Date(m + 22 * MS).toISOString());
    db.prepare('DELETE FROM booking_slots WHERE booking_id = ?').run(bM2.id);
    db.prepare('DELETE FROM bookings WHERE id = ?').run(bM2.id);

    const sent = [];
    const mockTg = async (_t, _m, p) => { sent.push(p); return { ok: true, result: { message_id: sent.length } }; };

    // T0: cron detects free window on machine 2 and stores pending_machine_id = 2
    const t0 = Date.now();
    await sendNotifications(env, mockTg, t0);
    assert.equal(sent.length, 0);
    const pendingRow = db.prepare('SELECT * FROM availability_watches WHERE user_id = 3801').get();
    assert.equal(pendingRow.pending_machine_id, 2);
    assert.equal(pendingRow.pending_start_utc, new Date(m + 22 * MS).toISOString());

    // T0 + 310s (> 5m): cron sends notification for 5 этаж with machineId=2 deep link & watch_offers.machine_id = 2
    await sendNotifications(env, mockTg, t0 + 310_000);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /5 этаж/);
    assert.match(sent[0].reply_markup.inline_keyboard[1][0].web_app.url, /machineId=2/);
    const offerToken = sent[0].reply_markup.inline_keyboard[0][0].callback_data.slice(3);
    const offerRow = db.prepare('SELECT * FROM watch_offers WHERE token = ?').get(offerToken);
    assert.equal(offerRow.machine_id, 2);

    // 4) Booking that window on machine 2 (5 этаж) auto-closes the any_machine watch
    const bookSlots = [22, 23, 24, 25].map(i => new Date(m + i * MS).toISOString());
    const bookRes = await callWorker(env, ctx, 'POST', '/api/book', {
      machineId: 2, slotStarts: bookSlots,
    }, userInit);
    assert.equal(bookRes.status, 200);
    assert.equal(bookRes.data.watchClosed, true);
    assert.equal(db.prepare('SELECT * FROM availability_watches WHERE user_id = 3801').get(), undefined);
  });

  it('webAppSlotUrl and all machine-2 notifications & webhook callbacks include machineId=2 and floor name', async () => {
    assert.equal(
      webAppSlotUrl('https://example.workers.dev', '2099-10-10T07:00:00.000Z', 2),
      'https://example.workers.dev/?date=2099-10-10&slot=2099-10-10T07%3A00%3A00.000Z&machineId=2',
    );
    assert.equal(
      webAppSlotUrl('https://example.workers.dev', '2099-10-10T07:00:00.000Z'),
      'https://example.workers.dev/?date=2099-10-10&slot=2099-10-10T07%3A00%3A00.000Z',
    );
    assert.equal(
      webAppSlotUrl('https://example.workers.dev', null, 2),
      'https://example.workers.dev/?machineId=2',
    );

    const { db, env, ctx } = createTestEnv();
    const uWatch = await makeInitData({ id: 3701, first_name: 'Егор', username: 'egor_m2' });
    const uHot = await makeInitData({ id: 3702, first_name: 'София', username: 'sofia_m2' });
    const uRem = await makeInitData({ id: 3703, first_name: 'Артём', username: 'artem_m2' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Егор', room: '501' }, uWatch);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'София', room: '502' }, uHot);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Артём', room: '503' }, uRem);
    await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: true }, uHot);
    await callWorker(env, ctx, 'PATCH', '/api/preferences', { reminders: true }, uRem);

    db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('origin', 'https://example.workers.dev')").run();

    const MS = CONFIG.SLOT_MINUTES * 60_000;
    const nowMs = Date.now();
    const today = localDate(nowMs, CONFIG.TIMEZONE);
    let targetDate = addDays(today, 2);
    if (targetDate.endsWith('-01')) targetDate = addDays(today, 3);
    const m = midnightUtc(targetDate);

    // 1) Watch on machine 2 (5 этаж)
    const dayBounds = searchBounds(targetDate, 8, 23);
    const watchVer = new Date(nowMs).toISOString();
    const watchStart = new Date(m + 20 * MS).toISOString();
    const watchEnd = new Date(m + 24 * MS).toISOString();
    db.prepare(
      `INSERT INTO availability_watches
         (user_id, machine_id, start_utc, end_utc, slots_count, created_at, days_mask, from_hour, to_hour, horizon_days, pending_start_utc, pending_end_utc, pending_since)
       VALUES (3701, 2, ?, ?, 4, ?, 127, 8, 23, 1, ?, ?, ?)`
    ).run(dayBounds.from, dayBounds.to, watchVer, watchStart, watchEnd, Math.floor(nowMs / 1000) - 400);

    // 2) Hot-slot event on machine 2 (5 этаж)
    let hotBaseMs = Math.ceil((nowMs + 2 * 3600_000) / MS) * MS;
    if (isServiceSlot(hotBaseMs) || isServiceSlot(hotBaseMs + 2 * MS)) hotBaseMs += 24 * 3600_000;
    const hotStart = new Date(hotBaseMs).toISOString();
    const hotEnd = new Date(hotBaseMs + 2 * MS).toISOString();
    db.prepare(
      `INSERT INTO hot_slot_events (id, machine_id, start_utc, end_utc, created_by, origin, created_at, expires_at, status)
       VALUES ('hot-m2', 2, ?, ?, 3703, 'https://example.workers.dev', ?, ?, 'pending')`
    ).run(hotStart, hotEnd, Math.floor(nowMs / 1000) - 180, hotEnd);

    // 3) Start/end reminders on machine 2 (5 этаж)
    const remStart = new Date(nowMs + 5 * 60_000).toISOString();
    const remEnd = new Date(nowMs + 65 * 60_000).toISOString();
    db.prepare('INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at) VALUES (?, 3703, 2, ?, ?, 0, ?)')
      .run('rem-m2', remStart, remEnd, new Date(nowMs).toISOString());

    const sent = [];
    const mockTg = async (_t, _m, p) => { sent.push(p); return { ok: true, result: { message_id: sent.length } }; };
    await sendNotifications(env, mockTg, nowMs);

    const startRemMsg = sent.find(p => p.chat_id === 3703);
    assert.ok(startRemMsg);
    assert.match(startRemMsg.text, /5 этаж/);
    assert.match(startRemMsg.reply_markup.inline_keyboard[0][0].web_app.url, /machineId=2/);

    const watchMsg = sent.find(p => p.chat_id === 3701);
    assert.ok(watchMsg);
    assert.match(watchMsg.text, /5 этаж/);
    assert.match(watchMsg.reply_markup.inline_keyboard[1][0].web_app.url, /machineId=2/);
    const offerCb = watchMsg.reply_markup.inline_keyboard[0][0].callback_data;
    assert.match(offerCb, /^wb:/);

    const hotMsg = sent.find(p => p.chat_id === 3702);
    assert.ok(hotMsg);
    assert.match(hotMsg.text, /5 этаж/);
    assert.match(hotMsg.reply_markup.inline_keyboard[0][0].web_app.url, /machineId=2/);

    // End reminder on machine 2 (5 этаж)
    await sendNotifications(env, mockTg, nowMs + 60 * 60_000);
    const endRemMsg = sent.filter(p => p.chat_id === 3703)[1];
    assert.ok(endRemMsg);
    assert.match(endRemMsg.text, /Стирка \(5 этаж\) заканчивается/);
    assert.match(endRemMsg.reply_markup.inline_keyboard[0][0].web_app.url, /machineId=2/);

    // 4) Webhook wb: callback on machine 2 includes 5 этаж and machineId=2 in editMessageText reply_markup
    const tgCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      tgCalls.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    try {
      const req = new Request('https://example.workers.dev/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': env.TELEGRAM_WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cq-m2',
            from: { id: 3701 },
            data: offerCb,
            message: { chat: { id: 3701, type: 'private' }, message_id: 99 },
          },
        }),
      });
      const wbRes = await worker.fetch(req, env, ctx);
      assert.equal(wbRes.status, 200);
      const editCall = tgCalls.find(c => c.method === 'editMessageText' && c.body.message_id === 99);
      assert.ok(editCall);
      assert.match(editCall.body.text, /5 этаж/);
      assert.match(editCall.body.reply_markup.inline_keyboard[0][0].web_app.url, /machineId=2/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('[P1] & [F1]: hotSlotMachineId persists across hotSlots toggles, resets on null/all, filters recipients, and closes opposite-floor hot_slot_events', async () => {
    const { db, env, ctx } = createTestEnv();
    const initA = await makeInitData({ id: 3801, first_name: 'Аня', username: 'anya_hs' });
    const initB = await makeInitData({ id: 3802, first_name: 'Боря', username: 'borya_hs' });
    const initC = await makeInitData({ id: 3803, first_name: 'Вика', username: 'vika_hs' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Аня', room: '301' }, initA);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Боря', room: '501' }, initB);
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Вика', room: '401' }, initC);

    // Invalid machine ID rejected
    const badRes = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlotMachineId: 99 }, initA);
    assert.equal(badRes.status, 400);

    // User A enables hotSlots on Machine 1 only
    const setA = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: true, hotSlotMachineId: 1 }, initA);
    assert.equal(setA.status, 200);
    assert.equal(setA.data.hotSlots, true);
    assert.equal(setA.data.hotSlotMachineId, 1);

    // [P1] Toggling hotSlots off and back on without hotSlotMachineId preserves hotSlotMachineId = 1
    const offA = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: false }, initA);
    assert.equal(offA.status, 200);
    assert.equal(offA.data.hotSlots, false);
    assert.equal(offA.data.hotSlotMachineId, 1);

    const onA = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: true }, initA);
    assert.equal(onA.status, 200);
    assert.equal(onA.data.hotSlots, true);
    assert.equal(onA.data.hotSlotMachineId, 1);

    // User B enables hotSlots on both floors (explicit 'all' -> null)
    const setB1 = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlots: true, hotSlotMachineId: 2 }, initB);
    assert.equal(setB1.data.hotSlotMachineId, 2);
    const setBAll = await callWorker(env, ctx, 'PATCH', '/api/preferences', { hotSlotMachineId: 'all' }, initB);
    assert.equal(setBAll.data.hotSlotMachineId, null);

    // Create two ready hot_slot_events (Machine 1 and Machine 2) by User C, in future within 24h
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const futureBaseMs = Math.ceil((nowMs + 4 * 3600_000) / (30 * 60_000)) * (30 * 60_000);
    // Avoid 1st of month service day
    let slotStartMs = futureBaseMs;
    while (isServiceSlot(slotStartMs)) slotStartMs += 24 * 3600_000;
    const s0 = new Date(slotStartMs).toISOString();
    const s1 = new Date(slotStartMs + 30 * 60_000).toISOString();
    const s2 = new Date(slotStartMs + 60 * 60_000).toISOString();

    db.prepare(
      `INSERT INTO hot_slot_events (id, machine_id, start_utc, end_utc, created_by, origin, created_at, expires_at, status)
       VALUES ('ev-m1', 1, ?, ?, 3803, 'https://example.workers.dev', ?, ?, 'pending')`
    ).run(s0, s2, nowSec - 300, s2);
    db.prepare(
      `INSERT INTO hot_slot_events (id, machine_id, start_utc, end_utc, created_by, origin, created_at, expires_at, status)
       VALUES ('ev-m2', 2, ?, ?, 3803, 'https://example.workers.dev', ?, ?, 'pending')`
    ).run(s0, s2, nowSec - 300, s2);

    const sentMessages = [];
    const fakeTgApi = async (_token, method, payload) => {
      if (method === 'sendMessage') sentMessages.push(payload);
      return { ok: true, result: { message_id: 1 } };
    };
    await sendNotifications(env, fakeTgApi, nowMs);

    const toA = sentMessages.filter(m => m.chat_id === 3801);
    const toB = sentMessages.filter(m => m.chat_id === 3802);
    assert.equal(toA.length, 1, 'User A (machine 1 only) must receive only 1 hot-slot message');
    assert.match(toA[0].text, /3 этаж/);
    assert.equal(toB.length, 2, 'User B (both floors) must receive both hot-slot messages');

    // Both events must transition to 'done' (not stuck pending!)
    const ev1 = db.prepare("SELECT status FROM hot_slot_events WHERE id = 'ev-m1'").get();
    const ev2 = db.prepare("SELECT status FROM hot_slot_events WHERE id = 'ev-m2'").get();
    assert.equal(ev1.status, 'done');
    assert.equal(ev2.status, 'done');
  });

  it('[R1] POST /api/calculator-report handles confirm dedup, exact-400, stale-409, and mismatch validation', async () => {
    const { db, env, ctx } = createTestEnv();
    const initU = await makeInitData({ id: 3850, first_name: 'Дима', username: 'dima_calc' });
    await callWorker(env, ctx, 'POST', '/api/register', { displayName: 'Дима', room: '512' }, initU);

    // 1. Confirm on already-exact config -> 400
    const exactCfg = { programId: 'cotton', temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' };
    const exactRes = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'confirm',
      config: exactCfg,
      shownMinutes: 218,
    }, initU);
    assert.equal(exactRes.status, 400);

    // 2. Missing shownMinutes -> 400; stale shownMinutes or isExactShown -> 409
    const approxCfg = { programId: 'pillow', temp: 30, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' };
    const missingShownRes = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'confirm',
      config: approxCfg,
    }, initU);
    assert.equal(missingShownRes.status, 400);

    const staleRes = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'confirm',
      config: approxCfg,
      shownMinutes: 999,
    }, initU);
    assert.equal(staleRes.status, 409);

    const staleExactRes = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'confirm',
      config: approxCfg,
      shownMinutes: 80,
      isExactShown: true,
    }, initU);
    assert.equal(staleExactRes.status, 409);

    // 3. Valid confirm on approx config -> 200 & inserts 1 row
    const confirm1 = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'confirm',
      config: approxCfg,
      shownMinutes: 80,
    }, initU);
    assert.equal(confirm1.status, 200);
    assert.equal(confirm1.data.ok, true);
    assert.ok(confirm1.data.id);

    // 4. Duplicate confirm -> 200 { ok: true, alreadyConfirmed: true } with still 1 row
    const confirm2 = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'confirm',
      config: approxCfg,
      shownMinutes: 80,
    }, initU);
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.data.alreadyConfirmed, true);
    const confirmRows = db.prepare("SELECT COUNT(*) AS cnt FROM calculator_time_reports WHERE kind = 'confirm'").get();
    assert.equal(confirmRows.cnt, 1);

    // 5. Mismatch with equal reportedMinutes === shownMinutes -> 400
    const eqMismatch = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'mismatch',
      config: approxCfg,
      shownMinutes: 80,
      reportedMinutes: 80,
    }, initU);
    assert.equal(eqMismatch.status, 400);

    // 6. Mismatch with out-of-range reportedMinutes -> 400
    const rangeMismatch = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'mismatch',
      config: approxCfg,
      shownMinutes: 80,
      reportedMinutes: 700,
    }, initU);
    assert.equal(rangeMismatch.status, 400);

    // 7. Valid mismatch with comment -> 200 & persisted
    const okMismatch = await callWorker(env, ctx, 'POST', '/api/calculator-report', {
      kind: 'mismatch',
      config: approxCfg,
      shownMinutes: 80,
      reportedMinutes: 78,
      comment: 'Показало 1:18 на экране',
    }, initU);
    assert.equal(okMismatch.status, 200);
    const saved = db.prepare('SELECT * FROM calculator_time_reports WHERE id = ?').get(okMismatch.data.id);
    assert.equal(saved.kind, 'mismatch');
    assert.equal(saved.shown_minutes, 80);
    assert.equal(saved.reported_minutes, 78);
    assert.equal(saved.comment, 'Показало 1:18 на экране');
  });
});

// ---------------------------------------------------------------------------
// public/index.html — Range selection & Confirmation modal
// ---------------------------------------------------------------------------
import vm from 'node:vm';

describe('public/index.html — Range selection and Confirmation formatting', () => {
  function createFrontendContext(opts = {}) {
    const {
      overrideToast = true,
      customSetTimeout = null,
      customClearTimeout = null,
      customNavigator = null,
      customExecCommand = null,
    } = opts;
    const publicDir = path.join(__dirname, '..', '..', 'public');
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const scriptSrc = html.match(/<script src="(\.\/[^\"]+)"><\/script>/)[1];
    const appPath = path.join(publicDir, scriptSrc);
    const scriptContent = fs.readFileSync(appPath, 'utf8');

    const toasts = [];
    const openedUrls = [];
    const tgOpenedUrls = [];
    const elements = new Map();
    const makeEl = (id = '') => {
      if (id && elements.has(id)) return elements.get(id);
      let _textContent = '';
      let _innerHTML = '';
      const el = {
        id,
        listeners: new Map(),
        addEventListener(type, listener) {
          const listeners = this.listeners.get(type) || [];
          listeners.push(listener);
          this.listeners.set(type, listeners);
        },
        get textContent() { return _textContent; },
        set textContent(v) { _textContent = String(v ?? ''); _innerHTML = _textContent; },
        get innerHTML() { return _innerHTML; },
        set innerHTML(v) { _innerHTML = String(v ?? ''); _textContent = _innerHTML; },
        style: {},
        dataset: {},
        classList: {
          classes: new Set(),
          add(c) { this.classes.add(c); },
          remove(c) { this.classes.delete(c); },
          toggle(c) { if (this.classes.has(c)) this.classes.delete(c); else this.classes.add(c); },
          contains(c) { return this.classes.has(c); },
        },
        querySelectorAll: () => [],
        querySelector: () => null,
        scrollIntoView: () => {},
        setAttribute: () => {},
        select: () => {},
        setSelectionRange: () => {},
        remove: () => {},
      };
      if (id) elements.set(id, el);
      return el;
    };

    const bodyChildren = [];
    const doc = {
      getElementById: (id) => makeEl(id),
      createElement: (tag) => makeEl(),
      querySelectorAll: () => [],
      querySelector: () => null,
      body: {
        appendChild(node) {
          node.parentNode = this;
          bodyChildren.push(node);
          return node;
        },
        removeChild(node) {
          const i = bodyChildren.indexOf(node);
          if (i !== -1) bodyChildren.splice(i, 1);
          node.parentNode = null;
          return node;
        },
        children: bodyChildren,
      },
      execCommand: customExecCommand || (() => false),
    };

    const backButtonCallbacks = [];
    const storageMap = new Map();
    const localStorageMock = {
      getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => { storageMap.set(String(k), String(v)); },
      removeItem: (k) => { storageMap.delete(String(k)); },
      clear: () => { storageMap.clear(); },
    };

    const tg = {
      ready: () => {},
      expand: () => {},
      BackButton: {
        onClick: (cb) => { backButtonCallbacks.push(cb); },
        show: () => {},
        hide: () => {},
      },
      HapticFeedback: { impactOccurred: () => {}, notificationOccurred: () => {}, selectionChanged: () => {} },
      openTelegramLink: (url) => { tgOpenedUrls.push(url); },
    };

    const win = {
      open: (url) => { openedUrls.push(url); },
      location: { href: '' },
    };

    const ctx = {
      console,
      Intl,
      Date,
      Array,
      Object,
      String,
      Number,
      Math,
      Map,
      Set,
      URLSearchParams,
      setTimeout: customSetTimeout || setTimeout,
      clearTimeout: customClearTimeout || clearTimeout,
      localStorage: localStorageMock,
      navigator: customNavigator || {},
      document: doc,
      window: win,
      Telegram: { WebApp: tg },
      toasts,
    };
    Object.assign(win, ctx);

    vm.createContext(ctx);
    vm.runInContext(scriptContent, ctx);

    // Override toast to record messages in test unless testing real toast()
    if (overrideToast) {
      vm.runInContext('toast = (msg) => toasts.push(msg);', ctx);
    }
    // Selection tests exercise the UI logic without a backend. Mark the
    // local booking cache as loaded so the first click does not wait on fetch.
    vm.runInContext('myBookingsCacheLoaded = true; myBookingsCache = [];', ctx);

    ctx.openTelegramContact = win.openTelegramContact;
    ctx.openTelegramUser = win.openTelegramUser;

    return {
      ctx,
      toasts,
      elements,
      openedUrls,
      tgOpenedUrls,
      localStorage: localStorageMock,
      triggerBackButton: () => backButtonCallbacks.forEach(cb => cb()),
      run: (code) => vm.runInContext(code, ctx),
    };
  }

  it('formatDateConfirmation formats dates into Russian phrases with weekdays and months', () => {
    const { run } = createFrontendContext();
    assert.equal(run("formatDateConfirmation('2026-10-13')"), 'во вторник, 13 октября');
    assert.equal(run("formatDateConfirmation('2026-09-28')"), 'в понедельник, 28 сентября');
    assert.equal(run("formatDateConfirmation('2026-10-17')"), 'в субботу, 17 октября');
    assert.equal(run("formatDateConfirmation('2026-06-13')"), 'в субботу, 13 июня');
    assert.equal(run("formatDateConfirmation('2026-01-01')"), 'в четверг, 1 января');
  });

  it('clicking 10:00 and then 13:00 selects exactly 6 slots (3 hours)', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1300 = slots.findIndex(s => s.label === '13:00–13:30');
    assert.ok(idx1000 !== -1 && idx1300 !== -1);

    // Click 10:00
    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 1);

    // Click 13:00
    run(`toggleSlot(${idx1300})`);
    const count = run('selectedSlots.length');
    assert.equal(count, 6);

    const labels = Array.from(run('selectedSlots.map(s => scheduleData.find(x => x.startUtc === s).label)'));
    assert.deepEqual(labels, [
      '10:00–10:30',
      '10:30–11:00',
      '11:00–11:30',
      '11:30–12:00',
      '12:00–12:30',
      '12:30–13:00',
    ]);
  });

  it('clicking 10:00 and then 12:30 (ending at 13:00) also selects exactly 6 slots', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1230 = slots.findIndex(s => s.label === '12:30–13:00');

    run(`toggleSlot(${idx1000})`);
    run(`toggleSlot(${idx1230})`);
    assert.equal(run('selectedSlots.length'), 6);
  });

  it('adjacent click extends by single slot', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1030 = slots.findIndex(s => s.label === '10:30–11:00');

    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 1);
    run(`toggleSlot(${idx1030})`);
    assert.equal(run('selectedSlots.length'), 2);
  });

  it('clicking 10:00 and then 14:00 selects 8 slots (4 hours max allowed)', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1400 = slots.findIndex(s => s.label === '14:00–14:30');

    run(`toggleSlot(${idx1000})`);
    run(`toggleSlot(${idx1400})`);
    assert.equal(run('selectedSlots.length'), 8);
  });

  it('clicking range exceeding 8 slots shows limit toast and does not select', () => {
    const { run, toasts } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1500 = slots.findIndex(s => s.label === '15:00–15:30');

    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 1);

    run(`toggleSlot(${idx1500})`);
    assert.equal(run('selectedSlots.length'), 1);
    assert.ok(toasts.some(t => t.includes('Максимум 4 часа')));

    // Extending a 20:30–00:00 (7 taxed slots) cross-midnight selection through 02:00–02:30 (12 total) succeeds!
    const nextDate = '2099-11-21';
    const nextSlots = dayTimeline(nextDate).map(s => ({ ...s, status: 'free' }));
    const idx2030 = slots.findIndex(s => s.label === '20:30–21:00');
    const idx0200Next = nextSlots.findIndex(s => s.label === '02:00–02:30');
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);
    run(`toggleSlot(${idx2030})`);
    run(`scheduleData = ${JSON.stringify(nextSlots)}; selectedDate = '${nextDate}';`);
    run(`toggleSlot(${idx0200Next})`);
    assert.equal(run('selectedSlots.length'), 12);
  });

  it('intermediate booked slot blocks range selection with friendly toast', () => {
    const { run, toasts } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1130 = slots.findIndex(s => s.label === '11:30–12:00');
    const idx1300 = slots.findIndex(s => s.label === '13:00–13:30');

    // Slot at 11:30 is booked by someone else
    slots[idx1130].status = 'booked';
    slots[idx1130].userId = 999999999;

    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 1);

    run(`toggleSlot(${idx1300})`);
    assert.equal(run('selectedSlots.length'), 1);
    assert.ok(toasts.some(t => t.includes('занятые слоты')));
  });

  it('intermediate past slot blocks range selection with friendly toast', () => {
    const { run, toasts } = createFrontendContext();
    const pastDate = '2020-01-01';
    const slots = dayTimeline(pastDate).map(s => ({ ...s, status: 'free' }));
    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1300 = slots.findIndex(s => s.label === '13:00–13:30');

    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${pastDate}'; selectedSlots = [];`);

    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 0);
    assert.ok(toasts.some(t => t.includes('Прошедшее время')));
  });

  it('deselection trims selection or clears single slot', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1230 = slots.findIndex(s => s.label === '12:30–13:00');
    const idx1300 = slots.findIndex(s => s.label === '13:00–13:30');

    // Select 6 slots
    run(`toggleSlot(${idx1000})`);
    run(`toggleSlot(${idx1300})`);
    assert.equal(run('selectedSlots.length'), 6);

    // Clicking end slot (12:30) trims it to 5 slots
    run(`toggleSlot(${idx1230})`);
    assert.equal(run('selectedSlots.length'), 5);

    // Deselect until 1 slot
    run(`toggleSlot(${idx1000})`); // trims left
    run('selectedSlots = [scheduleData[' + idx1000 + '].startUtc]');
    assert.equal(run('selectedSlots.length'), 1);

    // Clicking single selected slot deselects it
    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 0);
  });

  it('reverse selection: clicking 13:00 and then 10:00 selects 6 slots', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1300 = slots.findIndex(s => s.label === '13:00–13:30');

    // Click 13:00 then 10:00
    run(`toggleSlot(${idx1300})`);
    assert.equal(run('selectedSlots.length'), 1);
    run(`toggleSlot(${idx1000})`);
    assert.equal(run('selectedSlots.length'), 6);
  });

  it('extending backwards preserves existing multi-slot end boundary', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx0900 = slots.findIndex(s => s.label === '09:00–09:30');
    const idx1000 = slots.findIndex(s => s.label === '10:00–10:30');
    const idx1030 = slots.findIndex(s => s.label === '10:30–11:00');

    // Select 10:00 and 10:30 (2 slots)
    run(`toggleSlot(${idx1000})`);
    run(`toggleSlot(${idx1030})`);
    assert.equal(run('selectedSlots.length'), 2);

    // Now click 09:00 earlier: extends range to 09:00-10:30 (4 slots) without dropping 10:30
    run(`toggleSlot(${idx0900})`);
    assert.equal(run('selectedSlots.length'), 4);
    const labels = Array.from(run('selectedSlots.map(s => scheduleData.find(x => x.startUtc === s).label)'));
    assert.deepEqual(labels, [
      '09:00–09:30',
      '09:30–10:00',
      '10:00–10:30',
      '10:30–11:00',
    ]);
  });

  it('half-hour range selection: clicking 10:30 then 13:30 selects 6 slots', () => {
    const { run } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    const idx1030 = slots.findIndex(s => s.label === '10:30–11:00');
    const idx1330 = slots.findIndex(s => s.label === '13:30–14:00');

    run(`toggleSlot(${idx1030})`);
    run(`toggleSlot(${idx1330})`);
    assert.equal(run('selectedSlots.length'), 6);
  });

  it('formatDateConfirmation defensively handles null/undefined/invalid without throwing', () => {
    const { run } = createFrontendContext();
    assert.equal(run("formatDateConfirmation(null)"), '');
    assert.equal(run("formatDateConfirmation(undefined)"), '');
    assert.equal(run("formatDateConfirmation('')"), '');
    assert.equal(run("formatDateConfirmation('not-a-date')"), 'not-a-date');
  });

  it('groups schedule blocks strictly by bookingId (different bookings stay separate, same booking merges)', () => {
    const { elements, run } = createFrontendContext();
    const date = '2099-11-20';
    const visibleSlots = dayTimeline(date).slice(20, 22);
    const separateSlots = visibleSlots.map((slot, index) => ({
      ...slot,
      status: 'booked',
      bookingId: `booking-${index + 1}`,
      userId: 5001,
      userName: 'Иван',
      userRoom: '204',
      isMine: false,
      fullStartUtc: slot.startUtc,
      fullEndUtc: slot.endUtc,
      fullSlotsCount: 1,
    }));
    run(`scheduleData = ${JSON.stringify(separateSlots)}; selectedDate = '${date}'; selectedSlots = []; editingBooking = null;`);
    run('renderSlots()');

    let html = elements.get('slots-container').innerHTML;
    assert.equal((html.match(/slot-booked-block/g) || []).length, 2);

    const sameBookingSlots = visibleSlots.map(slot => ({
      ...slot,
      status: 'booked',
      bookingId: 'booking-merged',
      userId: 5001,
      userName: 'Иван',
      userRoom: '204',
      isMine: false,
      fullStartUtc: visibleSlots[0].startUtc,
      fullEndUtc: visibleSlots[visibleSlots.length - 1].endUtc,
      fullSlotsCount: 2,
    }));
    run(`scheduleData = ${JSON.stringify(sameBookingSlots)}; renderSlots()`);
    html = elements.get('slots-container').innerHTML;
    assert.equal((html.match(/slot-booked-block/g) || []).length, 1);
    assert.match(html, /1 ч/);
  });

  it('gives a cross-midnight block enough height and shows its actual previous date', () => {
    const { elements, run } = createFrontendContext();
    const selectedDate = '2099-10-08';
    const visible = dayTimeline(selectedDate).find(slot => slot.label.startsWith('00:00'));
    const previousMidnight = midnightUtc('2099-10-07');
    // 23:00 on the 7th through 01:00 on the 8th (four half-hour slots).
    const startUtc = new Date(previousMidnight + 46 * CONFIG.SLOT_MINUTES * 60_000).toISOString();
    const endUtc = new Date(previousMidnight + 50 * CONFIG.SLOT_MINUTES * 60_000).toISOString();
    const slot = {
      ...visible,
      status: 'booked',
      bookingId: 'cross-midnight',
      userId: 5002,
      userName: 'Анна',
      userRoom: '205',
      isMine: false,
      fullStartUtc: startUtc,
      fullEndUtc: endUtc,
      fullSlotsCount: 4,
    };
    run(`scheduleData = ${JSON.stringify([slot])}; selectedDate = '${selectedDate}'; selectedSlots = []; editingBooking = null;`);
    run('renderSlots()');

    const html = elements.get('slots-container').innerHTML;
    const height = Number(html.match(/style="height:(\d+)px"/)?.[1]);
    assert.ok(height >= 74, `cross-midnight block should have room for its badge, got ${height}px`);
    assert.doesNotMatch(html, /с вчера/);
    assert.match(html, /с 07\.10/);
  });

  it('keeps a 23:00 to 01:00 selection contiguous after moving to the next date', () => {
    const { run } = createFrontendContext();
    const firstDate = '2099-10-07';
    const nextDate = '2099-10-08';
    const firstDay = dayTimeline(firstDate).map(slot => ({ ...slot, status: 'free' }));
    const nextDay = dayTimeline(nextDate).map(slot => ({ ...slot, status: 'free' }));
    const lateIndex = firstDay.findIndex(slot => slot.label === '23:00–23:30');
    run(`scheduleData = ${JSON.stringify(firstDay)}; selectedDate = '${firstDate}'; selectedSlots = [];`);
    run(`toggleSlot(${lateIndex})`);
    run(`scheduleData = ${JSON.stringify(nextDay)}; selectedDate = '${nextDate}';`);
    // 01:00 is the end boundary, so the selected slots are 23:00–01:00.
    run('toggleSlot(2)');
    assert.equal(run('selectedSlots.length'), 4);
    assert.equal(run("selectedSlots.some(s => s === scheduleData[0].startUtc)"), true);
  });

  it('keeps an ongoing booking on its start date out of the past state', () => {
    const { elements, run } = createFrontendContext();
    const today = run('todayStr()');
    const now = Date.now();
    const startUtc = new Date(now - 30 * 60_000).toISOString();
    const endUtc = new Date(now + 60 * 60_000).toISOString();
    const slot = {
      startUtc,
      endUtc,
      label: 'сейчас',
      status: 'booked',
      bookingId: 'ongoing-booking',
      userId: 5004,
      userName: 'Ирина',
      userRoom: '207',
      isMine: false,
      fullStartUtc: startUtc,
      fullEndUtc: endUtc,
      fullSlotsCount: 2,
    };
    run(`scheduleData = ${JSON.stringify([slot])}; selectedDate = '${today}'; selectedSlots = []; editingBooking = null;`);
    run('renderSlots()');

    const html = elements.get('slots-container').innerHTML;
    assert.match(html, /slot-booked-block/);
    assert.doesNotMatch(html, /slot-booked-block past/);
  });

  it('sends initData in the authorization header for GET API calls', async () => {
    const { ctx, run } = createFrontendContext();
    const requests = [];
    ctx.fetch = async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({ ok: true }) };
    };

    await run("api('/api/test')");

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/test');
    assert.equal(requests[0].options.headers.Authorization, 'tma demo');
    assert.equal(requests[0].url.includes('initData='), false);
  });

  it('shares concurrent schedule requests, reuses fresh data, and refreshes expired entries', async () => {
    const { ctx, elements, run } = createFrontendContext();
    await run('Promise.resolve()');
    run("selectedMachine = 1; selectedDate = '2099-11-20';");
    const slot = { startUtc: '2099-11-20T07:00:00.000Z', endUtc: '2099-11-20T07:30:00.000Z', label: '10:00–10:30', status: 'free' };
    let requests = 0;
    let finish;
    ctx.fetch = () => {
      requests += 1;
      return new Promise(resolve => {
        finish = () => resolve({ ok: true, json: async () => ({ ok: true, slots: [slot] }) });
      });
    };
    const first = run('loadSchedule(false)');
    const second = run('loadSchedule(false)');
    assert.equal(requests, 1);
    finish();
    await Promise.all([first, second]);
    await run('loadSchedule(false)');
    assert.equal(requests, 1);
    run("scheduleCache.get('2099-11-20:1').fetchedAt = Date.now() - 16_000;");
    const refreshed = run('loadSchedule(false)');
    assert.equal(requests, 2);
    assert.match(elements.get('slots-container').innerHTML, /10:00–10:30/);
    assert.doesNotMatch(elements.get('slots-container').innerHTML, /Загрузка/);
    finish();
    await refreshed;
  });

  it('ignores a pre-mutation schedule response even when it finishes last', async () => {
    const { ctx, run } = createFrontendContext();
    await run('Promise.resolve()');
    run("selectedMachine = 1; selectedDate = '2099-11-20';");
    const pending = [];
    ctx.fetch = (url) => {
      if (!url.startsWith('/api/schedule')) return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
      return new Promise(resolve => pending.push(label => resolve({
        ok: true,
        json: async () => ({ ok: true, slots: [{ startUtc: '2099-11-20T07:00:00.000Z', endUtc: '2099-11-20T07:30:00.000Z', label, status: 'free' }] }),
      })));
    };
    const oldRequest = run('loadSchedule(false)');
    await run("api('/api/book', { method: 'POST', body: {} })");
    const newRequest = run('loadSchedule(false)');
    assert.equal(pending.length, 2);
    pending[1]('после записи');
    await newRequest;
    pending[0]('до записи');
    await oldRequest;
    assert.equal(run('scheduleData[0].label'), 'после записи');
    assert.equal(run("scheduleCache.get('2099-11-20:1').slots[0].label"), 'после записи');
  });

  it('keeps cached rows visible when a background refresh fails', async () => {
    const { ctx, elements, run } = createFrontendContext();
    await run('Promise.resolve()');
    run("selectedMachine = 1; selectedDate = '2099-11-20';");
    ctx.fetch = async () => ({ ok: true, json: async () => ({ ok: true, slots: [{ startUtc: '2099-11-20T07:00:00.000Z', endUtc: '2099-11-20T07:30:00.000Z', label: '10:00–10:30', status: 'free' }] }) });
    await run('loadSchedule(false)');
    run("scheduleCache.get('2099-11-20:1').fetchedAt = Date.now() - 16_000;");
    ctx.fetch = async () => { throw new Error('offline'); };
    await run('loadSchedule(false)');
    assert.match(elements.get('slots-container').innerHTML, /10:00–10:30/);
    assert.doesNotMatch(elements.get('slots-container').innerHTML, /Ошибка/);
  });

  it('handles clicks on slot children after repeated repaints and opens the current booking', async () => {
    const { elements, run } = createFrontendContext();
    await run('Promise.resolve()');
    run("scheduleData = [{ startUtc: '2099-11-20T07:00:00.000Z', endUtc: '2099-11-20T07:30:00.000Z', label: '10:00–10:30', status: 'free' }]; renderSlots(); renderSlots();");
    const container = elements.get('slots-container');
    const handlers = container.listeners.get('click');
    assert.equal(handlers.length, 1);
    const row = { dataset: { idx: '0' }, classList: { contains: () => false } };
    container.contains = () => true;
    await handlers[0]({ target: { closest: () => row }, currentTarget: container });
    assert.equal(run('selectedSlots.length'), 1);
    await handlers[0]({ target: { closest: () => row }, currentTarget: container });
    assert.equal(run('selectedSlots.length'), 0);
    run("scheduleData[0] = { ...scheduleData[0], status: 'booked', bookingId: 'current-booking', userId: 123, userName: 'Анна', userRoom: '205' }; renderSlots();");
    const block = { dataset: { itemIdx: '0' }, classList: { contains: () => true } };
    await handlers[0]({ target: { closest: () => block }, currentTarget: container });
    assert.equal(elements.get('contact-modal-title').textContent, 'Анна');
    assert.equal(container.listeners.get('click').length, 1);
  });

  it('clears the floating booking panel when navigating away from schedule', () => {
    const { elements, run } = createFrontendContext();
    run("currentUser = { telegram_id: 5003, display_name: 'Олег', room: '206' }; selectedSlots = ['2099-11-20T07:00:00.000Z']; updateFloatPanel();");
    assert.ok(elements.get('float-panel').classList.contains('visible'));
    run("showScreen('profile')");
    assert.equal(run('selectedSlots.length'), 0);
    assert.equal(elements.get('float-panel').classList.contains('visible'), false);
  });

  it('routes unauthenticated navigation back to registration', () => {
    const { elements, run } = createFrontendContext();
    run("currentUser = null; showScreen('schedule')");
    assert.equal(run('currentScreen'), 'register');
    assert.ok(elements.get('screen-register').classList.contains('active'));
  });

  it('openSlotModal for occupied slot displays occupant info and direct TG contact button without bot request button', () => {
    const { ctx, elements } = createFrontendContext();
    const otherUserSlot = {
      type: 'booked-block',
      bookingId: 'book-999',
      userId: 55555,
      userName: 'Алексей Смирнов',
      userRoom: '304',
      userUsername: 'alex_smirnov',
      isMine: false,
      startUtc: '2026-10-15T10:00:00.000Z',
      endUtc: '2026-10-15T11:00:00.000Z',
      slots: [{ startUtc: '2026-10-15T10:00:00.000Z' }, { startUtc: '2026-10-15T10:30:00.000Z' }],
    };

    ctx.openSlotModal(otherUserSlot);

    const titleEl = elements.get('contact-modal-title');
    const roomEl = elements.get('contact-modal-room');
    const actionsEl = elements.get('contact-modal-actions');

    assert.equal(titleEl.textContent, 'Алексей Смирнов');
    assert.equal(roomEl.textContent, 'Комната 304');

    // Must have the direct Telegram contact button
    assert.match(actionsEl.innerHTML, /btn-tg/);
    assert.match(actionsEl.innerHTML, /openTelegramContact\('alex_smirnov', '55555'\)/);
    assert.match(actionsEl.innerHTML, /Написать @alex_smirnov в TG/);

    // Must NOT have the old bot request button
    assert.doesNotMatch(actionsEl.innerHTML, /Запросить связь через бота/i);
    assert.doesNotMatch(actionsEl.innerHTML, /contactResidentDirect/i);
  });

  it('openSlotModal displays direct TG contact even when occupant has no username', () => {
    const { ctx, elements } = createFrontendContext();
    const otherUserSlot = {
      type: 'booked-block',
      bookingId: 'book-888',
      userId: 77777,
      userName: 'Мария',
      userRoom: '205',
      userUsername: null,
      isMine: false,
      startUtc: '2026-10-15T14:00:00.000Z',
      endUtc: '2026-10-15T15:00:00.000Z',
      slots: [{ startUtc: '2026-10-15T14:00:00.000Z' }, { startUtc: '2026-10-15T14:30:00.000Z' }],
    };

    ctx.openSlotModal(otherUserSlot);

    const actionsEl = elements.get('contact-modal-actions');
    assert.match(actionsEl.innerHTML, /btn-tg/);
    assert.match(actionsEl.innerHTML, /openTelegramContact\('', '77777'\)/);
    assert.match(actionsEl.innerHTML, /Написать в TG/);
    assert.doesNotMatch(actionsEl.innerHTML, /Запросить связь через бота/i);
  });

  it('openTelegramContact opens t.me url via Telegram.WebApp.openTelegramLink', () => {
    const { ctx, tgOpenedUrls } = createFrontendContext();
    ctx.openTelegramContact('alex_smirnov', 55555);
    assert.deepEqual(tgOpenedUrls, ['https://t.me/alex_smirnov']);
  });

  it('openTelegramContact falls back to tg://user?id= when username is absent', () => {
    const { ctx } = createFrontendContext();
    ctx.openTelegramContact('', 77777);
    assert.equal(ctx.window.location.href, 'tg://user?id=77777');
  });

  it('adds has-float-panel class on #screen-schedule when slots are selected and removes it on clear', () => {
    const { elements, run } = createFrontendContext();
    run("currentScreen = 'schedule'; selectedSlots = ['2099-11-20T20:30:00.000Z']; updateFloatPanel();");
    assert.equal(elements.get('screen-schedule').classList.contains('has-float-panel'), true);
    assert.equal(elements.get('float-panel').classList.contains('visible'), true);

    run("selectedSlots = []; updateFloatPanel();");
    assert.equal(elements.get('screen-schedule').classList.contains('has-float-panel'), false);
    assert.equal(elements.get('float-panel').classList.contains('visible'), false);
  });

  it('clears midday selection when navigating to another date but preserves cross-midnight 23:30 selection', () => {
    const { run } = createFrontendContext();
    const today = run('todayStr()');
    const tomorrow = run('addDays(todayStr(), 1)');
    const todayTimeline = dayTimeline(today);

    // Midday slot (12:00-12:30): must be cleared when switching to tomorrow
    const middaySlotUtc = todayTimeline[24].startUtc;
    run(`selectedDate = '${today}'; selectedSlots = ['${middaySlotUtc}']; updateFloatPanel();`);
    run(`selectDate('${tomorrow}')`);
    assert.equal(run('selectedSlots.length'), 0);

    // 23:30-00:00 slot: touches midnight, so moving to tomorrow keeps the selection for cross-midnight booking
    const lateSlotUtc = todayTimeline[47].startUtc;
    run(`selectedDate = '${today}'; selectedSlots = ['${lateSlotUtc}']; updateFloatPanel();`);
    run(`selectDate('${tomorrow}')`);
    assert.equal(run('selectedSlots.length'), 1);
    assert.equal(run('selectedSlots[0]'), lateSlotUtc);
  });

  it('navigates dates on horizontal touch swipe in #screen-schedule and ignores swipes inside .schedule-topbar', () => {
    const { elements, run } = createFrontendContext();
    const today = run('todayStr()');
    const tomorrow = run('addDays(todayStr(), 1)');
    run(`currentScreen = 'schedule'; selectedDate = '${today}';`);

    const scheduleScreen = elements.get('screen-schedule');
    const downHandlers = scheduleScreen.listeners.get('pointerdown') || [];
    const upHandlers = scheduleScreen.listeners.get('pointerup') || [];
    assert.equal(downHandlers.length, 1);
    assert.equal(upHandlers.length, 1);

    // 1) Swipe left on slots area -> advances to tomorrow
    downHandlers[0]({
      pointerType: 'touch',
      pointerId: 1,
      isPrimary: true,
      clientX: 300,
      clientY: 350,
      target: { closest: () => null },
    });
    upHandlers[0]({
      pointerType: 'touch',
      pointerId: 1,
      clientX: 180,
      clientY: 355,
    });
    assert.equal(run('selectedDate'), tomorrow);

    // 2) Swipe right inside .schedule-topbar -> ignored
    downHandlers[0]({
      pointerType: 'touch',
      pointerId: 2,
      isPrimary: true,
      clientX: 100,
      clientY: 60,
      target: { closest: (sel) => (sel.includes('.schedule-topbar') ? {} : null) },
    });
    upHandlers[0]({
      pointerType: 'touch',
      pointerId: 2,
      clientX: 260,
      clientY: 62,
    });
    assert.equal(run('selectedDate'), tomorrow);

    // 3) Swipe right on slots area -> returns to today
    downHandlers[0]({
      pointerType: 'touch',
      pointerId: 3,
      isPrimary: true,
      clientX: 100,
      clientY: 350,
      target: { closest: () => null },
    });
    upHandlers[0]({
      pointerType: 'touch',
      pointerId: 3,
      clientX: 240,
      clientY: 352,
    });
    assert.equal(run('selectedDate'), today);
  });

  it('keeps sticky .schedule-topbar and scrollable .screen CSS rules in public assets', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '../../public/styles.css'), 'utf8');
    assert.match(html, /class="schedule-topbar"/);
    assert.match(css, /\.schedule-topbar\s*\{[^}]*position:\s*sticky/s);
    assert.match(css, /\.screen\s*\{[^}]*min-height:\s*0/s);
    assert.match(css, /\.screen\s*>\s*\*\s*\{\s*flex-shrink:\s*0;\s*\}/);
    assert.match(css, /#screen-schedule\.has-float-panel/);
  });

  it('toggleSlot allows 00:00–04:00 tax-free slots even when 4h daytime quota is exhausted', () => {
    const { run, toasts } = createFrontendContext();
    const futureDate = '2099-11-20';
    const slots = dayTimeline(futureDate).map(s => ({ ...s, status: 'free' }));
    const m = midnightUtc(futureDate);
    const MS = CONFIG.SLOT_MINUTES * 60_000;
    // User already has 4h (8 slots) booked from 12:00 to 16:00 on futureDate
    const bookedDaytime = {
      id: 'b-day',
      start_utc: new Date(m + 24 * MS).toISOString(),
      end_utc: new Date(m + 32 * MS).toISOString(),
    };
    run(`myBookingsCache = ${JSON.stringify([bookedDaytime])}; myBookingsCacheLoaded = true;`);
    run(`scheduleData = ${JSON.stringify(slots)}; selectedDate = '${futureDate}'; selectedSlots = [];`);

    // Trying to select 18:00 (daytime) must be blocked by quota
    const idx1800 = slots.findIndex(s => s.label === '18:00–18:30');
    run(`toggleSlot(${idx1800})`);
    assert.equal(run('selectedSlots.length'), 0);
    assert.ok(toasts.some(t => t.includes('Лимит')));

    // Selecting 00:00–04:00 (slots 0..7) must succeed
    run('toggleSlot(0)');
    run('toggleSlot(7)');
    assert.equal(run('selectedSlots.length'), 8);
  });

  it('clears editingBooking and hides edit-banner when navigating away from schedule', () => {
    const { elements, run } = createFrontendContext();
    run(`currentUser = { telegram_id: 5003, display_name: 'Олег', room: '206' };`);
    run(`editingBooking = { id: 'b-1', revision: 0, start_utc: '2099-11-20T07:00:00.000Z', end_utc: '2099-11-20T08:00:00.000Z' };`);
    run("document.getElementById('edit-banner').classList.add('visible')");
    run("showScreen('profile')");
    assert.equal(run('editingBooking'), null);
    assert.equal(elements.get('edit-banner').classList.contains('visible'), false);
  });

  it('showConfirmModal renders unchecked hot-slot checkbox by default and returns { confirmed, checked }', async () => {
    const { elements, run } = createFrontendContext();
    const promise = run(`showConfirmModal('Отмена', 'Удалить?', {
      returnDetails: true,
      checkbox: { label: 'Уведомить соседей', defaultChecked: false },
    })`);
    const cb = elements.get('modal-checkbox');
    assert.equal(cb.checked, false);
    assert.match(elements.get('modal-checkbox-wrap').innerHTML, /Уведомить соседей/);
    elements.get('modal-ok').onclick();
    const res = await promise;
    assert.equal(res.confirmed, true);
    assert.equal(res.checked, false);
  });

  it('formatWatchSummary and applyDeepLinkFromSearch support camelCase/snake_case and URL deep links', () => {
    const { run } = createFrontendContext();
    const camel = run("formatWatchSummary({ slotsCount: 4, fromHour: 8, toHour: 23, daysMask: 31, horizonDays: 7, startUtc: '2099-11-20T05:00:00.000Z' })");
    const snake = run("formatWatchSummary({ slots_count: 4, from_hour: 8, to_hour: 23, days_mask: 31, horizon_days: 7, start_utc: '2099-11-20T05:00:00.000Z' })");
    assert.equal(camel, '2 ч · 08:00–23:00 · будни · ближ. 7 дн.');
    assert.equal(snake, camel);

    const today = run('todayStr()');
    const slotIso = `${today}T12:00:00.000Z`;
    run(`machines = [{ id: 1, name: 'М1' }]; applyDeepLinkFromSearch('?date=${today}&slot=${encodeURIComponent(slotIso)}')`);
    assert.equal(run('selectedDate'), today);
    assert.equal(run('pendingScrollToSlotUtc'), slotIso);
  });

  it('maybeShowPatchNote opens patch-note modal once per user and persists on close', () => {
    const { ctx, elements, run } = createFrontendContext();
    const calls = [];
    ctx.fetch = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ ok: true }) };
    };
    run("isDemo = false; currentUser = { telegram_id: 6001, seen_patch_version: null };");
    run('maybeShowPatchNote()');
    assert.equal(elements.get('patch-note-modal').classList.contains('open'), true);

    run('closePatchNoteModal(false)');
    assert.equal(elements.get('patch-note-modal').classList.contains('open'), false);
    assert.equal(run('currentUser.seen_patch_version'), run('PATCH_NOTE_VERSION'));
    assert.equal(calls.some(c => c.url === '/api/patch-note-seen'), true);

    // Calling maybeShowPatchNote again does not reopen it
    run('maybeShowPatchNote()');
    assert.equal(elements.get('patch-note-modal').classList.contains('open'), false);
  });

  it('removes quota indicator, tax-free badges, and unwanted wording from UI assets', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../../public/app.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '../../public/styles.css'), 'utf8');
    assert.doesNotMatch(html, /quota-indicator/);
    assert.doesNotMatch(css, /\.quota-indicator/);
    assert.doesNotMatch(appJs, /renderQuotaIndicator|без квоты|Уведомить соседей|Анонимное|анонимно/i);
    assert.doesNotMatch(html, /Анонимно|анонимное/i);
    assert.match(html, /id="patch-note-modal"/);
    assert.match(html, /id="bug-report-modal"/);
    assert.match(html, /id="open-bug-report-btn"/);
  });

  it('recordClientError caps buffer at 10 and collectBugReportContext gathers app telemetry', () => {
    const { run } = createFrontendContext();
    run(`
      for (let i = 0; i < 12; i++) recordClientError('api', 'Err #' + i);
      currentScreen = 'profile';
      selectedMachine = 1;
    `);
    const ctxObj = run('collectBugReportContext()');
    assert.equal(ctxObj.appVersion, run('PATCH_NOTE_VERSION'));
    assert.equal(ctxObj.screen, 'profile');
    assert.equal(ctxObj.selectedMachine, 1);
    assert.equal(ctxObj.recentErrors.length, 10);
    assert.equal(ctxObj.recentErrors[0].msg, 'Err #2');
    assert.equal(ctxObj.recentErrors[9].msg, 'Err #11');
  });

  it('public/index.html keeps single local app.js script and places #machine-tabs and #open-guide-btn inside .schedule-topbar', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');

    // (a) Exactly one local script tag: ./app.js
    const localScripts = [...html.matchAll(/<script\s+src="(\.\/[^"]+)"[^>]*><\/script>/g)].map(m => m[1]);
    assert.deepEqual(localScripts, ['./app.js']);

    // (b) Extract exact .schedule-topbar <div>...</div> block by tracking div nesting depth
    const startMatch = html.match(/<div\s+class="schedule-topbar">/);
    assert.ok(startMatch, '.schedule-topbar must exist');
    const startIdx = startMatch.index;
    const tagRe = /<\/?div\b[^>]*>/g;
    tagRe.lastIndex = startIdx;
    let depth = 0;
    let endIdx = -1;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
      if (m[0].startsWith('</')) depth -= 1;
      else depth += 1;
      if (depth === 0) {
        endIdx = m.index + m[0].length;
        break;
      }
    }
    assert.ok(endIdx > startIdx, 'matching closing </div> for .schedule-topbar must exist');
    const topbarHtml = html.slice(startIdx, endIdx);
    assert.match(topbarHtml, /id="machine-tabs"/);
    assert.match(topbarHtml, /id="open-guide-btn"/);
  });

  it('guide modal pre-selects active floor, switches floors without mutating schedule state, renders durationRangeMin/durationNote, sets data-machine, and closes via BackButton', () => {
    const { elements, triggerBackButton, run } = createFrontendContext();
    const demoMachines = [
      { id: 1, name: '3 этаж', active: 1, guide: MACHINE_GUIDES[1] },
      { id: 2, name: '5 этаж', active: 1, guide: MACHINE_GUIDES[2] },
    ];
    const keptSlot = '2099-11-20T07:00:00.000Z';
    run(`
      machines = ${JSON.stringify(demoMachines)};
      selectedMachine = 1;
      selectedSlots = ['${keptSlot}'];
      applyMachineTheme();
    `);

    assert.equal(elements.get('screen-schedule').dataset.machine, '1');
    assert.equal(elements.get('calendar-modal').dataset.machine, '1');

    // Open guide modal -> pre-selects active floor (1) and renders .guide-spin-note with 600/800
    run('openGuideModal()');
    assert.equal(elements.get('guide-modal').classList.contains('open'), true);
    assert.equal(elements.get('guide-modal').dataset.machine, '1');
    assert.equal(run('guideMachineId'), 1);
    const guide1Html = elements.get('guide-body').innerHTML;
    assert.match(guide1Html, /Хлопок 90°/);
    assert.match(guide1Html, /guide-spin-note danger/);
    assert.ok(guide1Html.indexOf('guide-spin-note danger') < guide1Html.indexOf('calc-ai-copy-row'));
    assert.doesNotMatch(guide1Html, /1–1,5 ч/);
    assert.match(guide1Html, /600/);
    assert.match(guide1Html, /800/);

    // Switch floor inside guide modal to machine 2 via click listener
    const floorTabsEl = elements.get('guide-floor-tabs');
    const clickHandlers = floorTabsEl.listeners.get('click') || [];
    assert.equal(clickHandlers.length, 1);
    const fakeTab2 = { dataset: { id: '2' } };
    floorTabsEl.contains = (node) => node === fakeTab2;
    clickHandlers[0]({
      target: { closest: (sel) => (sel === '.guide-floor-tab' ? fakeTab2 : null) },
      currentTarget: floorTabsEl,
    });

    assert.equal(run('guideMachineId'), 2);
    assert.equal(elements.get('guide-modal').dataset.machine, '2');
    assert.equal(run('selectedMachine'), 1, 'switching floor in guide must not mutate selectedMachine');
    assert.equal(elements.get('screen-schedule').dataset.machine, '1');
    assert.deepEqual(Array.from(run('selectedSlots')), [keptSlot], 'switching floor in guide must not mutate selectedSlots');

    // 5th-floor renders calculator mode (zero .guide-program-card), red spin banner at top, no 1200 spin, clean result card
    assert.equal(elements.get('guide-modal-title').textContent, 'Калькулятор стирки · 5 этаж');
    const guideBodyHtml = elements.get('guide-body').innerHTML;
    assert.doesNotMatch(guideBodyHtml, /guide-program-card/);
    assert.match(guideBodyHtml, /guide-spin-note danger/);
    assert.equal((guideBodyHtml.match(/class="guide-spin-note[\s"]/g) || []).length, 1);
    assert.ok(guideBodyHtml.indexOf('guide-spin-note danger') < guideBodyHtml.indexOf('calc-subtabs'));
    assert.doesNotMatch(guideBodyHtml, /data-calc-spin="1200"/);
    assert.doesNotMatch(guideBodyHtml, /calc-slots-bar|calc-result-mins|Впритык/);
    assert.match(guideBodyHtml, /✓ Точно/);
    assert.doesNotMatch(guideBodyHtml, /data-calc-action="reset"/);
    assert.doesNotMatch(guideBodyHtml, /calc-breakdown-row/);
    assert.match(guideBodyHtml, /id="calc-program-select"/);
    assert.match(guideBodyHtml, /calc-result-card/);
    assert.match(guideBodyHtml, /Eco 40-60/);
    assert.match(guideBodyHtml, /⏱ Калькулятор/);
    assert.match(guideBodyHtml, /🎛 Панель и фичи/);

    // UX-1: radio zero-minute change (anti_crease on mix_synthetics) shows Сбросить without breakdown clutter;
    // cotton + steam (>240m) shows ✓ Точно, breakdown + 4h banner; pillow + extra_rinse shows ~ Примерно
    run("resetCalcProgram(machines[1].guide.calculator.programs.find(p => p.id === 'mix_synthetics')); calcState.selectedOption = 'anti_crease'; renderGuideBody();");
    const antiCreaseHtml = elements.get('guide-body').innerHTML;
    assert.match(antiCreaseHtml, /data-calc-action="reset"/);
    assert.match(antiCreaseHtml, /✓ Точно/);
    assert.doesNotMatch(antiCreaseHtml, /calc-breakdown-row/);

    run("resetCalcProgram(machines[1].guide.calculator.programs.find(p => p.id === 'cotton')); calcState.steam = true; renderGuideBody();");
    const cottonSteamHtml = elements.get('guide-body').innerHTML;
    assert.match(cottonSteamHtml, /data-calc-action="reset"/);
    assert.match(cottonSteamHtml, /✓ Точно/);
    assert.match(cottonSteamHtml, /calc-breakdown-row/);
    assert.match(cottonSteamHtml, /Цикл дольше 4 ч — дневного лимита записи/);
    assert.doesNotMatch(cottonSteamHtml, /слот/i);

    run("resetCalcProgram(machines[1].guide.calculator.programs.find(p => p.id === 'pillow')); calcState.selectedOption = 'extra_rinse'; renderGuideBody();");
    assert.match(elements.get('guide-body').innerHTML, /~ Примерно/);

    // Switch to Panel & Features sub-tab -> single red spin banner at top (no duplicate), SVG icons, zero raw English IDs
    run("calcState.subTab = 'panel'; renderGuideBody();");
    const panelHtml = elements.get('guide-body').innerHTML;
    assert.equal((panelHtml.match(/class="guide-spin-note[\s"]/g) || []).length, 1);
    assert.match(panelHtml, /guide-spin-note danger/);
    assert.match(panelHtml, /<svg class="calc-svg-icon"/);
    assert.doesNotMatch(panelHtml, /🌊|👔/);
    assert.match(panelHtml, /800/);
    assert.match(panelHtml, /1000/);
    assert.match(panelHtml, /Блокировка от детей/);
    assert.match(panelHtml, /Без звука/);
    assert.match(panelHtml, /Дозагрузка белья/);
    assert.match(panelHtml, /calc-drawer-grid/);
    assert.match(panelHtml, /Детское, Экстра гигиена/);
    assert.match(panelHtml, /только если включена опция/);
    const panelText = panelHtml.replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(panelText, /\b(baby|extra_hygiene|cotton|speed_15|prewash|extra_rinse|anti_crease|none|maxSpin)\b/);

    // Confirm #guide-search-input is removed and patch note mentions new features without bugfix wording
    const indexHtml = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
    assert.doesNotMatch(indexHtml, /id="guide-search-input"/);
    assert.equal(run('PATCH_NOTE_VERSION'), '2026-12-04-v1.6');
    assert.match(indexHtml, /Калькулятор времени в кнопке «Режимы» \(5 этаж\)/);
    assert.match(indexHtml, /Скопировать конфиг для нейросети/);
    assert.match(indexHtml, /Выбор этажа для «Горящих слотов»/);
    assert.doesNotMatch(indexHtml, /Исправлены уведомления|белую полосу/);

    // Close via Telegram BackButton -> modal closes, original floor & slots preserved
    triggerBackButton();
    assert.equal(elements.get('guide-modal').classList.contains('open'), false);
    assert.equal(run('selectedMachine'), 1);
    assert.deepEqual(Array.from(run('selectedSlots')), [keptSlot]);
  });

  it('explicit defaultMachineId: tab switches, deep links, and Finder never overwrite it; first-boot modal and Profile picker update it', async () => {
    const { ctx, elements, localStorage, run } = createFrontendContext();
    await run('Promise.resolve()');
    const demoMachines = [
      { id: 1, name: '3 этаж', active: 1, guide: MACHINE_GUIDES[1] },
      { id: 2, name: '5 этаж', active: 1, guide: MACHINE_GUIDES[2] },
    ];
    const prefPatches = [];
    ctx.fetch = async (url, options = {}) => {
      if (url === '/api/machines') {
        return { ok: true, json: async () => ({ ok: true, machines: demoMachines }) };
      }
      if (url === '/api/preferences' && options.method === 'PATCH') {
        prefPatches.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ ok: true, defaultMachineId: JSON.parse(options.body).defaultMachineId }) };
      }
      if (url.startsWith('/api/schedule')) {
        return { ok: true, json: async () => ({ ok: true, slots: [] }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    };

    // 1) No stored default -> loadMachines provisionally selects room-nearest (room 508 -> floor 5 / id 2),
    //    and maybeShowDefaultMachinePrompt() opens #default-machine-modal
    run("isDemo = false; currentUser = { telegram_id: 7101, display_name: 'Илья', room: '508', default_machine_id: null };");
    await run('loadMachines()');
    assert.equal(run('defaultMachineId'), null);
    assert.equal(run('selectedMachine'), 2);
    assert.equal(elements.get('screen-schedule').dataset.machine, '2');

    assert.equal(run('maybeShowDefaultMachinePrompt()'), true);
    assert.equal(elements.get('default-machine-modal').classList.contains('open'), true);
    assert.match(elements.get('default-machine-options').innerHTML, /Ближе к вашей комнате/);

    // Tapping floor 1 card in #default-machine-modal saves defaultMachineId = 1
    const optsEl = elements.get('default-machine-options');
    const optHandlers = optsEl.listeners.get('click') || [];
    const fakeCard1 = { dataset: { id: '1' } };
    optsEl.contains = (n) => n === fakeCard1;
    await optHandlers[0]({
      target: { closest: (sel) => (sel === '.default-machine-option' ? fakeCard1 : null) },
      currentTarget: optsEl,
    });
    assert.equal(elements.get('default-machine-modal').classList.contains('open'), false);
    assert.equal(run('defaultMachineId'), 1);
    assert.equal(localStorage.getItem('laundry_default_machine_id'), '1');
    assert.equal(prefPatches.length, 1);
    assert.equal(prefPatches[0].defaultMachineId, 1);

    // 2) Switching #machine-tabs to 2 updates selectedMachine & theme WITHOUT overwriting defaultMachineId
    const tabsEl = elements.get('machine-tabs');
    const tabHandlers = tabsEl.listeners.get('click') || [];
    const fakeTab2 = { dataset: { id: '2' } };
    tabsEl.contains = (n) => n === fakeTab2;
    tabHandlers[0]({
      target: { closest: (sel) => (sel === '.machine-tab' ? fakeTab2 : null) },
      currentTarget: tabsEl,
    });
    assert.equal(run('selectedMachine'), 2);
    assert.equal(elements.get('screen-schedule').dataset.machine, '2');
    assert.equal(elements.get('calendar-modal').dataset.machine, '2');
    assert.equal(run('defaultMachineId'), 1);
    assert.equal(localStorage.getItem('laundry_default_machine_id'), '1');

    // 3) ?machineId=2 deep link overrides session selectedMachine without overwriting laundry_default_machine_id
    run('selectedMachine = 1;');
    run("applyDeepLinkFromSearch('?machineId=2')");
    assert.equal(run('selectedMachine'), 2);
    assert.equal(localStorage.getItem('laundry_default_machine_id'), '1');

    // 4) Profile #profile-default-machine-tabs updates defaultMachineId via PATCH /api/preferences
    const profTabsEl = elements.get('profile-default-machine-tabs');
    const profHandlers = profTabsEl.listeners.get('click') || [];
    const fakeProfBtn2 = { dataset: { id: '2' } };
    profTabsEl.contains = (n) => n === fakeProfBtn2;
    await profHandlers[0]({
      target: { closest: (sel) => (sel === '.default-machine-profile-btn' ? fakeProfBtn2 : null) },
      currentTarget: profTabsEl,
    });
    assert.equal(run('defaultMachineId'), 2);
    assert.equal(localStorage.getItem('laundry_default_machine_id'), '2');
    assert.equal(prefPatches.length, 2);
    assert.equal(prefPatches[1].defaultMachineId, 2);
  });

  it('starts on today and the saved floor, restores them after Moscow midnight, and keeps unfinished bookings', async () => {
    const { ctx, localStorage, run } = createFrontendContext();
    await run('Promise.resolve()');
    const user = { telegram_id: 7101, room: '508', default_machine_id: 1 };
    const machines = [{ id: 1, name: '3 этаж' }, { id: 2, name: '5 этаж' }];
    const requests = [];
    ctx.fetch = async (url) => {
      requests.push(url);
      const payload = {
        '/api/me': { user },
        '/api/machines': { machines },
        '/api/preferences': { defaultMachineId: 2 },
      }[url] || {};
      return { ok: true, json: async () => ({ ok: true, ...payload }) };
    };
    localStorage.setItem('laundry_default_machine_id', '2');
    ctx.clock = '2026-12-04T20:59:59Z';
    run(`
      isDemo = false;
      currentUser = ${JSON.stringify(user)};
      todayStr = () => localDateMoscow(clock);
      startAutoRefresh = () => { refreshTimer = 1; };
    `);
    await run('openInitialSchedule()');
    assert.equal(run('selectedMachine'), 1);
    assert.equal(run('selectedDate'), '2026-12-04');

    run("applyDeepLinkFromSearch('?date=2026-12-04&machineId=2')");
    await run('resumeApp()');
    assert.equal(run('selectedMachine'), 2);
    ctx.clock = '2026-12-04T21:00:00Z';
    await run('resumeApp()');
    assert.equal(run('selectedMachine'), 1);
    assert.equal(run('selectedDate'), '2026-12-05');
    assert.ok(requests.includes('/api/schedule?date=2026-12-05&machine_id=1'));

    run("selectedMachine = 2; selectedSlots = ['2026-12-06T08:00:00Z'];");
    ctx.clock = '2026-12-05T21:00:00Z';
    await run('resumeApp()');
    assert.equal(run('selectedMachine'), 2);
    assert.equal(run('selectedDate'), '2026-12-05');
    assert.deepEqual(Array.from(run('selectedSlots')), ['2026-12-06T08:00:00Z']);
  });

  it('pins guide programs above other programs and stores favorites per account', () => {
    const { elements, run } = createFrontendContext();
    run(`
      currentUser = { telegram_id: 7101 };
      machines = [{ id: 1, guide: ${JSON.stringify(MACHINE_GUIDES[1])} }];
      selectedMachine = 1;
      openGuideModal();
    `);
    const body = elements.get('guide-body');
    const toggle = key => body.listeners.get('click')[0]({
      target: { closest: selector => selector === '[data-guide-favorite]' ? { dataset: { guideFavorite: key } } : null },
      currentTarget: body,
    });
    const orderedPrograms = () => Array.from(body.innerHTML.matchAll(/data-guide-favorite="([^"]+)"/g), match => match[1]);
    const original = orderedPrograms();
    toggle('mini-30');
    toggle('hand-wash');
    assert.deepEqual(orderedPrograms().slice(0, 3), ['mini-30', 'hand-wash', 'cotton-90']);
    assert.match(body.innerHTML, /data-guide-favorite="mini-30"\s+[^>]*aria-pressed="true"/);

    run('currentUser = { telegram_id: 7102 }; renderGuideBody();');
    assert.deepEqual(orderedPrograms(), original);
    run('currentUser = { telegram_id: 7101 }; renderGuideBody();');
    assert.deepEqual(orderedPrograms().slice(0, 2), ['mini-30', 'hand-wash']);
    toggle('mini-30');
    assert.deepEqual(orderedPrograms(), ['hand-wash', ...original.filter(key => key !== 'hand-wash')]);
  });

  it('saves and restores multiple calculator configurations, including cold water, zero spin, and no extra option', () => {
    const { elements, localStorage, run } = createFrontendContext();
    run(`
      currentUser = { telegram_id: 7101 };
      machines = [{ id: 2, guide: ${JSON.stringify(MACHINE_GUIDES[2])} }];
      selectedMachine = 2;
      openGuideModal();
      const cotton = machines[0].guide.calculator.programs.find(p => p.id === 'cotton');
      resetCalcProgram(cotton);
      Object.assign(calcState, { temp: 0, spin: 0, timeSave: true, steam: true, selectedOption: null });
      renderGuideBody();
    `);
    const body = elements.get('guide-body');
    const action = (name, presetKey) => body.listeners.get('click')[0]({
      target: { closest: selector => selector === '[data-calc-action]' ? { dataset: { calcAction: name, presetKey } } : null },
    });
    action('toggle-preset');
    const key = run('getCalcConfigKey(cotton, calcState)');
    const stored = () => JSON.parse(localStorage.getItem('laundry_wash_favorites:7101:2'));
    const [saved] = stored();
    assert.deepEqual(saved, { programId: 'cotton', temp: 0, spin: 0, timeSave: true, steam: true, selectedOption: null });

    run('closeGuideModal(); resetCalcProgram(cotton); openGuideModal();');
    action('toggle-preset');
    assert.equal(stored().length, 2);
    action('apply-preset', key);
    assert.equal(run('getCalcConfigKey(cotton, calcState)'), key);
    assert.match(body.innerHTML, /data-calc-action="toggle-preset" aria-pressed="true"/);
    action('remove-preset', key);
    assert.equal(stored().length, 1);
    assert.doesNotMatch(body.innerHTML, /data-calc-action="toggle-preset" aria-pressed="true"/);
  });

  it('.finder-book-btn confirms via showConfirmModal, posts /api/book, and leaves laundry_default_machine_id intact', async () => {
    const { ctx, elements, localStorage, run } = createFrontendContext();
    await run('Promise.resolve()');
    localStorage.setItem('laundry_default_machine_id', '1');

    const bookCalls = [];
    ctx.fetch = async (url, options = {}) => {
      if (url === '/api/book' && options.method === 'POST') {
        bookCalls.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ ok: true, booking: { id: 'finder-b1' }, watchClosed: false }) };
      }
      if (url === '/api/my-bookings') {
        return { ok: true, json: async () => ({ ok: true, bookings: [] }) };
      }
      if (url.startsWith('/api/schedule')) {
        return { ok: true, json: async () => ({ ok: true, slots: [] }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    };

    const slotStarts = ['2099-11-20T07:00:00.000Z', '2099-11-20T07:30:00.000Z'];
    const finderWin = {
      machineId: 2,
      machineName: '5 этаж',
      slotStarts,
      startUtc: slotStarts[0],
      endUtc: '2099-11-20T08:00:00.000Z',
      pickStartUtc: slotStarts[0],
      pickEndUtc: '2099-11-20T08:00:00.000Z',
      dayLabel: 'пт, 20 нояб.',
    };

    run(`
      currentUser = { telegram_id: 7001, display_name: 'Иван', room: '505', default_machine_id: 1 };
      defaultMachineId = 1;
      machines = [
        { id: 1, name: '3 этаж', active: 1 },
        { id: 2, name: '5 этаж', active: 1 },
      ];
      selectedMachine = 1;
      lastFinderWindows = ${JSON.stringify([finderWin])};
    `);

    const listEl = elements.get('finder-windows-list');
    const handlers = listEl.listeners.get('click') || [];
    assert.equal(handlers.length, 1);

    const fakeBookBtn = { dataset: { finderIdx: '0' }, disabled: false };
    const clickPromise = handlers[0]({
      target: {
        closest: (sel) => (sel === '.finder-book-btn' ? fakeBookBtn : null),
      },
      currentTarget: listEl,
    });

    // Confirm modal is open with floor label
    assert.equal(elements.get('modal').classList.contains('open'), true);
    assert.match(elements.get('modal-text').innerHTML, /5 этаж/);

    // Confirm booking
    elements.get('modal-ok').onclick();
    await clickPromise;

    assert.equal(bookCalls.length, 1);
    assert.equal(bookCalls[0].machineId, 2);
    assert.deepEqual(bookCalls[0].slotStarts, slotStarts);
    assert.equal(run('selectedMachine'), 2);
    assert.equal(elements.get('screen-schedule').dataset.machine, '2');
    assert.equal(localStorage.getItem('laundry_default_machine_id'), '1');
  });

  it('hot-slot notification checkbox defaults to checked in cancel and reschedule confirmation modals', async () => {
    const appJs = fs.readFileSync(path.join(__dirname, '../../public/app.js'), 'utf8');
    // All 3 hot-slot modals (schedule cancel, reschedule freeing hot slot, My Bookings cancel) default to checked
    const checkedMatches = appJs.match(/defaultChecked:\s*true/g) || [];
    assert.equal(checkedMatches.length, 3);
    assert.doesNotMatch(appJs, /defaultChecked:\s*false/);

    // Exercise live showConfirmModal with defaultChecked: true -> checkbox is checked and resolves checked: true
    const { elements, run } = createFrontendContext();
    const promise = run(`showConfirmModal('Отмена записи', 'Отменить запись?', {
      returnDetails: true,
      checkbox: { label: 'Уведомить об отмене (12:00–13:00)', defaultChecked: true },
    })`);
    const cb = elements.get('modal-checkbox');
    assert.equal(cb.checked, true);
    elements.get('modal-ok').onclick();
    const res = await promise;
    assert.equal(res.confirmed, true);
    assert.equal(res.checked, true);
  });

  it('Finder UI supports "Обе (3 этаж и 5 этаж)" default option, omits machineId on search, sends anyMachine on watch, and renders .finder-floor-badge', async () => {
    const { ctx, elements, run } = createFrontendContext();
    await run('Promise.resolve()');

    const requests = [];
    ctx.fetch = async (url, options = {}) => {
      requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
      if (url.startsWith('/api/availability') && (!options.method || options.method === 'GET')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            windows: [
              {
                machineId: 1,
                machineName: '3 этаж',
                slotStarts: ['2099-11-20T07:00:00.000Z', '2099-11-20T07:30:00.000Z'],
                startUtc: '2099-11-20T07:00:00.000Z',
                endUtc: '2099-11-20T08:00:00.000Z',
                dayLabel: 'пт, 20 нояб.',
              },
              {
                machineId: 2,
                machineName: '5 этаж',
                slotStarts: ['2099-11-20T08:00:00.000Z', '2099-11-20T08:30:00.000Z'],
                startUtc: '2099-11-20T08:00:00.000Z',
                endUtc: '2099-11-20T09:00:00.000Z',
                dayLabel: 'пт, 20 нояб.',
              },
            ],
          }),
        };
      }
      if (url === '/api/availability' && options.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            alreadyAvailable: false,
            watch: { anyMachine: true, any_machine: 1, machineId: 'all', slotsCount: 4, fromHour: 8, toHour: 23, daysMask: 127, horizonDays: 7 },
          }),
        };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    };

    run(`
      currentUser = { telegram_id: 7201, display_name: 'Алина', room: '305' };
      machines = [
        { id: 1, name: '3 этаж', active: 1 },
        { id: 2, name: '5 этаж', active: 1 },
      ];
      selectedMachine = 1;
      activeWatch = null;
      openFinderModal();
    `);

    const selEl = elements.get('finder-machine');
    assert.match(selEl.innerHTML, /<option value="all">Обе \(3 этаж и 5 этаж\)<\/option>/);
    assert.equal(selEl.value, 'all');
    run("document.getElementById('finder-slots').value = '4';");

    // runFinderSearch omits machineId when 'all' is selected and renders .finder-floor-badge
    await run('runFinderSearch()');
    const getReq = requests.find(r => r.method === 'GET' && r.url.startsWith('/api/availability'));
    assert.ok(getReq);
    assert.equal(getReq.url.includes('machineId='), false);

    const listHtml = elements.get('finder-windows-list').innerHTML;
    assert.match(listHtml, /finder-floor-badge/);
    assert.match(listHtml, /3 этаж/);
    assert.match(listHtml, /5 этаж/);

    // saveFinderWatch sends { machineId: 'all', anyMachine: true }
    await run('saveFinderWatch(true)');
    const postReq = requests.find(r => r.method === 'POST' && r.url === '/api/availability');
    assert.ok(postReq);
    assert.equal(postReq.body.machineId, 'all');
    assert.equal(postReq.body.anyMachine, true);
  });

  it('calculateWashDuration covers all 15 program defaults, cotton/easy_care/wool/spin_drain edge cases, and tight boundaries', () => {
    const { run } = createFrontendContext();
    const calc = MACHINE_GUIDES[2].calculator;
    const deltas = calc.durationDeltasMinutes;
    const byId = new Map(calc.programs.map(p => [p.id, p]));

    const evalCalc = (prog, params) => run(
      `calculateWashDuration(${JSON.stringify(prog)}, ${JSON.stringify(params)}, ${JSON.stringify(deltas)})`
    );

    // 1. All 15 program defaults: exact defaultMinutes, slots = ceil(min/30), isExact = true
    assert.equal(calc.programs.length, 15);
    for (const prog of calc.programs) {
      const defaults = {
        temp: prog.defaultTemp,
        timeSave: false,
        steam: prog.steamMode === 'always',
        spin: null,
        selectedOption: prog.defaultOption ?? null,
      };
      const r = evalCalc(prog, defaults);
      assert.equal(r.minutes, prog.defaultMinutes, `default minutes for ${prog.id}`);
      assert.equal(r.slots, Math.ceil(prog.defaultMinutes / 30), `default slots for ${prog.id}`);
      assert.equal(r.isExact, true, `default isExact for ${prog.id}`);
      assert.equal(r.changed.length, 0, `default changed for ${prog.id}`);
    }

    // 2. Cotton edge cases (radio selectedOption + exact 30°C timeSave + estimated 20°C timeSave)
    const cotton = byId.get('cotton');
    const cDefault = evalCalc(cotton, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(cDefault.minutes, 218);
    assert.equal(cDefault.slots, 8);
    assert.equal(cDefault.isExact, true);

    const cNoRinse = evalCalc(cotton, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: null });
    assert.equal(cNoRinse.minutes, 200);
    assert.equal(cNoRinse.slots, 7);
    assert.equal(cNoRinse.isExact, true);

    const cAntiCrease = evalCalc(cotton, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'anti_crease' });
    assert.equal(cAntiCrease.minutes, 200);
    assert.equal(cAntiCrease.isExact, true);

    // Radio prewash replaces default extra_rinse -> +20 - 18 = +2 -> 220 min, exact
    const cPrewash = evalCalc(cotton, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'prewash' });
    assert.equal(cPrewash.minutes, 220);
    assert.equal(cPrewash.changed.length, 1);
    assert.equal(cPrewash.isExact, true);

    // Steam on with default extra_rinse -> 264 min -> 9 slots (NOT capped at 8), exact
    const cSteam = evalCalc(cotton, { temp: 40, timeSave: false, steam: true, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(cSteam.minutes, 264);
    assert.equal(cSteam.slots, 9);
    assert.equal(cSteam.isExact, true);

    // temp 30 + timeSave -> 81 min, EXACT (special measured combo)
    const c30Ts = evalCalc(cotton, { temp: 30, timeSave: true, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(c30Ts.minutes, 81);
    assert.equal(c30Ts.slots, 3);
    assert.equal(c30Ts.isExact, true);

    // temp 20 + timeSave -> 71 min, approx
    const c20Ts = evalCalc(cotton, { temp: 20, timeSave: true, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(c20Ts.minutes, 71);
    assert.equal(c20Ts.slots, 3);
    assert.equal(c20Ts.isExact, false);

    // temp 40 + timeSave -> 133, exact
    const c40Ts = evalCalc(cotton, { temp: 40, timeSave: true, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(c40Ts.minutes, 133);
    assert.equal(c40Ts.slots, 5);
    assert.equal(c40Ts.isExact, true);

    // temp 40 + timeSave + extra_rinse off -> 115, approx
    const c40TsNoRinse = evalCalc(cotton, { temp: 40, timeSave: true, steam: false, spin: null, selectedOption: null });
    assert.equal(c40TsNoRinse.minutes, 115);
    assert.equal(c40TsNoRinse.slots, 4);
    assert.equal(c40TsNoRinse.isExact, false);
    assert.equal(c40TsNoRinse.isTightBoundary, true);

    // 3. Per-program extra_rinse deltas, baby 90°C, easy_care + steam, wool/spin_drain
    const mix = byId.get('mix_synthetics');
    const mixRinse = evalCalc(mix, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(mixRinse.minutes, 155);
    assert.equal(mixRinse.isExact, true);

    const shirts = byId.get('shirts');
    const shirtsRinse = evalCalc(shirts, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(shirtsRinse.minutes, 88);
    assert.equal(shirtsRinse.isExact, true);

    const speed15 = byId.get('speed_15');
    const speed15Rinse = evalCalc(speed15, { temp: 20, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(speed15Rinse.minutes, 21);
    assert.equal(speed15Rinse.isExact, true);

    const pillow = byId.get('pillow');
    const pillowRinse = evalCalc(pillow, { temp: 30, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' });
    assert.equal(pillowRinse.minutes, 80);
    assert.equal(pillowRinse.isExact, false);

    const baby = byId.get('baby');
    const baby90 = evalCalc(baby, { temp: 90, timeSave: false, steam: true, spin: null, selectedOption: null });
    assert.equal(baby90.minutes, 160);
    assert.equal(baby90.isExact, true);

    const easyCare = byId.get('easy_care');
    const ecSteam = evalCalc(easyCare, { temp: 40, timeSave: false, steam: true, spin: null, selectedOption: null });
    assert.equal(ecSteam.minutes, 104);
    assert.equal(ecSteam.slots, 4);
    assert.equal(ecSteam.isExact, true);

    const ecSpin0 = evalCalc(easyCare, { temp: 40, timeSave: false, steam: false, spin: 0, selectedOption: null });
    assert.equal(ecSpin0.minutes, 49);
    assert.equal(ecSpin0.slots, 2);
    assert.equal(ecSpin0.isExact, true);

    const wool = byId.get('wool_handwash');
    const woolSpin0 = evalCalc(wool, { temp: 30, timeSave: false, steam: false, spin: 0, selectedOption: null });
    assert.equal(woolSpin0.minutes, 49);
    assert.equal(woolSpin0.slots, 2);
    assert.equal(woolSpin0.isExact, false);

    // Selecting spin === program.maxSpin is the default spin and must remain exact
    const speed15MaxSpin = evalCalc(speed15, { temp: 20, timeSave: false, steam: false, spin: 800, selectedOption: null });
    assert.equal(speed15MaxSpin.minutes, 15);
    assert.equal(speed15MaxSpin.isExact, true);
    assert.deepEqual(Array.from(speed15MaxSpin.changed), []);

    const woolMaxSpin = evalCalc(wool, { temp: 30, timeSave: false, steam: false, spin: 600, selectedOption: null });
    assert.equal(woolMaxSpin.minutes, 55);
    assert.equal(woolMaxSpin.isExact, true);

    const cotton30TsMaxSpin = evalCalc(cotton, { temp: 30, timeSave: true, steam: false, spin: 1200, selectedOption: 'extra_rinse' });
    assert.equal(cotton30TsMaxSpin.minutes, 81);
    assert.equal(cotton30TsMaxSpin.isExact, true);

    const spinDrain = byId.get('spin_drain');
    const sdSpin0 = evalCalc(spinDrain, { temp: null, timeSave: false, steam: false, spin: 0, selectedOption: null });
    assert.equal(sdSpin0.minutes, 2);
    assert.equal(sdSpin0.slots, 1);
    assert.equal(sdSpin0.isExact, false);

    // Unsupported/unmapped temp on a verified.temps: true program must NOT certify isExact: true
    const speed15Valid40 = evalCalc(speed15, { temp: 40, timeSave: false, steam: false, spin: null, selectedOption: null });
    assert.equal(speed15Valid40.minutes, 30);
    assert.equal(speed15Valid40.isExact, true);
    const speed15Unsupported90 = evalCalc(speed15, { temp: 90, timeSave: false, steam: false, spin: null, selectedOption: null });
    assert.equal(speed15Unsupported90.minutes, 15);
    assert.equal(speed15Unsupported90.isExact, false);

    // 4. Tight boundary check: 24 -> false, 25 -> true, 30 -> true, 31 -> false
    const makeDummy = (m) => ({
      id: 'dummy',
      defaultMinutes: m,
      temps: [],
      defaultTemp: null,
      tempMinutes: null,
      spinOffDelta: -9,
      steamMode: 'none',
      timeSave: false,
      options: { prewash: false, extra_rinse: false, anti_crease: false },
      defaultOptions: [],
      verified: { defaultMinutes: true },
    });
    assert.equal(evalCalc(makeDummy(24), {}).isTightBoundary, false);
    assert.equal(evalCalc(makeDummy(25), {}).isTightBoundary, true);
    assert.equal(evalCalc(makeDummy(30), {}).isTightBoundary, true);
    assert.equal(evalCalc(makeDummy(31), {}).isTightBoundary, false);
  });

  it('real toast() cancels previous timer and stays visible for full new duration', () => {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    const clearedIds = [];
    const fakeSetTimeout = (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, runAt: now + ms });
      return id;
    };
    const fakeClearTimeout = (id) => {
      clearedIds.push(id);
      timers.delete(id);
    };
    const advance = (ms) => {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.runAt <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    };

    const { elements, run } = createFrontendContext({
      overrideToast: false,
      customSetTimeout: fakeSetTimeout,
      customClearTimeout: fakeClearTimeout,
    });

    const baseTimers = timers.size;
    run("toast('first')");
    const toastEl = elements.get('toast');
    const firstToastTimerId = run('toastTimer');
    assert.equal(toastEl.classList.contains('show'), true);
    assert.equal(toastEl.textContent, 'first');
    assert.equal(timers.size, baseTimers + 1);

    // Advance near expiry (2500ms of 2800ms), then trigger a second toast
    advance(2500);
    assert.equal(toastEl.classList.contains('show'), true);

    run("toast('second message')");
    const secondToastTimerId = run('toastTimer');
    assert.ok(clearedIds.includes(firstToastTimerId), 'previous toast timer must be cancelled');
    assert.equal(timers.has(firstToastTimerId), false);
    assert.equal(timers.has(secondToastTimerId), true);
    assert.equal(toastEl.textContent, 'second message');
    assert.equal(toastEl.classList.contains('show'), true);

    // Advancing past first timer's original deadline (500ms) must NOT hide the toast
    advance(500);
    assert.equal(toastEl.classList.contains('show'), true);

    // Advancing past second timer's full duration hides the toast
    advance(2500);
    assert.equal(toastEl.classList.contains('show'), false);
  });

  it('limit error strings across src/ and public/app.js contain zero occurrences of "не учитываются"', () => {
    const repoRoot = path.join(__dirname, '..', '..');
    const filesToCheck = [
      'src/invariants.js',
      'src/time.js',
      'src/worker.js',
      'public/app.js',
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.doesNotMatch(content, /не учитываются/i, `${rel} must not contain "не учитываются"`);
    }
  });

  it('buildMachineAiConfig builds ultra-compact pure Russian specs for both Floor 5 (15 programs) and Floor 3 (13 programs) without floor/slot/water/energy/English dupes', () => {
    const { run } = createFrontendContext();

    // Floor 5
    const cfg5 = run(`buildMachineAiConfig(${JSON.stringify(MACHINE_GUIDES[2])})`);
    assert.equal(typeof cfg5, 'string');
    assert.ok(cfg5.length >= 1200 && cfg5.length < 3200, `Floor 5 config length unexpected: ${cfg5.length}`);
    assert.doesNotMatch(cfg5, /этаж|floor|слот|slot|кВт|kWh|83 л|83L|Cotton \(|1200|не ниже 133/i);
    assert.ok(cfg5.includes('30°→81 мин (точно)'));
    assert.ok(cfg5.includes('40°→133 мин (точно)'));
    assert.ok(cfg5.includes('0/20°→≈71 мин'));
    assert.ok(cfg5.includes('максимум одна опция'));
    assert.ok(cfg5.includes('Доп.пол. +16'));
    assert.ok(cfg5.includes('Доп.пол. +13'));
    assert.ok(cfg5.includes('Доп.пол. +6'));
    assert.ok(cfg5.includes('Доп.пол. +15≈'));
    for (const prog of MACHINE_GUIDES[2].calculator.programs) {
      assert.ok(cfg5.includes(prog.nameRu), `Floor 5 config must include ${prog.nameRu}`);
    }
    for (const token of ['Gorenje G200 SimpliCare', '218', '129', '139', '133', '−18', '15', '20', '30', '−9', '−6', '≈', '800', '1000', 'Пар +46', '90°:160']) {
      assert.ok(cfg5.includes(token), `Floor 5 config must include ${token}`);
    }
    const cfg5Lines = cfg5.split('\n');
    const cfg5HeaderIdx = cfg5Lines.findIndex(l => l.startsWith('Режимы ('));
    assert.ok(cfg5HeaderIdx !== -1);
    const cfg5Rows = cfg5Lines.slice(cfg5HeaderIdx + 1).filter(Boolean);
    assert.equal(cfg5Rows.length, 15);
    for (const row of cfg5Rows) {
      const cols = row.split(' ; ');
      assert.equal(cols.length, 6, `Floor 5 row must have 6 columns: ${row}`);
      assert.ok(cols.every(c => c.trim().length > 0), `Floor 5 row has empty column: ${row}`);
    }

    // Floor 3
    const cfg3 = run(`buildMachineAiConfig(${JSON.stringify(MACHINE_GUIDES[1])})`);
    assert.equal(typeof cfg3, 'string');
    assert.ok(cfg3.length >= 400 && cfg3.length < 1500, `Floor 3 config length unexpected: ${cfg3.length}`);
    assert.doesNotMatch(cfg3, /этаж|floor|слот|slot|кВт|kWh|83 л|83L|1–1,5 ч/i);
    assert.ok(cfg3.includes('Машина: до 6 кг'));
    assert.ok(cfg3.includes('рек. 600, макс. 800'));
    for (const prog of MACHINE_GUIDES[1].programs) {
      assert.ok(cfg3.includes(prog.name), `Floor 3 config must include ${prog.name}`);
      assert.ok(cfg3.includes(` ; ${prog.durationMin} ; `), `Floor 3 config must include ${prog.durationMin}`);
    }
    const cfg3Lines = cfg3.split('\n');
    const cfg3HeaderIdx = cfg3Lines.findIndex(l => l.startsWith('Режимы ('));
    assert.ok(cfg3HeaderIdx !== -1);
    const cfg3Rows = cfg3Lines.slice(cfg3HeaderIdx + 1).filter(Boolean);
    assert.equal(cfg3Rows.length, 13);
    for (const row of cfg3Rows) {
      const cols = row.split(' ; ');
      assert.equal(cols.length, 5, `Floor 3 row must have 5 columns: ${row}`);
      assert.ok(cols.every(c => c.trim().length > 0), `Floor 3 row has empty column: ${row}`);
    }
  });

  it('copy-ai and ? help toggle work on BOTH Floor 3 and Floor 5, ChatGPT badge is removed, and fallbacks/race/cleanup work', async () => {
    const demoMachines = [
      { id: 1, name: '3 этаж', active: 1, guide: MACHINE_GUIDES[1] },
      { id: 2, name: '5 этаж', active: 1, guide: MACHINE_GUIDES[2] },
    ];
    const fakeCopyBtn = { dataset: { calcAction: 'copy-ai' } };
    const fakeHelpBtn = { dataset: { calcAction: 'toggle-ai-help' } };

    // 1. Primary path: works on BOTH Floor 3 and Floor 5; no ChatGPT badge; ? button toggles help
    const copiedTexts = [];
    const env1 = createFrontendContext({
      customNavigator: {
        clipboard: {
          writeText: async (text) => { copiedTexts.push(text); },
        },
      },
    });
    env1.run(`machines = ${JSON.stringify(demoMachines)}; selectedMachine = 1; openGuideModal();`);
    const bodyEl1 = env1.elements.get('guide-body');
    const clickHandlers1 = bodyEl1.listeners.get('click') || [];

    // Floor 3 renders copy row + ? button, without ChatGPT badge
    assert.match(bodyEl1.innerHTML, /data-calc-action="copy-ai"/);
    assert.match(bodyEl1.innerHTML, /data-calc-action="toggle-ai-help"/);
    assert.doesNotMatch(bodyEl1.innerHTML, /ChatGPT/);

    // Toggle ? on Floor 3
    clickHandlers1[0]({
      target: { closest: (sel) => (sel === '[data-calc-action]' ? fakeHelpBtn : null) },
      currentTarget: bodyEl1,
    });
    assert.match(bodyEl1.innerHTML, /Копирует компактный конфиг стиральной машины/);

    // Click copy-ai on Floor 3 -> copies 3rd-floor config
    clickHandlers1[0]({
      target: { closest: (sel) => (sel === '[data-calc-action]' ? fakeCopyBtn : null) },
      currentTarget: bodyEl1,
    });
    await new Promise(r => setImmediate(r));
    assert.equal(copiedTexts.length, 1);
    assert.match(copiedTexts[0], /Машина: до 6 кг/);
    assert.ok(env1.toasts.some(t => /Конфиг скопирован — можно вставлять в нейросеть/.test(t)));
    assert.match(bodyEl1.innerHTML, /Скопировано в буфер/);

    // Switch to Floor 5 -> copy row + ? button present, no ChatGPT badge, copies 5th-floor config
    env1.run('clearCalcCopyFeedback(); guideMachineId = 2; renderGuideModal();');
    assert.match(bodyEl1.innerHTML, /data-calc-action="copy-ai"/);
    assert.match(bodyEl1.innerHTML, /data-calc-action="toggle-ai-help"/);
    assert.doesNotMatch(bodyEl1.innerHTML, /ChatGPT/);
    assert.doesNotMatch(bodyEl1.innerHTML, /Копирует компактный конфиг стиральной машины/);

    clickHandlers1[0]({
      target: { closest: (sel) => (sel === '[data-calc-action]' ? fakeCopyBtn : null) },
      currentTarget: bodyEl1,
    });
    await new Promise(r => setImmediate(r));
    assert.equal(copiedTexts.length, 2);
    assert.match(copiedTexts[1], /Gorenje G200 SimpliCare/);
    assert.match(bodyEl1.innerHTML, /Скопировано в буфер/);

    // 2. Fallback path A: clipboard rejects, execCommand('copy') succeeds
    let execCalled = 0;
    const env2 = createFrontendContext({
      customNavigator: {
        clipboard: {
          writeText: async () => { throw new Error('denied'); },
        },
      },
      customExecCommand: (cmd) => {
        if (cmd === 'copy') execCalled++;
        return true;
      },
    });
    env2.run(`machines = ${JSON.stringify(demoMachines)}; selectedMachine = 2; openGuideModal();`);
    const bodyEl2 = env2.elements.get('guide-body');
    const clickHandlers2 = bodyEl2.listeners.get('click') || [];
    clickHandlers2[0]({
      target: { closest: (sel) => (sel === '[data-calc-action]' ? fakeCopyBtn : null) },
      currentTarget: bodyEl2,
    });
    await new Promise(r => setImmediate(r));
    assert.equal(execCalled, 1);
    assert.ok(env2.toasts.some(t => /Конфиг скопирован — можно вставлять в нейросеть/.test(t)));
    assert.doesNotMatch(bodyEl2.innerHTML, /calc-ai-fallback-text/);

    // 3. Fallback path B: clipboard rejects AND execCommand returns false -> renders inline fallback textarea
    const env3 = createFrontendContext({
      customNavigator: {
        clipboard: {
          writeText: async () => { throw new Error('denied'); },
        },
      },
      customExecCommand: () => false,
    });
    env3.run(`machines = ${JSON.stringify(demoMachines)}; selectedMachine = 2; openGuideModal();`);
    const bodyEl3 = env3.elements.get('guide-body');
    const clickHandlers3 = bodyEl3.listeners.get('click') || [];
    clickHandlers3[0]({
      target: { closest: (sel) => (sel === '[data-calc-action]' ? fakeCopyBtn : null) },
      currentTarget: bodyEl3,
    });
    await new Promise(r => setImmediate(r));
    assert.match(bodyEl3.innerHTML, /calc-ai-fallback-text/);
    assert.match(bodyEl3.innerHTML, /Gorenje G200 SimpliCare/);
    assert.ok(env3.toasts.some(t => /Не удалось скопировать автоматически/.test(t)));

    // 4. Async race guard: closing modal while clipboard promise is pending cancels state mutation and toast
    let resolvePendingCopy = null;
    const env4 = createFrontendContext({
      customNavigator: {
        clipboard: {
          writeText: () => new Promise(resolve => { resolvePendingCopy = resolve; }),
        },
      },
    });
    env4.run(`machines = ${JSON.stringify(demoMachines)}; selectedMachine = 2; openGuideModal();`);
    const bodyEl4 = env4.elements.get('guide-body');
    const clickHandlers4 = bodyEl4.listeners.get('click') || [];
    clickHandlers4[0]({
      target: { closest: (sel) => (sel === '[data-calc-action]' ? fakeCopyBtn : null) },
      currentTarget: bodyEl4,
    });
    env4.run('closeGuideModal();');
    resolvePendingCopy();
    await new Promise(r => setImmediate(r));
    assert.equal(env4.run('calcState.copiedAi'), false);
    assert.equal(env4.run('calcState.showCopyFallback'), false);
    assert.equal(env4.toasts.length, 0);

    // 5. DOM cleanup in finally: throwing execCommand must still remove temporary textarea from document.body
    const env5 = createFrontendContext({
      customNavigator: {
        clipboard: {
          writeText: async () => { throw new Error('denied'); },
        },
      },
      customExecCommand: () => { throw new Error('execCommand blocked'); },
    });
    const copyResult = await env5.run("copyTextToClipboard('test prompt')");
    assert.equal(copyResult, false);
    assert.equal(env5.ctx.document.body.children.length, 0);
  });

  it('[R1] server src/calculatorEngine.js matches public/app.js calculateWashDuration across all 15 defaults and key combos', () => {
    const { run } = createFrontendContext();
    const calc = MACHINE_GUIDES[2].calculator;
    const deltas = calc.durationDeltasMinutes;
    const byId = new Map(calc.programs.map(p => [p.id, p]));

    const checkParity = (cfg) => {
      const srv = normalizeAndCalculate(cfg);
      assert.equal(srv.error, undefined, `server error for ${JSON.stringify(cfg)}: ${srv.error}`);
      const prog = byId.get(cfg.programId);
      const cli = run(`calculateWashDuration(${JSON.stringify(prog)}, ${JSON.stringify(cfg)}, ${JSON.stringify(deltas)})`);
      assert.equal(srv.minutes, cli.minutes, `minutes mismatch for ${JSON.stringify(cfg)}`);
      assert.equal(srv.slots, cli.slots, `slots mismatch for ${JSON.stringify(cfg)}`);
      assert.equal(srv.isExact, cli.isExact, `isExact mismatch for ${JSON.stringify(cfg)}`);
    };

    for (const p of calc.programs) {
      checkParity({
        programId: p.id,
        temp: p.defaultTemp,
        timeSave: false,
        steam: p.steamMode === 'always',
        spin: null,
        selectedOption: p.defaultOption ?? null,
      });
    }

    const combos = [
      { programId: 'cotton', temp: 30, timeSave: true, steam: false, spin: null, selectedOption: 'extra_rinse' },
      { programId: 'cotton', temp: 20, timeSave: true, steam: false, spin: null, selectedOption: 'extra_rinse' },
      { programId: 'cotton', temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'prewash' },
      { programId: 'cotton', temp: 40, timeSave: false, steam: false, spin: null, selectedOption: null },
      { programId: 'mix_synthetics', temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' },
      { programId: 'shirts', temp: 40, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' },
      { programId: 'speed_15', temp: 20, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' },
      { programId: 'pillow', temp: 30, timeSave: false, steam: false, spin: null, selectedOption: 'extra_rinse' },
      { programId: 'baby', temp: 90, timeSave: false, steam: true, spin: null, selectedOption: null },
      { programId: 'easy_care', temp: 40, timeSave: false, steam: true, spin: null, selectedOption: null },
      { programId: 'easy_care', temp: 40, timeSave: false, steam: false, spin: 0, selectedOption: null },
    ];
    for (const c of combos) checkParity(c);
  });

  it('[U1] modal stacking CSS, BackButton layering for #calc-report-modal, flag/confirm buttons, and hot-slots floor tabs work cleanly', () => {
    const css = fs.readFileSync(path.join(__dirname, '../../public/styles.css'), 'utf8');
    const modalZ = Number(css.match(/#modal\s*\{\s*z-index:\s*(\d+)/)?.[1]);
    const reportZ = Number(css.match(/#calc-report-modal\s*\{\s*z-index:\s*(\d+)/)?.[1]);
    const overlayZ = Number(css.match(/\.modal-overlay\s*\{[\s\S]*?z-index:\s*(\d+)/)?.[1]);
    assert.ok(modalZ > reportZ && reportZ > overlayZ, `expected #modal(${modalZ}) > #calc-report-modal(${reportZ}) > .modal-overlay(${overlayZ})`);

    const { elements, run, triggerBackButton } = createFrontendContext();
    const demoMachines = [
      { id: 1, name: '3 этаж', active: 1, guide: MACHINE_GUIDES[1] },
      { id: 2, name: '5 этаж', active: 1, guide: MACHINE_GUIDES[2] },
    ];
    run(`machines = ${JSON.stringify(demoMachines)}; selectedMachine = 2; openGuideModal();`);

    // Exact default state: 🚩 present, Подтверждаю absent
    const exactHtml = elements.get('guide-body').innerHTML;
    assert.match(exactHtml, /data-calc-action="report-time"/);
    assert.doesNotMatch(exactHtml, /data-calc-action="confirm-time"/);

    // Approx state: both 🚩 and Подтверждаю present
    run("resetCalcProgram(machines[1].guide.calculator.programs.find(p => p.id === 'pillow')); calcState.selectedOption = 'extra_rinse'; renderGuideBody();");
    const approxHtml = elements.get('guide-body').innerHTML;
    assert.match(approxHtml, /data-calc-action="report-time"/);
    assert.match(approxHtml, /data-calc-action="confirm-time"/);

    // Opening #calc-report-modal stacks over #guide-modal; 1 BackButton closes ONLY #calc-report-modal
    run(`openCalcReportModal({ program: machines[1].guide.calculator.programs[4], config: { programId: 'pillow' }, configKey: 'pillow', summaryRu: 'Подушки', res: { minutes: 80, isExact: false } });`);
    assert.equal(elements.get('guide-modal').classList.contains('open'), true);
    assert.equal(elements.get('calc-report-modal').classList.contains('open'), true);

    triggerBackButton();
    assert.equal(elements.get('calc-report-modal').classList.contains('open'), false);
    assert.equal(elements.get('guide-modal').classList.contains('open'), true);

    // Hot-slots floor tabs toggle visibility with #hot-slots-toggle and preserve hotSlotMachineId
    const hotToggle = elements.get('hot-slots-toggle');
    hotToggle.checked = true;
    run('hotSlotMachineId = 2; renderHotSlotsMachineFilter();');
    assert.equal(elements.get('hot-slots-machine-wrap').style.display, '');
    assert.match(elements.get('hot-slots-machine-tabs').innerHTML, /data-id="2"/);
    assert.match(elements.get('hot-slots-machine-tabs').innerHTML, /Обе/);

    hotToggle.checked = false;
    run('renderHotSlotsMachineFilter();');
    assert.equal(elements.get('hot-slots-machine-wrap').style.display, 'none');
    assert.equal(run('hotSlotMachineId'), 2);
  });
});

