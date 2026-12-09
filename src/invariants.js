import { CONFIG } from './config.js';
import { localDate, midnightUtc, addDays, localHourUtc, isTaxFreeSlot } from './time.js';

export function validateHorizon(slots, now = Date.now()) {
  const max = addDays(localDate(now), CONFIG.DAYS_AHEAD);
  return slots.some(s => localDate(s) > max)
    ? `Запись доступна по ${max} включительно.` : null;
}

export function dailyLimitAssertions(env, userId, slots) {
  const quotaSlots = slots.filter(s => !isTaxFreeSlot(s));
  if (!quotaSlots.length) return [];
  return [...new Set(quotaSlots.map(s => localDate(s)))].flatMap(date => {
    const id = crypto.randomUUID();
    const from = new Date(localHourUtc(date, CONFIG.TAX_FREE_END_HOUR)).toISOString();
    const to = new Date(midnightUtc(addDays(date, 1))).toISOString();
    return [
      env.DB.prepare(`INSERT INTO booking_checks (id, within_daily_limit)
        SELECT ?, CASE WHEN COUNT(*) <= ? THEN 1 ELSE 0 END
        FROM booking_slots bs JOIN bookings b ON b.id = bs.booking_id
        WHERE b.user_id = ? AND bs.slot_start >= ? AND bs.slot_start < ?`)
        .bind(id, CONFIG.MAX_SLOTS, userId, from, to),
      env.DB.prepare('DELETE FROM booking_checks WHERE id = ?').bind(id),
    ];
  });
}

export function mergeNeighborAssertions(
  env,
  userId,
  machineId,
  bookingId,
  startUtc,
  endUtc,
  totalSlotsCount,
  quotaSlotsCount,
  nowIso
) {
  const id = crypto.randomUUID();
  const minDay = addDays(localDate(startUtc), -1);
  const maxDay = addDays(localDate(endUtc), 1);
  const taxFreeClauses = [];
  const taxFreeBinds = [];
  for (let d = minDay; d <= maxDay; d = addDays(d, 1)) {
    taxFreeClauses.push('(bs.slot_start >= ? AND bs.slot_start < ?)');
    taxFreeBinds.push(
      new Date(localHourUtc(d, CONFIG.TAX_FREE_START_HOUR)).toISOString(),
      new Date(localHourUtc(d, CONFIG.TAX_FREE_END_HOUR)).toISOString(),
    );
  }
  const taxFreeOrSql = taxFreeClauses.join(' OR ');

  return [
    env.DB.prepare(`INSERT INTO merge_checks (id, no_mergeable_neighbor)
      SELECT ?, CASE WHEN EXISTS (
        SELECT 1 FROM bookings b
        WHERE b.user_id = ? AND b.machine_id = ? AND b.id != ? AND b.end_utc > ?
          AND (b.end_utc = ? OR b.start_utc = ?)
          AND ((SELECT COUNT(*) FROM booking_slots bs WHERE bs.booking_id = b.id) + ? <= ?)
          AND ((SELECT COUNT(*) FROM booking_slots bs WHERE bs.booking_id = b.id AND NOT (${taxFreeOrSql})) + ? <= ?)
      ) THEN 0 ELSE 1 END`)
      .bind(
        id,
        userId,
        machineId,
        bookingId,
        nowIso,
        startUtc,
        endUtc,
        totalSlotsCount,
        CONFIG.MAX_MERGED_SLOTS,
        ...taxFreeBinds,
        quotaSlotsCount,
        CONFIG.MAX_SLOTS,
      ),
    env.DB.prepare('DELETE FROM merge_checks WHERE id = ?').bind(id),
  ];
}

export function mutationError(error) {
  const message = String(error?.message || '');
  if (message.includes('within_daily_limit')) return ['Лимит: максимум 4 часа в сутки.', 400];
  if (message.includes('no_mergeable_neighbor')) return ['Соседняя запись изменилась. Повторите попытку.', 409];
  if (message.includes('booking_revision_claims') || message.includes('FOREIGN KEY'))
    return ['Запись уже изменена или отменена. Обновите расписание.', 409];
  if (message.includes('UNIQUE constraint')) return ['Одно или несколько выбранных времён уже заняты.', 409];
  return null;
}
