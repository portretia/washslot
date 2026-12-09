
// ── Telegram WebApp Init ──
const tg = window.Telegram?.WebApp;
let initData = tg?.initData || '';
let isDemo = false;
if (!initData) { isDemo = true; initData = 'demo'; document.getElementById('demo-banner').style.display = ''; }
if (tg) { tg.ready(); tg.expand(); }

// Haptic helpers
const haptic = {
  light: () => tg?.HapticFeedback?.impactOccurred?.('light'),
  medium: () => tg?.HapticFeedback?.impactOccurred?.('medium'),
  success: () => tg?.HapticFeedback?.notificationOccurred?.('success'),
  error: () => tg?.HapticFeedback?.notificationOccurred?.('error'),
  selection: () => tg?.HapticFeedback?.selectionChanged?.(),
};

// ── Telegram BackButton & Modal Stack ──
const modalStack = [];

function updateBackButton() {
  if (!tg?.BackButton) return;
  if (modalStack.length > 0) {
    tg.BackButton.show();
  } else {
    tg.BackButton.hide();
  }
}

if (tg?.BackButton) {
  tg.BackButton.onClick(() => {
    if (modalStack.length > 0) {
      const topCloseFn = modalStack[modalStack.length - 1];
      if (typeof topCloseFn === 'function') {
        topCloseFn();
      }
    }
  });
}

function pushModal(closeFn) {
  if (!modalStack.includes(closeFn)) {
    modalStack.push(closeFn);
  }
  updateBackButton();
}

function popModal(closeFn) {
  const idx = modalStack.lastIndexOf(closeFn);
  if (idx !== -1) {
    modalStack.splice(idx, 1);
  }
  updateBackButton();
}

// ── State ──
let currentUser = null;
let currentScreen = 'schedule';
let machines = [];
let appConfig = {
  maxSlots: 8,
  maxMergedSlots: 16,
  daysAhead: 14,
  daysBehind: 7,
  taxFreeStartHour: 0,
  taxFreeEndHour: 4,
  hotSlotMinSlots: 2,
  hotSlotHorizonHours: 24,
  roomFloors: 5,
  roomFirst: 1,
  roomLast: 21
};
let selectedMachine = null;
let selectedSlots = [];
let scheduleData = [];
let scheduleNowStatus = null;
let editingBooking = null;
let refreshTimer = null;
let pendingScrollToSlotUtc = null;

// Schedule data changes infrequently compared with navigation and repainting.
// Keep a short-lived client cache so switching back to a date is instant and
// concurrent refreshes share one request. Mutations clear the cache below.
const scheduleCache = new Map();
const scheduleInFlight = new Map();
const SCHEDULE_CACHE_TTL_MS = 15_000;
let scheduleCacheEpoch = 0;
function invalidateScheduleCache() {
  scheduleCache.clear();
  scheduleInFlight.clear();
  scheduleCacheEpoch += 1;
  scheduleRequestId += 1;
}

// Intl.DateTimeFormat construction is relatively expensive on mobile WebViews.
// These formatters are immutable and safe to reuse for the lifetime of the app.
const moscowDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit'
});
const moscowTimeFormatter = new Intl.DateTimeFormat('ru', {
  timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
let scheduleDay = todayStr();
let selectedDate = scheduleDay;

// ── Helpers ──
function todayStr() {
  return localDateMoscow(Date.now());
}

function tomorrowStr() { return addDays(todayStr(), 1); }

// The 1st day of every month is a service day: booking is disabled.
function isServiceDate(dateStr) {
  return typeof dateStr === 'string' && dateStr.slice(8, 10) === '01';
}

function formatDateRu(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const months = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
  const today = todayStr();
  const tomorrow = tomorrowStr();
  const yesterday = addDays(today, -1);

  let prefix = '';
  if (dateStr === today) prefix = 'Сегодня';
  else if (dateStr === tomorrow) prefix = 'Завтра';
  else if (dateStr === yesterday) prefix = 'Вчера';

  const dayStr = `${d} ${months[m - 1]}`;
  return prefix || dayStr;
}

function formatDateSubRu(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const days = ['воскресенье','понедельник','вторник','среда','четверг','пятница','суббота'];
  const today = todayStr();
  if (dateStr === today || dateStr === tomorrowStr() || dateStr === addDays(today, -1)) {
    const [,mo,da] = dateStr.split('-').map(Number);
    const months = ['янв','фев','мар','апр','мая','июн','июл','авг','сен','окт','ноя','дек'];
    return `${days[dt.getUTCDay()]}, ${da} ${months[mo-1]}`;
  }
  return days[dt.getUTCDay()];
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function formatTimeRange(startUtc, endUtc) {
  return `${moscowTimeFormatter.format(new Date(startUtc))} — ${moscowTimeFormatter.format(new Date(endUtc))}`;
}

function formatDateShortRu(dateStr) {
  const parts = dateStr.split('-');
  return `${parts[2]}.${parts[1]}`;
}

function localDateMoscow(instant) {
  const parts = moscowDateFormatter.formatToParts(new Date(instant));
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}`;
}

function localTimeMoscow(iso) {
  return moscowTimeFormatter.format(new Date(iso));
}

function formatDuration(slots) {
  const min = slots * 30;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

function formatMinutesRu(minutes) {
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins < 0) return '';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

function formatMinutesCompactRu(minutes) {
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins < 0) return '';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h} ч ${m} м`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

const DEFAULT_MACHINE_STORAGE_KEY = 'laundry_default_machine_id';
let defaultMachineId = null;
let deepLinkMachineOverride = false;
let defaultMachineSaveInProgress = false;

function getStoredDefaultMachineId() {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(DEFAULT_MACHINE_STORAGE_KEY);
      const num = Number(raw);
      return Number.isInteger(num) && num > 0 ? num : null;
    }
  } catch { /* ignore storage restrictions */ }
  return null;
}

function setStoredDefaultMachineId(machineId) {
  try {
    const num = Number(machineId);
    if (typeof localStorage !== 'undefined' && Number.isInteger(num) && num > 0) {
      localStorage.setItem(DEFAULT_MACHINE_STORAGE_KEY, String(num));
    }
  } catch { /* ignore storage restrictions */ }
}

function getRoomNearestMachineId() {
  const floor = Number(String(currentUser?.room || '').trim()[0]);
  const preferred = Number.isFinite(floor) && floor >= 4 ? 2 : 1;
  if (machines.some(m => m.id === preferred)) return preferred;
  return machines[0]?.id ?? null;
}

function resolveEffectiveDefaultMachineId() {
  const fromUser = Number(currentUser?.default_machine_id);
  if (Number.isInteger(fromUser) && fromUser > 0 && machines.some(m => m.id === fromUser)) {
    return fromUser;
  }
  const fromStorage = getStoredDefaultMachineId();
  if (fromStorage != null && machines.some(m => m.id === fromStorage)) {
    return fromStorage;
  }
  return null;
}

function applyMachineTheme() {
  for (const id of ['screen-schedule', 'calendar-modal']) {
    const element = document.getElementById(id);
    if (selectedMachine != null) element.dataset.machine = String(selectedMachine);
    else delete element.dataset.machine;
  }
}

function getMachineName(machineId) {
  const id = Number(machineId);
  const found = machines.find(m => m.id === id);
  return found ? found.name : '';
}

function isTaxFreeSlotIso(iso) {
  const hour = Number(localTimeMoscow(iso).slice(0, 2));
  const start = Number(appConfig.taxFreeStartHour ?? 0);
  const end = Number(appConfig.taxFreeEndHour ?? 4);
  return hour >= start && hour < end;
}

function buildSlotRange(startUtc, endUtc) {
  const out = [];
  const endMs = Date.parse(endUtc);
  for (let t = Date.parse(startUtc); t < endMs; t += 30 * 60 * 1000) {
    out.push(new Date(t).toISOString());
  }
  return out;
}

function formatHotIntervalBrief(iv) {
  const d = localDateMoscow(iv.startUtc);
  const today = todayStr();
  const tomorrow = tomorrowStr();
  const dayLabel = d === today ? 'сегодня' : (d === tomorrow ? 'завтра' : formatDateShortRu(d));
  return `${dayLabel} ${localTimeMoscow(iv.startUtc)}–${localTimeMoscow(iv.endUtc)}`;
}

function computeFreedHotIntervals(oldMachineId, oldSlots, newMachineId = null, newSlots = []) {
  if (!Array.isArray(oldSlots) || !oldSlots.length) return [];
  const MS = 30 * 60 * 1000;
  const nowMs = Date.now();
  const minSlots = Number(appConfig.hotSlotMinSlots) || 2;
  const horizonHours = Number(appConfig.hotSlotHorizonHours) || 24;
  const horizonEndMs = nowMs + horizonHours * 3600_000;
  const newSet = newMachineId === oldMachineId ? new Set(newSlots) : null;
  const freed = newSet ? oldSlots.filter(s => !newSet.has(s)) : [...oldSlots];
  const freedMs = [...new Set(
    freed
      .map(s => Date.parse(s))
      .filter(ms => Number.isFinite(ms) && ms > nowMs && !isServiceDate(localDateMoscow(new Date(ms).toISOString())))
  )].sort((a, b) => a - b);
  if (!freedMs.length) return [];

  const intervals = [];
  let runStart = freedMs[0];
  let runPrev = freedMs[0];
  let runCount = 1;
  const pushRun = () => {
    if (runCount >= minSlots && runStart <= horizonEndMs) {
      intervals.push({
        machineId: oldMachineId,
        startUtc: new Date(runStart).toISOString(),
        endUtc: new Date(runPrev + MS).toISOString(),
        slotsCount: runCount,
      });
    }
  };
  for (let i = 1; i < freedMs.length; i++) {
    if (freedMs[i] === runPrev + MS) {
      runPrev = freedMs[i];
      runCount += 1;
    } else {
      pushRun();
      runStart = freedMs[i];
      runPrev = freedMs[i];
      runCount = 1;
    }
  }
  pushRun();
  return intervals;
}

function formatRelativeStart(startUtc) {
  const diffMin = Math.max(1, Math.round((Date.parse(startUtc) - Date.now()) / 60_000));
  if (diffMin < 60) return `через ${diffMin} мин`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h < 24) return m ? `через ${h} ч ${m} мин` : `через ${h} ч`;
  const d = Math.floor(h / 24);
  return `через ${d} дн.`;
}

function countUsedQuotaSlotsForDate(dateStr, excludeBookingId = null) {
  let used = 0;
  for (const b of myBookingsCache) {
    if (excludeBookingId && b.id === excludeBookingId) continue;
    const bStartMs = Date.parse(b.start_utc);
    const bEndMs = Date.parse(b.end_utc);
    for (let t = bStartMs; t < bEndMs; t += 30 * 60 * 1000) {
      const iso = new Date(t).toISOString();
      if (!isTaxFreeSlotIso(iso) && localDateMoscow(iso) === dateStr) {
        used++;
      }
    }
  }
  return used;
}

// ── Patch Note ("Что нового") ──
const PATCH_NOTE_VERSION = '2026-12-04-v1.6';
const PATCH_NOTE_STORAGE_KEY = 'laundry_seen_patch_note';

function getLocalSeenPatchNote() {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(PATCH_NOTE_STORAGE_KEY);
    }
  } catch { /* ignore storage restrictions */ }
  return null;
}

function setLocalSeenPatchNote(version) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PATCH_NOTE_STORAGE_KEY, version);
    }
  } catch { /* ignore storage restrictions */ }
}

function openPatchNoteModal() {
  const modal = document.getElementById('patch-note-modal');
  if (!modal) return;
  modal.classList.add('open');
  pushModal(closePatchNoteModal);
}

function closePatchNoteModal(goToProfile = false) {
  const modal = document.getElementById('patch-note-modal');
  if (modal) modal.classList.remove('open');
  popModal(closePatchNoteModal);
  setLocalSeenPatchNote(PATCH_NOTE_VERSION);
  if (currentUser) currentUser.seen_patch_version = PATCH_NOTE_VERSION;
  if (!isDemo && currentUser) {
    api('/api/patch-note-seen', {
      method: 'POST',
      body: { version: PATCH_NOTE_VERSION },
    }).catch(() => {});
  }
  if (goToProfile === true) {
    showScreen('profile');
    setTimeout(() => {
      document.getElementById('notification-settings')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }, 80);
  } else {
    maybeShowDefaultMachinePrompt();
  }
}

function maybeShowPatchNote() {
  if (!currentUser || isDemo) return;
  if (currentUser.seen_patch_version === PATCH_NOTE_VERSION) return;
  if (getLocalSeenPatchNote() === PATCH_NOTE_VERSION) return;
  openPatchNoteModal();
}

document.getElementById('patch-note-ok')?.addEventListener('click', () => {
  haptic.light();
  closePatchNoteModal(false);
});
document.getElementById('patch-note-profile')?.addEventListener('click', () => {
  haptic.light();
  closePatchNoteModal(true);
});
document.getElementById('patch-note-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'patch-note-modal') closePatchNoteModal(false);
});
document.getElementById('open-patch-note-btn')?.addEventListener('click', () => {
  haptic.light();
  openPatchNoteModal();
});

// ── Client Error Diagnostics & Bug Report ──
const recentClientErrors = [];
let bugReportCategory = 'bug';

function recordClientError(type, msg) {
  const cleanMsg = String(msg || '').trim().slice(0, 200);
  if (!cleanMsg) return;
  recentClientErrors.push({
    t: new Date().toISOString().slice(11, 19),
    type: String(type || 'err').slice(0, 24),
    msg: cleanMsg,
  });
  if (recentClientErrors.length > 10) {
    recentClientErrors.splice(0, recentClientErrors.length - 10);
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('error', (event) => {
    recordClientError('js', event?.message || 'Script error');
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    recordClientError('promise', reason?.message || String(reason || 'Unhandled rejection'));
  });
}

function collectBugReportContext() {
  const w = typeof window !== 'undefined' ? window : null;
  const width = w?.innerWidth;
  const height = w?.innerHeight;
  const nav = typeof navigator !== 'undefined' ? navigator : w?.navigator;
  return {
    appVersion: PATCH_NOTE_VERSION,
    screen: currentScreen,
    selectedDate: selectedDate || null,
    selectedMachine: selectedMachine ?? null,
    platform: tg?.platform || null,
    tgVersion: tg?.version || null,
    viewport: width && height ? `${width}x${height}` : null,
    userAgent: typeof nav?.userAgent === 'string' ? nav.userAgent.slice(0, 180) : null,
    recentErrors: recentClientErrors.slice(-10),
  };
}

function syncBugReportCategories() {
  document.querySelectorAll('#bug-report-categories .watch-preset-chip').forEach(chip => {
    if (chip.dataset.cat === bugReportCategory) chip.classList.add('active');
    else chip.classList.remove('active');
  });
}

function setBugReportMsg(msg, isError = false) {
  const el = document.getElementById('bug-report-msg');
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--destructive)' : 'var(--hint)';
}

function openBugReportModal() {
  bugReportCategory = 'bug';
  syncBugReportCategories();
  setBugReportMsg('');
  const modal = document.getElementById('bug-report-modal');
  if (!modal) return;
  modal.classList.add('open');
  pushModal(closeBugReportModal);
}

function closeBugReportModal() {
  const modal = document.getElementById('bug-report-modal');
  if (modal) modal.classList.remove('open');
  popModal(closeBugReportModal);
}

document.getElementById('open-bug-report-btn')?.addEventListener('click', () => {
  haptic.light();
  openBugReportModal();
});
document.getElementById('bug-report-close')?.addEventListener('click', closeBugReportModal);
document.getElementById('bug-report-modal')?.addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeBugReportModal();
});
document.getElementById('bug-report-categories')?.addEventListener('click', (event) => {
  const chip = event.target.closest?.('.watch-preset-chip');
  if (!chip || !chip.dataset.cat) return;
  bugReportCategory = chip.dataset.cat;
  syncBugReportCategories();
  haptic.selection();
});
document.getElementById('bug-report-submit')?.addEventListener('click', async () => {
  if (isDemo) {
    setBugReportMsg('В демо-режиме отправка недоступна.', true);
    toast('В демо-режиме отправка недоступна.');
    return;
  }
  const textEl = document.getElementById('bug-report-text');
  const submitBtn = document.getElementById('bug-report-submit');
  const message = (textEl?.value || '').trim();
  if (message.length < 5) {
    setBugReportMsg('Напишите хотя бы 5 символов, чтобы было понятно, что проверить.', true);
    haptic.error();
    return;
  }
  setBugReportMsg('Отправляем…');
  if (submitBtn) submitBtn.disabled = true;
  try {
    await api('/api/bug-report', {
      method: 'POST',
      body: {
        category: bugReportCategory,
        message,
        context: collectBugReportContext(),
      },
    });
    if (textEl) textEl.value = '';
    setBugReportMsg('');
    closeBugReportModal();
    haptic.success();
    toast('Спасибо! Сообщение отправлено ✓');
  } catch (e) {
    haptic.error();
    setBugReportMsg(e.message || 'Не удалось отправить сообщение.', true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

let toastTimer = null;
function toast(msg) {
  if (!msg) return;
  const el = document.getElementById('toast');
  if (!el) return;
  if (toastTimer !== null && typeof clearTimeout === 'function') {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  const text = String(msg);
  el.textContent = text;
  el.classList.add('show');
  const ms = Math.min(4500, Math.max(2800, text.length * 45));
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    toastTimer = null;
  }, ms);
}

function formatDateConfirmation(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return String(dateStr);
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNames = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу'];
  const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const weekday = dayNames[dt.getUTCDay()];
  const month = months[m - 1];
  if (!weekday || !month) return String(dateStr);
  return `${weekday}, ${d} ${month}`;
}

function showConfirmModal(title, textOrHtml, options = {}) {
  const {
    okText = 'Да',
    cancelText = 'Отмена',
    isDanger = false,
    isHtml = true,
    checkbox = null,
    returnDetails = false,
  } = options;
  return new Promise(resolve => {
    document.getElementById('modal-title').textContent = title;
    const textEl = document.getElementById('modal-text');
    if (isHtml) {
      textEl.innerHTML = textOrHtml;
    } else {
      textEl.textContent = textOrHtml;
    }
    const checkboxWrap = document.getElementById('modal-checkbox-wrap');
    if (checkboxWrap) {
      if (checkbox && checkbox.label) {
        checkboxWrap.style.display = '';
        checkboxWrap.innerHTML = `
          <label class="modal-checkbox-box">
            <input id="modal-checkbox" type="checkbox">
            <span>
              <span class="modal-checkbox-title">${esc(checkbox.label)}</span>
              ${checkbox.hint ? `<span class="modal-checkbox-hint">${esc(checkbox.hint)}</span>` : ''}
            </span>
          </label>
        `;
        const cbEl = document.getElementById('modal-checkbox');
        if (cbEl) cbEl.checked = !!checkbox.defaultChecked;
      } else {
        checkboxWrap.style.display = 'none';
        checkboxWrap.innerHTML = '';
      }
    }
    const modal = document.getElementById('modal');
    modal.classList.add('open');
    const ok = document.getElementById('modal-ok');
    const cancel = document.getElementById('modal-cancel');
    ok.textContent = okText;
    cancel.textContent = cancelText;
    if (isDanger) {
      ok.className = 'modal-confirm danger';
      ok.style.background = 'var(--destructive)';
      ok.style.color = '#fff';
    } else {
      ok.className = 'modal-confirm';
      ok.style.background = 'var(--btn)';
      ok.style.color = 'var(--btn-text)';
    }
    let finished = false;
    const cleanup = (confirmed) => {
      if (finished) return;
      finished = true;
      const checked = confirmed ? Boolean(document.getElementById('modal-checkbox')?.checked) : false;
      modal.classList.remove('open');
      if (checkboxWrap) {
        checkboxWrap.style.display = 'none';
        checkboxWrap.innerHTML = '';
      }
      popModal(closeModalFn);
      ok.onclick = null;
      cancel.onclick = null;
      modal.onclick = null;
      resolve(returnDetails ? { confirmed, checked } : confirmed);
    };
    const closeModalFn = () => cleanup(false);
    pushModal(closeModalFn);
    modal.onclick = (e) => { if (e.target.id === 'modal') cleanup(false); };
    ok.onclick = () => cleanup(true);
    cancel.onclick = () => cleanup(false);
  });
}

function esc(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function escAttribute(str) {
  return esc(str).replaceAll('"', '&quot;');
}

// ── API ──
async function api(path, options = {}) {
  const { method = 'GET', body } = options;
  const opts = { method, headers: {} };
  if (method === 'GET') {
    // Keep signed Telegram init data out of URLs and access logs.
    opts.headers['Authorization'] = `tma ${initData}`;
  } else {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify({ initData, ...body });
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    const cleanPath = String(path).split('?')[0];
    recordClientError('network', `${method} ${cleanPath}: ${e?.message || 'Network error'}`);
    throw e;
  }
  let data = null;
  try { data = await res.json(); } catch {
    const error = new Error(`Ошибка сервера (${res.status})`);
    error.status = res.status;
    const cleanPath = String(path).split('?')[0];
    recordClientError('api-json', `${method} ${cleanPath} (${res.status})`);
    throw error;
  }
  if (!res.ok || (!data.ok && data.error)) {
    const error = new Error(data.error || `Ошибка сервера (${res.status})`);
    error.status = res.status;
    const cleanPath = String(path).split('?')[0];
    recordClientError('api', `${method} ${cleanPath} (${res.status}): ${error.message}`);
    throw error;
  }
  if (method !== 'GET' && (path === '/api/book' || path === '/api/me' || path.startsWith('/api/bookings/'))) {
    invalidateScheduleCache();
  }
  return data;
}

// ── Room Validation & Filter ──
function isValidRoom(room) {
  if (typeof room !== 'string') return false;
  const r = room.trim();
  if (!/^\d{3}$/.test(r)) return false;
  const floor = Number(r[0]);
  const num = Number(r.slice(1));
  const floors = Array.isArray(appConfig.roomFloors)
    ? appConfig.roomFloors.map(Number)
    : Array.from({ length: Number(appConfig.roomFloors) || 0 }, (_, i) => i + 1);
  return floors.includes(floor) && num >= appConfig.roomFirst && num <= appConfig.roomLast;
}

['reg-room', 'prof-room'].forEach(id => {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener('input', () => {
      el.value = el.value.replace(/\D/g, '').slice(0, 3);
    });
  }
});

// ── Navigation ──
function setAuthenticatedUi(authenticated) {
  const nav = document.querySelector('.nav');
  if (nav) nav.style.display = authenticated ? '' : 'none';
  if (!authenticated) {
    selectedSlots = [];
    if (typeof updateFloatPanel === 'function') updateFloatPanel();
  }
}

function showRegistrationScreen() {
  setAuthenticatedUi(false);
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById('screen-register')?.classList.add('active');
  currentScreen = 'register';
}

function showAuthErrorScreen() {
  setAuthenticatedUi(false);
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById('screen-auth-error')?.classList.add('active');
  currentScreen = 'auth-error';
}

function showScreen(name) {
  if (name !== 'register' && name !== 'auth-error' && !currentUser) {
    showRegistrationScreen();
    return false;
  }
  if (name !== 'schedule') {
    selectedSlots = [];
    editingBooking = null;
    document.getElementById('edit-banner')?.classList.remove('visible');
    if (typeof updateFloatPanel === 'function') updateFloatPanel();
  }
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  const screen = document.getElementById(`screen-${name}`);
  if (screen) screen.classList.add('active');
  document.querySelector(`.nav-btn[data-screen="${name}"]`)?.classList.add('active');
  currentScreen = name;
  if (name === 'schedule') {
    setAuthenticatedUi(true);
    applyMachineTheme();
    updateDateLabel();
    renderDateStrip();
    // Refresh the cache before any new limit checks on this screen.
    fetchMyBookings().catch(() => {});
    loadSchedule();
  }
  if (name === 'bookings') loadMyBookings();
  if (name === 'profile') loadProfile();
  return true;
}

document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!currentUser) { showRegistrationScreen(); return; }
    haptic.light();
    showScreen(btn.dataset.screen);
  });
});

// ── Auth ──
let authCheckError = null;
async function checkAuth() {
  authCheckError = null;
  const previousUser = currentUser;
  const previousDefaultMachine = previousUser?.default_machine_id;
  try {
    const data = await api('/api/me');
    // A preference save can complete while the profile request is in flight.
    if (data.user && currentUser && data.user.telegram_id === currentUser.telegram_id
      && currentUser.default_machine_id !== previousDefaultMachine) {
      data.user.default_machine_id = currentUser.default_machine_id;
    }
    currentUser = data.user;
    return true;
  } catch (e) {
    // Keep an already authenticated session during a transient transport
    // failure. A real 401/403 still clears it and shows registration.
    currentUser = isAuthTransportError(e) ? previousUser : null;
    authCheckError = e;
    return false;
  }
}

function isAuthTransportError(error) {
  return !!error && (!error.status || error.status >= 500);
}

document.getElementById('auth-retry')?.addEventListener('click', () => window.location.reload());

// ── Registration ──
document.getElementById('reg-submit').addEventListener('click', async () => {
  const name = document.getElementById('reg-name').value.trim();
  const room = document.getElementById('reg-room').value.trim();
  const errEl = document.getElementById('reg-error');
  errEl.textContent = '';
  if (!name) { errEl.textContent = 'Введите имя'; haptic.error(); return; }
  if (!isValidRoom(room)) {
    errEl.textContent = 'Укажите реальную комнату (этажи 1–5, комнаты 1–21, например: 204)';
    haptic.error();
    return;
  }
  try {
    const data = await api('/api/register', { method: 'POST', body: { displayName: name, room } });
    currentUser = data.user;
    haptic.success();
    toast('Добро пожаловать!');
    await openInitialSchedule();
  } catch (e) {
    errEl.textContent = e.message;
    haptic.error();
  }
});

// ── Profile ──
async function loadProfile() {
  if (!currentUser) return;
  document.getElementById('prof-name').value = currentUser.display_name || '';
  document.getElementById('prof-room').value = currentUser.room || '';
  renderProfileDefaultMachine();
  const settings = document.getElementById('notification-settings');
  if (settings) settings.style.display = isDemo ? 'none' : '';
  if (!isDemo) await loadNotificationSettings();
}

function setNotificationMessage(message, isError = false) {
  const el = document.getElementById('notification-msg');
  if (!el) return;
  el.textContent = message || '';
  el.style.color = isError ? 'var(--destructive)' : 'var(--hint)';
}

let activeWatch = null;
let lastFinderWindows = [];
let finderHorizonDays = 7;
let finderDaysMask = 127;
let finderHoursInitialized = false;

function formatWatchDaysMask(mask) {
  if (mask === 127) return 'все дни';
  if (mask === 31) return 'будни';
  if (mask === 96) return 'выходные';
  const names = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const picked = names.filter((_, i) => (mask & (1 << i)) !== 0);
  return picked.length ? picked.join(', ') : 'выбранные дни';
}

function formatWatchSummary(watch) {
  if (!watch) return '';
  const slots = Number(watch.slotsCount ?? watch.slots_count ?? 4);
  const fromH = String(Number(watch.fromHour ?? watch.from_hour ?? 8)).padStart(2, '0');
  const toH = String(Number(watch.toHour ?? watch.to_hour ?? 23)).padStart(2, '0');
  const daysMask = Number(watch.daysMask ?? watch.days_mask ?? 127);
  const horizonDays = Number(watch.horizonDays ?? watch.horizon_days ?? 7);
  const startUtc = watch.startUtc || watch.start_utc;
  const dur = formatDuration(slots);
  const daysTxt = formatWatchDaysMask(daysMask);
  const horizonTxt = horizonDays > 1
    ? `ближ. ${horizonDays} дн.`
    : (watch.date || (startUtc ? formatDateShortRu(localDateMoscow(startUtc)) : 'выбранный день'));
  const machineId = watch.machineId ?? watch.machine_id;
  const isAnyMachine = Boolean(watch.anyMachine || watch.any_machine || machineId === 'all');
  let machineLabel = '';
  if (machines.length > 1) {
    if (isAnyMachine) {
      machineLabel = `Обе (${machines.map(m => m.name).join(' и ')})`;
    } else if (machineId != null) {
      machineLabel = getMachineName(machineId);
    }
  }
  const base = `${dur} · ${fromH}:00–${toH}:00 · ${daysTxt} · ${horizonTxt}`;
  return machineLabel ? `${machineLabel} · ${base}` : base;
}

function updateFinderBadge() {
  const btn = document.getElementById('open-finder-btn');
  if (!btn) return;
  if (activeWatch) {
    btn.classList.add('active');
    btn.textContent = `🔔 Поиск ${formatDuration(Number(activeWatch.slotsCount ?? activeWatch.slots_count ?? 4))}`;
  } else {
    btn.classList.remove('active');
    btn.textContent = '🔎 Найти окно';
  }
}

function updateProfileWatchUi() {
  const statusEl = document.getElementById('profile-watch-status');
  const clearBtn = document.getElementById('profile-watch-clear');
  const modalClearBtn = document.getElementById('finder-clear-btn');
  if (activeWatch) {
    if (statusEl) {
      statusEl.textContent = `Поиск активен: ${formatWatchSummary(activeWatch)}. Уведомим в боте, когда окно простоит свободным 5 минут.`;
    }
    if (clearBtn) clearBtn.style.display = '';
    if (modalClearBtn) modalClearBtn.style.display = '';
  } else {
    if (statusEl) {
      statusEl.textContent = 'Поиск отключён. Задайте дни, удобные часы и длительность — подберём окно или пришлём уведомление.';
    }
    if (clearBtn) clearBtn.style.display = 'none';
    if (modalClearBtn) modalClearBtn.style.display = 'none';
  }
  updateFinderBadge();
}

function renderFinderMachines(selectedVal) {
  const group = document.getElementById('finder-machine-group');
  if (group) group.style.display = machines.length <= 1 ? 'none' : '';
  const select = document.getElementById('finder-machine');
  if (!select) return;
  const allOption = machines.length > 1
    ? `<option value="all">Обе (${machines.map(m => esc(m.name)).join(' и ')})</option>`
    : '';
  select.innerHTML = allOption + machines.map(m => `<option value="${m.id}">${esc(m.name)}</option>`).join('');
  if (selectedVal === 'all' && machines.length > 1) {
    select.value = 'all';
    return;
  }
  const targetId = selectedVal ?? (machines.length > 1 ? 'all' : (selectedMachine ?? machines[0]?.id));
  if (targetId === 'all' && machines.length > 1) {
    select.value = 'all';
  } else if (targetId != null && machines.some(m => m.id === Number(targetId))) {
    select.value = String(targetId);
  }
}

function initFinderHourSelects() {
  const fromEl = document.getElementById('finder-from-hour');
  const toEl = document.getElementById('finder-to-hour');
  if (!fromEl || !toEl || finderHoursInitialized) return;
  finderHoursInitialized = true;
  fromEl.innerHTML = Array.from({ length: 24 }, (_, h) =>
    `<option value="${h}">с ${String(h).padStart(2, '0')}:00</option>`).join('');
  toEl.innerHTML = Array.from({ length: 24 }, (_, i) => {
    const h = i + 1;
    return `<option value="${h}">до ${String(h).padStart(2, '0')}:00</option>`;
  }).join('');
  fromEl.value = '8';
  toEl.value = '23';
}

function syncFinderUi() {
  document.querySelectorAll('#finder-horizon .finder-horizon-chip').forEach(chip => {
    if (Number(chip.dataset.days) === finderHorizonDays) chip.classList.add('active');
    else chip.classList.remove('active');
  });
  document.querySelectorAll('#finder-day-presets .watch-preset-chip').forEach(chip => {
    if (Number(chip.dataset.mask) === finderDaysMask) chip.classList.add('active');
    else chip.classList.remove('active');
  });
  document.querySelectorAll('#finder-weekdays .finder-weekday-chip').forEach(chip => {
    const bit = Number(chip.dataset.bit);
    if ((finderDaysMask & bit) !== 0) chip.classList.add('active');
    else chip.classList.remove('active');
  });
  const fromVal = document.getElementById('finder-from-hour')?.value;
  const toVal = document.getElementById('finder-to-hour')?.value;
  document.querySelectorAll('#finder-presets .watch-preset-chip').forEach(chip => {
    if (chip.dataset.from === fromVal && chip.dataset.to === toVal) chip.classList.add('active');
    else chip.classList.remove('active');
  });
}

function setFinderResult(message, isError = false) {
  const el = document.getElementById('finder-result');
  if (!el) return;
  el.textContent = message || '';
  el.style.color = isError ? 'var(--destructive)' : 'var(--hint)';
}

function renderFinderWindows(windows) {
  const listEl = document.getElementById('finder-windows-list');
  if (!listEl) return;
  lastFinderWindows = Array.isArray(windows) ? windows : [];
  if (!lastFinderWindows.length) {
    listEl.innerHTML = '';
    return;
  }
  listEl.innerHTML = lastFinderWindows.map((w, idx) => {
    const startIso = w.pickStartUtc || w.startUtc;
    const endIso = w.pickEndUtc || w.endUtc;
    const pickStart = localTimeMoscow(startIso);
    const pickEnd = localTimeMoscow(endIso);
    const dayTxt = w.dayLabel || formatDateShortRu(localDateMoscow(startIso));
    const slotsCount = Number(w.slotsCount ?? w.slotStarts?.length ?? 4);
    const floorLabel = w.machineName || getMachineName(w.machineId);
    const floorBadge = machines.length > 1 && floorLabel
      ? `<span class="finder-floor-badge" data-machine="${esc(String(w.machineId ?? ''))}"><span class="machine-tab-dot" aria-hidden="true"></span><span>${esc(floorLabel)}</span></span>`
      : '';
    return `<div class="watch-window-item">
      <div>
        <div class="watch-window-time">${esc(dayTxt)} · ${pickStart}–${pickEnd}</div>
        <div class="watch-window-meta">${floorBadge}<span>${formatDuration(slotsCount)}</span></div>
      </div>
      <div class="finder-result-actions">
        <button type="button" class="btn finder-book-btn" data-finder-idx="${idx}">Занять</button>
        <button type="button" class="btn-outline finder-jump-btn" data-finder-idx="${idx}" title="Показать в расписании">📅</button>
      </div>
    </div>`;
  }).join('');
}

function openFinderModal() {
  initFinderHourSelects();
  const forceBtn = document.getElementById('finder-force-watch-btn');
  if (forceBtn) forceBtn.style.display = 'none';
  if (activeWatch) {
    finderHorizonDays = Number(activeWatch.horizonDays ?? activeWatch.horizon_days ?? 7);
    finderDaysMask = Number(activeWatch.daysMask ?? activeWatch.days_mask ?? 127);
    const fromEl = document.getElementById('finder-from-hour');
    const toEl = document.getElementById('finder-to-hour');
    const slotsEl = document.getElementById('finder-slots');
    if (fromEl && activeWatch.fromHour != null) fromEl.value = String(activeWatch.fromHour);
    if (toEl && activeWatch.toHour != null) toEl.value = String(activeWatch.toHour);
    if (slotsEl && (activeWatch.slotsCount ?? activeWatch.slots_count)) {
      slotsEl.value = String(activeWatch.slotsCount ?? activeWatch.slots_count);
    }
    const watchMachineVal = (activeWatch.anyMachine || activeWatch.any_machine || activeWatch.machineId === 'all')
      ? 'all'
      : (activeWatch.machineId ?? activeWatch.machine_id);
    renderFinderMachines(watchMachineVal);
    setFinderResult(`Активный поиск: ${formatWatchSummary(activeWatch)}`);
  } else {
    renderFinderMachines(machines.length > 1 ? 'all' : selectedMachine);
    setFinderResult('');
  }
  syncFinderUi();
  updateProfileWatchUi();
  renderFinderWindows([]);
  const modal = document.getElementById('finder-modal');
  if (modal) {
    modal.classList.add('open');
    pushModal(closeFinderModal);
  }
}

function closeFinderModal() {
  const modal = document.getElementById('finder-modal');
  if (modal) modal.classList.remove('open');
  popModal(closeFinderModal);
}

async function refreshPreferencesQuietly() {
  if (isDemo || !currentUser) return null;
  try {
    const data = await api('/api/preferences');
    activeWatch = data.watch || null;
    updateProfileWatchUi();
    return data;
  } catch {
    return null;
  }
}

let hotSlotMachineId = null;

function renderHotSlotsMachineFilter() {
  const wrap = document.getElementById('hot-slots-machine-wrap');
  const tabsEl = document.getElementById('hot-slots-machine-tabs');
  const hotToggle = document.getElementById('hot-slots-toggle');
  if (!wrap || !tabsEl) return;
  const shouldShow = Boolean(hotToggle?.checked) && machines.length > 1;
  if (!shouldShow) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  const items = [
    `<button type="button" class="hot-slots-machine-btn${hotSlotMachineId === null ? ' active' : ''}" data-id="all"><span>Обе</span></button>`,
    ...machines.map(m =>
      `<button type="button" class="hot-slots-machine-btn${hotSlotMachineId === m.id ? ' active' : ''}" data-id="${m.id}"><span class="machine-tab-dot" aria-hidden="true"></span><span>${esc(m.name)}</span></button>`
    ),
  ];
  tabsEl.innerHTML = items.join('');
}

async function loadNotificationSettings() {
  try {
    const data = await api('/api/preferences');
    const toggle = document.getElementById('reminders-toggle');
    if (toggle) toggle.checked = !!data.reminders;
    const hotToggle = document.getElementById('hot-slots-toggle');
    if (hotToggle) hotToggle.checked = !!data.hotSlots;
    hotSlotMachineId = data.hotSlotMachineId != null && Number.isFinite(Number(data.hotSlotMachineId))
      ? Number(data.hotSlotMachineId)
      : null;
    activeWatch = data.watch || null;
    renderHotSlotsMachineFilter();
    updateProfileWatchUi();
    setNotificationMessage('');
  } catch (e) {
    setNotificationMessage(e.message || 'Не удалось загрузить настройки.', true);
  }
}

async function runFinderSearch() {
  const slots = document.getElementById('finder-slots')?.value;
  const machineId = document.getElementById('finder-machine')?.value;
  const fromHour = document.getElementById('finder-from-hour')?.value ?? '8';
  const toHour = document.getElementById('finder-to-hour')?.value ?? '23';
  const forceBtn = document.getElementById('finder-force-watch-btn');
  if (forceBtn) forceBtn.style.display = 'none';
  if (!slots) return;
  setFinderResult('Ищем свободные окна…');
  renderFinderWindows([]);
  try {
    const params = new URLSearchParams({
      horizonDays: String(finderHorizonDays),
      daysMask: String(finderDaysMask),
      fromHour,
      toHour,
      slots,
    });
    if (machineId && machineId !== 'all') params.set('machineId', machineId);
    const data = await api(`/api/availability?${params.toString()}`);
    const list = data.windows || (data.window ? [data.window] : []);
    if (list.length) {
      setFinderResult(`Найдено ближайших окон: ${list.length}`);
      renderFinderWindows(list);
    } else {
      setFinderResult('Подходящих окон пока нет. Нажмите «🔔 Следить» — бот уведомит, как только освободится.');
    }
  } catch (e) {
    setFinderResult(e.message || 'Не удалось выполнить поиск.', true);
  }
}

async function saveFinderWatch(forceWatch = false) {
  const rawMachineVal = document.getElementById('finder-machine')?.value;
  const isAnyMachine = rawMachineVal === 'all' && machines.length > 1;
  const machineId = isAnyMachine ? 'all' : Number(rawMachineVal || machines[0]?.id);
  const slotsCount = Number(document.getElementById('finder-slots')?.value || 4);
  const fromHour = Number(document.getElementById('finder-from-hour')?.value ?? 8);
  const toHour = Number(document.getElementById('finder-to-hour')?.value ?? 23);
  const forceBtn = document.getElementById('finder-force-watch-btn');
  if ((!isAnyMachine && !machineId) || !slotsCount) return setFinderResult('Выберите машину и длительность.', true);
  setFinderResult('Сохраняем поиск…');
  renderFinderWindows([]);
  try {
    const res = await api('/api/availability', {
      method: 'POST',
      body: {
        machineId,
        anyMachine: isAnyMachine,
        slotsCount,
        horizonDays: finderHorizonDays,
        daysMask: finderDaysMask,
        fromHour,
        toHour,
        forceWatch,
      },
    });
    if (res.alreadyAvailable && !res.watch) {
      if (forceBtn) forceBtn.style.display = '';
      setFinderResult('Подходящие окна уже свободны прямо сейчас — выберите вариант ниже или нажмите «Всё равно включить поиск»:');
      renderFinderWindows(res.windows);
      return;
    }
    if (forceBtn) forceBtn.style.display = 'none';
    activeWatch = res.watch || null;
    updateProfileWatchUi();
    haptic.success();
    setFinderResult('Поиск включён! Пришлём уведомление в Telegram, если окно простоит свободным 5 минут.');
  } catch (e) {
    setFinderResult(e.message || 'Не удалось сохранить поиск.', true);
  }
}

async function cancelActiveWatch() {
  try {
    await api('/api/availability', { method: 'DELETE' });
    activeWatch = null;
    updateProfileWatchUi();
    setFinderResult('Поиск отменён.');
    haptic.light();
  } catch (e) {
    const msg = e.message || 'Не удалось отменить поиск.';
    setFinderResult(msg, true);
    toast(msg);
  }
}

document.getElementById('reminders-toggle')?.addEventListener('change', async (event) => {
  try {
    await api('/api/preferences', { method: 'PATCH', body: { reminders: !!event.target.checked } });
    setNotificationMessage(event.target.checked ? 'Напоминания включены.' : 'Напоминания выключены.');
  } catch (e) {
    event.target.checked = !event.target.checked;
    setNotificationMessage(e.message || 'Не удалось сохранить настройку.', true);
  }
});

document.getElementById('hot-slots-toggle')?.addEventListener('change', async (event) => {
  renderHotSlotsMachineFilter();
  try {
    await api('/api/preferences', { method: 'PATCH', body: { hotSlots: !!event.target.checked } });
    setNotificationMessage(event.target.checked ? 'Уведомления о горящих слотах включены.' : 'Уведомления о горящих слотах выключены.');
  } catch (e) {
    event.target.checked = !event.target.checked;
    renderHotSlotsMachineFilter();
    setNotificationMessage(e.message || 'Не удалось сохранить настройку.', true);
  }
});

document.getElementById('hot-slots-machine-tabs')?.addEventListener('click', async (event) => {
  const btn = event.target.closest?.('.hot-slots-machine-btn');
  if (!btn || !event.currentTarget.contains(btn)) return;
  const raw = btn.dataset.id;
  const nextId = raw === 'all' ? null : Number(raw);
  if (raw !== 'all' && !Number.isFinite(nextId)) return;
  if (nextId === hotSlotMachineId) return;
  const prevId = hotSlotMachineId;
  hotSlotMachineId = nextId;
  haptic.selection();
  renderHotSlotsMachineFilter();
  try {
    await api('/api/preferences', { method: 'PATCH', body: { hotSlotMachineId: nextId } });
    const label = nextId === null ? 'обе машинки' : (machines.find(m => m.id === nextId)?.name || 'выбранный этаж');
    setNotificationMessage(`Горящие слоты: ${label}.`);
  } catch (e) {
    hotSlotMachineId = prevId;
    renderHotSlotsMachineFilter();
    setNotificationMessage(e.message || 'Не удалось сохранить настройку.', true);
  }
});

document.getElementById('open-finder-btn')?.addEventListener('click', () => {
  haptic.light();
  openFinderModal();
});
document.getElementById('profile-watch-open')?.addEventListener('click', () => {
  haptic.light();
  openFinderModal();
});
document.getElementById('profile-watch-clear')?.addEventListener('click', cancelActiveWatch);
document.getElementById('finder-close-btn')?.addEventListener('click', closeFinderModal);
document.getElementById('finder-modal')?.addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeFinderModal();
});

document.getElementById('finder-horizon')?.addEventListener('click', (event) => {
  const chip = event.target.closest?.('.finder-horizon-chip');
  if (!chip) return;
  finderHorizonDays = Number(chip.dataset.days) || 7;
  syncFinderUi();
  renderFinderWindows([]);
  haptic.selection();
});

document.getElementById('finder-day-presets')?.addEventListener('click', (event) => {
  const chip = event.target.closest?.('.watch-preset-chip');
  if (!chip) return;
  finderDaysMask = Number(chip.dataset.mask) || 127;
  syncFinderUi();
  renderFinderWindows([]);
  haptic.selection();
});

document.getElementById('finder-weekdays')?.addEventListener('click', (event) => {
  const chip = event.target.closest?.('.finder-weekday-chip');
  if (!chip) return;
  const bit = Number(chip.dataset.bit);
  const nextMask = finderDaysMask ^ bit;
  if (nextMask === 0) return; // require at least one day
  finderDaysMask = nextMask;
  syncFinderUi();
  renderFinderWindows([]);
  haptic.selection();
});

document.getElementById('finder-presets')?.addEventListener('click', (event) => {
  const chip = event.target.closest?.('.watch-preset-chip');
  if (!chip) return;
  initFinderHourSelects();
  const fromEl = document.getElementById('finder-from-hour');
  const toEl = document.getElementById('finder-to-hour');
  if (fromEl) fromEl.value = chip.dataset.from;
  if (toEl) toEl.value = chip.dataset.to;
  syncFinderUi();
  renderFinderWindows([]);
  haptic.selection();
});

document.getElementById('finder-from-hour')?.addEventListener('change', () => {
  const fromEl = document.getElementById('finder-from-hour');
  const toEl = document.getElementById('finder-to-hour');
  if (fromEl && toEl && Number(fromEl.value) >= Number(toEl.value)) {
    toEl.value = String(Number(fromEl.value) + 1);
  }
  syncFinderUi();
  renderFinderWindows([]);
});

document.getElementById('finder-to-hour')?.addEventListener('change', () => {
  const fromEl = document.getElementById('finder-from-hour');
  const toEl = document.getElementById('finder-to-hour');
  if (fromEl && toEl && Number(toEl.value) <= Number(fromEl.value)) {
    fromEl.value = String(Number(toEl.value) - 1);
  }
  syncFinderUi();
  renderFinderWindows([]);
});

document.getElementById('finder-search-btn')?.addEventListener('click', runFinderSearch);
document.getElementById('finder-watch-btn')?.addEventListener('click', () => saveFinderWatch(false));
document.getElementById('finder-force-watch-btn')?.addEventListener('click', () => saveFinderWatch(true));
document.getElementById('finder-clear-btn')?.addEventListener('click', cancelActiveWatch);

document.getElementById('finder-windows-list')?.addEventListener('click', async (event) => {
  const jumpBtn = event.target.closest?.('.finder-jump-btn');
  if (jumpBtn) {
    const win = lastFinderWindows[Number(jumpBtn.dataset.finderIdx)];
    if (!win || !Array.isArray(win.slotStarts) || !win.slotStarts.length) return;
    haptic.medium();
    closeFinderModal();
    editingBooking = null;
    document.getElementById('edit-banner')?.classList.remove('visible');
    selectedMachine = Number(win.machineId);
    selectedDate = localDateMoscow(win.pickStartUtc || win.startUtc);
    selectedSlots = [...win.slotStarts];
    pendingScrollToSlotUtc = win.slotStarts[0];
    renderMachineTabs();
    applyMachineTheme();
    showScreen('schedule');
    return;
  }

  const bookBtn = event.target.closest?.('.finder-book-btn');
  if (!bookBtn) return;
  const win = lastFinderWindows[Number(bookBtn.dataset.finderIdx)];
  if (!win || !Array.isArray(win.slotStarts) || !win.slotStarts.length) return;

  const startIso = win.pickStartUtc || win.startUtc;
  const endIso = win.pickEndUtc || win.endUtc;
  const dayTxt = win.dayLabel || formatDateShortRu(localDateMoscow(startIso));
  const timeRange = `${localTimeMoscow(startIso)} – ${localTimeMoscow(endIso)}`;
  const machineLabel = win.machineName || machines.find(m => m.id === Number(win.machineId))?.name || '';
  const confirmHtml = `<div style="margin-bottom:4px;"><b>${esc(dayTxt)}</b> · ${timeRange}</div>` +
    (machineLabel ? `<div style="color:var(--hint); font-size:12.5px;">${esc(machineLabel)}</div>` : '');

  const { confirmed } = await showConfirmModal('Подтверждение бронирования', confirmHtml, { returnDetails: true });
  if (!confirmed) return;

  bookBtn.disabled = true;
  haptic.medium();
  try {
    const res = await api('/api/book', {
      method: 'POST',
      body: { machineId: win.machineId, slotStarts: win.slotStarts },
    });
    if (res.watchClosed) {
      activeWatch = null;
      updateProfileWatchUi();
    } else {
      refreshPreferencesQuietly();
    }
    closeFinderModal();
    editingBooking = null;
    document.getElementById('edit-banner')?.classList.remove('visible');
    selectedMachine = Number(win.machineId);
    selectedDate = localDateMoscow(startIso);
    selectedSlots = [];
    pendingScrollToSlotUtc = win.slotStarts[0];
    await fetchMyBookings(true).catch(() => {});
    haptic.success();
    toast(res.watchClosed ? 'Забронировано ✓ (поиск выполнен)' : 'Забронировано ✓');
    renderMachineTabs();
    applyMachineTheme();
    showScreen('schedule');
  } catch (e) {
    bookBtn.disabled = false;
    haptic.error();
    setFinderResult(e.message || 'Не удалось забронировать окно.', true);
    toast(e.message || 'Не удалось забронировать окно.');
  }
});

document.getElementById('prof-submit').addEventListener('click', async () => {
  const name = document.getElementById('prof-name').value.trim();
  const room = document.getElementById('prof-room').value.trim();
  const msgEl = document.getElementById('prof-msg');
  msgEl.textContent = '';
  msgEl.className = '';
  if (!name) {
    msgEl.className = 'form-error';
    msgEl.textContent = 'Введите имя';
    haptic.error();
    return;
  }
  if (!isValidRoom(room)) {
    msgEl.className = 'form-error';
    msgEl.textContent = 'Укажите реальную комнату (этажи 1–5, комнаты 1–21, например: 204)';
    haptic.error();
    return;
  }
  try {
    const data = await api('/api/me', { method: 'PATCH', body: { displayName: name, room } });
    currentUser = data.user;
    msgEl.className = 'form-success';
    msgEl.textContent = 'Сохранено ✓';
    haptic.success();
  } catch (e) {
    msgEl.className = 'form-error';
    msgEl.textContent = e.message;
    haptic.error();
  }
});

// ── Machines ──
async function loadMachines() {
  try {
    const data = await api('/api/machines');
    machines = data.machines || [];
    if (data.config) {
      appConfig = { ...appConfig, ...data.config };
    }

    defaultMachineId = resolveEffectiveDefaultMachineId();
    if (machines.length) {
      const hasValidSelected = selectedMachine != null && machines.some(m => m.id === selectedMachine);
      if (!hasValidSelected) {
        selectedMachine = defaultMachineId ?? getRoomNearestMachineId();
      }
    }
    renderMachineTabs();
    applyMachineTheme();
    renderFinderMachines();
    renderProfileDefaultMachine();
    return true;
  } catch (e) {
    machines = [];
    selectedMachine = null;
    renderMachineTabs();
    applyMachineTheme();
    renderProfileDefaultMachine();
    const container = document.getElementById('slots-container');
    if (container) {
      container.innerHTML = `<div class="empty-state">
        <div style="margin-top:8px">Не удалось загрузить список машин</div>
        <button class="btn-outline" onclick="loadMachines().then(ok => { if (ok) loadSchedule(); })" style="margin-top:12px">Повторить</button>
      </div>`;
    }
    return false;
  }
}

function renderMachineTabs() {
  const container = document.getElementById('machine-tabs');
  if (machines.length <= 1) { container.style.display = 'none'; applyMachineTheme(); return; }
  container.style.display = 'flex';
  container.innerHTML = machines.map(m =>
    `<button class="machine-tab${m.id === selectedMachine ? ' active' : ''}" data-id="${m.id}"><span class="machine-tab-dot" aria-hidden="true"></span><span>${esc(m.name)}</span></button>`
  ).join('');
  applyMachineTheme();
}

document.getElementById('machine-tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.machine-tab');
  if (!tab || !event.currentTarget.contains(tab)) return;
  const newMid = Number(tab.dataset.id);
  if (editingBooking && new Date(editingBooking.start_utc).getTime() <= Date.now() && newMid !== editingBooking.machine_id) {
    haptic.error();
    toast('Нельзя изменить машину для уже начавшейся стирки');
    return;
  }
  haptic.selection();
  selectedMachine = newMid;
  selectedSlots = [];
  updateFloatPanel();
  renderMachineTabs();
  applyMachineTheme();
  updateEditBanner();
  loadSchedule();
});

// ── Default Machine Picker & Profile Preference ──
async function setDefaultMachine(machineId) {
  const id = Number(machineId);
  if (defaultMachineSaveInProgress || !machines.some(m => m.id === id)) return false;
  if (!isDemo && currentUser) {
    defaultMachineSaveInProgress = true;
    try {
      await api('/api/preferences', { method: 'PATCH', body: { defaultMachineId: id } });
    } catch (e) {
      toast(e.message || 'Не удалось сохранить выбор');
      return false;
    } finally {
      defaultMachineSaveInProgress = false;
    }
  }

  defaultMachineId = id;
  setStoredDefaultMachineId(id);
  if (currentUser) currentUser.default_machine_id = id;
  renderProfileDefaultMachine();

  const changed = selectedMachine !== id;
  selectedMachine = id;
  if (changed) {
    selectedSlots = [];
    updateFloatPanel();
  }
  renderMachineTabs();
  applyMachineTheme();
  updateEditBanner();
  if (currentScreen === 'schedule') {
    loadSchedule();
  }

  toast(`Основная машинка · ${getMachineName(id)} ✓`);
  return true;
}

function renderProfileDefaultMachine() {
  const section = document.getElementById('profile-default-machine-section');
  const tabs = document.getElementById('profile-default-machine-tabs');
  if (!section || !tabs) return;
  if (machines.length <= 1) {
    section.style.display = 'none';
    tabs.innerHTML = '';
    return;
  }
  section.style.display = '';
  tabs.innerHTML = machines.map(m =>
    `<button type="button" class="default-machine-profile-btn${m.id === defaultMachineId ? ' active' : ''}" data-id="${m.id}"><span class="machine-tab-dot" aria-hidden="true"></span><span>${esc(m.name)}</span></button>`
  ).join('');
  renderHotSlotsMachineFilter();
}

function openDefaultMachineModal() {
  const modal = document.getElementById('default-machine-modal');
  const optionsEl = document.getElementById('default-machine-options');
  if (!modal || !optionsEl || machines.length <= 1) return;
  const nearestId = getRoomNearestMachineId();
  optionsEl.innerHTML = machines.map(m => {
    const isNearest = m.id === nearestId;
    const sub = m.guide?.subtitle || '';
    return `<button type="button" class="default-machine-option" data-id="${m.id}">
      <div class="default-machine-option-top">
        <span class="default-machine-option-title"><span class="machine-tab-dot" aria-hidden="true"></span><span>${esc(m.name)}</span></span>
        ${isNearest ? '<span class="default-machine-nearest">Ближе к вашей комнате</span>' : ''}
      </div>
      ${sub ? `<div class="default-machine-option-sub">${esc(sub)}</div>` : ''}
    </button>`;
  }).join('');
  modal.classList.add('open');
  pushModal(closeDefaultMachineModal);
}

function closeDefaultMachineModal() {
  const modal = document.getElementById('default-machine-modal');
  if (modal) modal.classList.remove('open');
  popModal(closeDefaultMachineModal);
}

function maybeShowDefaultMachinePrompt() {
  if (!currentUser || machines.length <= 1 || deepLinkMachineOverride || defaultMachineId != null) return false;
  if (document.getElementById('patch-note-modal')?.classList.contains('open')) return false;
  openDefaultMachineModal();
  return true;
}

document.getElementById('default-machine-options')?.addEventListener('click', async (event) => {
  const btn = event.target.closest?.('.default-machine-option');
  if (!btn || !event.currentTarget.contains(btn)) return;
  const id = Number(btn.dataset.id);
  if (!Number.isInteger(id)) return;
  if (await setDefaultMachine(id)) {
    haptic.success();
    closeDefaultMachineModal();
  }
});
document.getElementById('default-machine-modal')?.addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeDefaultMachineModal();
});
document.getElementById('profile-default-machine-tabs')?.addEventListener('click', (event) => {
  const btn = event.target.closest?.('.default-machine-profile-btn');
  if (!btn || !event.currentTarget.contains(btn)) return;
  const id = Number(btn.dataset.id);
  if (!Number.isInteger(id)) return;
  haptic.selection();
  return setDefaultMachine(id);
});

// ── Wash Program Guide Modal & 5th-Floor Calculator ──
let guideMachineId = null;
let calcState = {
  subTab: 'calc',
  programId: null,
  temp: null,
  timeSave: false,
  steam: false,
  spin: null,
  selectedOption: null,
  showApproxHint: false,
  showTempTip: false,
  showAiHelp: false,
  copiedAi: false,
  showCopyFallback: false,
};
let calcCopyResetTimer = null;
let calcCopySeq = 0;

function guideFavoritesStorageKey() {
  const accountId = currentUser?.telegram_id ?? currentUser?.id ?? 'demo';
  return `laundry_wash_favorites:${accountId}:${guideMachineId}`;
}

function readGuideFavorites() {
  try {
    const saved = JSON.parse(localStorage.getItem(guideFavoritesStorageKey()));
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveGuideFavorites(favorites) {
  try {
    localStorage.setItem(guideFavoritesStorageKey(), JSON.stringify(favorites));
    return true;
  } catch {
    haptic.error();
    toast('Не удалось сохранить избранное на этом устройстве');
    return false;
  }
}

const CONFIRMED_CALC_KEYS_STORAGE = 'laundry_confirmed_calc_keys';
function loadConfirmedCalcKeys() {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(CONFIRMED_CALC_KEYS_STORAGE);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) return new Set(parsed.filter(k => typeof k === 'string'));
    }
  } catch {}
  return new Set();
}
let confirmedCalcKeys = loadConfirmedCalcKeys();
function markCalcKeyConfirmed(configKey) {
  if (!configKey) return;
  confirmedCalcKeys.add(configKey);
  const arr = [...confirmedCalcKeys].slice(-50);
  confirmedCalcKeys = new Set(arr);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CONFIRMED_CALC_KEYS_STORAGE, JSON.stringify(arr));
    }
  } catch {}
}

let calcReportSnapshot = null;

function getCalcConfigPayload(program, state) {
  const temps = Array.isArray(program?.temps) ? program.temps : [];
  const temp = temps.length > 0 ? (state.temp ?? program.defaultTemp ?? null) : null;
  const timeSave = Boolean(program?.timeSave && state.timeSave);
  const steam = program?.steamMode === 'always' ? true : (program?.steamMode === 'optional' ? Boolean(state.steam) : false);
  const spin = state.spin !== null && state.spin !== undefined ? Number(state.spin) : null;
  const selectedOption = (state.selectedOption && program?.options?.[state.selectedOption]) ? state.selectedOption : null;
  return { programId: program.id, temp, timeSave, steam, spin, selectedOption };
}

function getCalcConfigKey(program, state) {
  const c = getCalcConfigPayload(program, state);
  return `${c.programId}|t=${c.temp ?? 'auto'}|ts=${c.timeSave ? 1 : 0}|st=${c.steam ? 1 : 0}|sp=${c.spin ?? 'def'}|opt=${c.selectedOption ?? 'none'}`;
}

function getCalcConfigSummaryRu(program, state) {
  const c = getCalcConfigPayload(program, state);
  const parts = [program.nameRu];
  if (c.temp !== null) parts.push(c.temp === 0 ? 'хол. (--)' : `${c.temp}°C`);
  if (c.spin === 0) parts.push('без отжима');
  else if (c.spin !== null) parts.push(`${c.spin} об/мин`);
  if (c.timeSave) parts.push('Ускорение');
  if (c.steam && program.steamMode === 'optional') parts.push('Пар');
  if (c.selectedOption) parts.push(CALC_OPTION_META[c.selectedOption]?.name || c.selectedOption);
  else if (program.defaultOption) parts.push(`без «${CALC_OPTION_META[program.defaultOption]?.name || program.defaultOption}»`);
  return parts.join(' · ');
}

function setCalcReportMsg(msg, isError = false) {
  const el = document.getElementById('calc-report-msg');
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--danger)' : 'var(--hint)';
}

function openCalcReportModal(snapshot) {
  calcReportSnapshot = snapshot;
  const summaryEl = document.getElementById('calc-report-summary');
  if (summaryEl) {
    summaryEl.innerHTML = `<div><b>${esc(snapshot.summaryRu)}</b></div><div style="color:var(--hint); margin-top:2px;">В калькуляторе сейчас: <b>${esc(formatMinutesRu(snapshot.res.minutes))}</b></div>`;
  }
  const hEl = document.getElementById('calc-report-hours');
  const mEl = document.getElementById('calc-report-mins');
  const cEl = document.getElementById('calc-report-comment');
  if (hEl) hEl.value = '';
  if (mEl) mEl.value = '';
  if (cEl) cEl.value = '';
  setCalcReportMsg('');
  const modal = document.getElementById('calc-report-modal');
  if (modal) {
    modal.classList.add('open');
    pushModal(closeCalcReportModal);
  }
}

function closeCalcReportModal() {
  const modal = document.getElementById('calc-report-modal');
  if (modal) modal.classList.remove('open');
  popModal(closeCalcReportModal);
}

function clearCalcCopyFeedback() {
  calcCopySeq += 1;
  if (calcCopyResetTimer !== null && typeof clearTimeout === 'function') {
    clearTimeout(calcCopyResetTimer);
    calcCopyResetTimer = null;
  }
  calcState.copiedAi = false;
  calcState.showCopyFallback = false;
  calcState.showAiHelp = false;
}

const CALC_OPTION_META = {
  prewash: {
    name: 'Предварительная стирка',
    hint: 'Короткая стирка перед основной — смывает сильную грязь, пыль и пятна. Порошок дополнительно в правый отсек I',
  },
  extra_rinse: {
    name: 'Доп. полоскание',
    hint: 'Лучше вымывает порошок и кондиционер — полезно для чувствительной кожи, аллергиков и плотных вещей',
  },
  anti_crease: {
    name: 'Антисминание',
    hint: 'Вещи меньше мнутся и не слёживаются в заломы, если не вытащить их сразу после стирки (барабан периодически проворачивает бельё после финиша)',
  },
};

function renderMachineIconSvg(iconId) {
  const wrap = (inner) => `<svg class="calc-svg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  switch (iconId) {
    case 'waves_with_up_arrow':
      // Open wash tub with wavy water surface + upward arrow rising above
      return wrap('<path d="M3 10l1.8 9.2A1.8 1.8 0 0 0 6.6 20.5h10.8a1.8 1.8 0 0 0 1.8-1.3L21 10"/><path d="M4.6 15.2c1.4-.9 2.8-.9 4.2 0s2.8.9 4.2 0 2.8-.9 4.2 0 2.1.7 2.8.3"/><path d="M12 11.5V3.5"/><path d="M8.8 6.7L12 3.5l3.2 3.2"/>');
    case 'shirt_on_hanger':
      // Coat hanger hook + clean t-shirt hanging on the hanger
      return wrap('<path d="M12 3.2a1.8 1.8 0 0 1 1.6 2.6c-.4.6-1.6 1-1.6 1.7v.5"/><path d="M6.5 10.2L12 8l5.5 2.2"/><path d="M6.5 10.2L4 12.6l2.2 2 1.3-1.1V20.5h9v-7l1.3 1.1 2.2-2-2.5-2.4"/>');
    case 'tub_with_I':
      // Open wash tub trapezoid with Roman numeral I inside
      return wrap('<path d="M3 7.5l2.2 11.2A1.8 1.8 0 0 0 7 20h10a1.8 1.8 0 0 0 1.8-1.3L21 7.5"/><path d="M3.6 10.5h16.8"/><path d="M12 12.6v4.6"/><path d="M10.4 12.6h3.2"/><path d="M10.4 17.2h3.2"/>');
    case 'cloud_with_lines':
      // Cloud outline with 3 steam waves underneath
      return wrap('<path d="M7 14h10.2a3.3 3.3 0 0 0 .5-6.5A4.7 4.7 0 0 0 8.6 6a3.8 3.8 0 0 0-1.6 8z"/><path d="M8 17.2v2.3"/><path d="M12 17.2v2.8"/><path d="M16 17.2v2.3"/>');
    case 'fast_forward_clock':
      // Partial clock arc with >> fast-forward chevrons
      return wrap('<path d="M19.5 12a7.5 7.5 0 1 1-3-6"/><path d="M9.5 9.2l3 2.8-3 2.8"/><path d="M13.5 9.2l3 2.8-3 2.8"/>');
    case 'celsius_symbol':
      // Crisp °C vector glyph
      return wrap('<circle cx="7.2" cy="7.8" r="2.2"/><path d="M19 8.5a5.5 5.5 0 1 0 0 7"/>');
    case 'spiral':
      // Clean spin spiral swirl
      return wrap('<path d="M12 12a1.2 1.2 0 1 0 1.2-1.2 2.8 2.8 0 0 0-2.8 2.8 4.6 4.6 0 0 0 4.6 4.6 6.6 6.6 0 0 0 6.2-6.6A8.4 8.4 0 0 0 12.8 3.5a9 9 0 0 0-8.8 9 7.8 7.8 0 0 0 5 7.3"/>');
    case 'plus':
      return wrap('<path d="M12 5v14"/><path d="M5 12h14"/>');
    case 'clock_with_arrow':
      // Clock face with circular arrow
      return wrap('<path d="M12 7.5v4.5l3 2"/><path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M17.5 3.5v3.2h3.2"/>');
    case 'play_pause':
      return wrap('<polygon points="5,6 13,12 5,18"/><path d="M16.5 6.5v11"/><path d="M20 6.5v11"/>');
    case 'key':
      return wrap('<circle cx="8" cy="12" r="3.5"/><path d="M11.5 12h9"/><path d="M17.5 12v3"/><path d="M20.5 12v2.2"/>');
    case 'speaker_muted':
      return wrap('<path d="M11 6.5L6.8 10H4v4h2.8L11 17.5z"/><path d="M15.5 9.5l5 5"/><path d="M20.5 9.5l-5 5"/>');
    case 'shirt_plus':
      // Shirt outline with + badge
      return wrap('<path d="M8.5 5.5L5 7.5 3.5 11l2.8 1.2V19h9.2"/><path d="M8.5 5.5a3.5 3.5 0 0 0 7 0l3.5 2 1.5 3.5-2.8 1.2v1.3"/><path d="M18.5 15v5"/><path d="M16 17.5h5"/>');
    default:
      return wrap('<circle cx="12" cy="12" r="4"/>');
  }
}

const CALC_POS_MAP = {
  top_left_of_timer: 'Слева сверху от таймера',
  bottom_left_of_timer: 'Слева снизу от таймера',
  left_of_timer: 'Слева от таймера',
  top_right_of_timer: 'Справа сверху от таймера',
  right_of_timer: 'Справа от таймера',
  right_column_top: 'Справа от таймера (верхний значок)',
  right_column_middle: 'Справа от таймера (средний значок)',
  right_column_bottom: 'Справа от таймера (нижний значок)',
};

const CALC_BUTTON_SHORT_NAMES = {
  steam: 'Пар',
  time_save: 'Ускорение (>>)',
  temperature: 'Температура (°C)',
  spin: 'Отжим',
  options: 'Доп. опции (+)',
  delay_end: 'Отсрочка',
  start_pause: 'Старт / Пауза',
};

const CALC_PROGRAM_NOTES = {
  baby: 'Без кондиционера',
  drum_clean: 'Пустой барабан, без белья и средств',
  spin_drain: 'Без моющего средства и кондиционера',
  rinse_softening: 'Без моющего средства',
  cotton: 'Для лучшего результата загружайте 2/3 барабана',
};

const CALC_PROGRAM_AI_NOTES_RU = {
  eco_40_60: 'хлопок слаб. загр., эко',
  cotton: 'хлопок/лён, загрузка 2/3',
  mix_synthetics: 'синтетика и смешанные ткани',
  wool_handwash: 'шерсть и деликатные вещи',
  pillow: 'подушки, одеяла, покрывала',
  power_49: 'короткая интенсивная, мало белья',
  speed_15: 'слабое загрязнение, мало белья',
  spin_drain: 'только отжим и слив, без средств',
  drum_clean: 'пустой барабан, без белья и средств',
  shirts: 'рубашки',
  rinse_softening: 'полоскание и отжим, без порошка',
  bedding: 'простыни, покрывала, шторы',
  baby: 'детское и нижнее, без кондиционера',
  extra_hygiene: 'от аллергенов 60°C с паром',
  easy_care: 'повседневное, лёгкое загрязнение',
};

function pluralizeSlotsRu(n) {
  const abs = Math.abs(Number(n) || 0) % 100;
  const last = abs % 10;
  if (abs >= 11 && abs <= 19) return 'слотов';
  if (last === 1) return 'слот';
  if (last >= 2 && last <= 4) return 'слота';
  return 'слотов';
}

function formatDeltaMinRu(delta) {
  const n = Number(delta) || 0;
  if (n > 0) return `+${n} мин`;
  if (n < 0) return `−${Math.abs(n)} мин`;
  return '+0 мин';
}

function getWashOptionDelta(program, opt, durationDeltas = {}) {
  if (!opt) return 0;
  if (opt === 'prewash') return Number(durationDeltas?.prewash ?? 20);
  if (opt === 'extra_rinse') {
    return program?.extraRinseDelta != null
      ? Number(program.extraRinseDelta)
      : Number(durationDeltas?.extra_rinse_fallback_estimated ?? 15);
  }
  if (opt === 'anti_crease') return Number(durationDeltas?.anti_crease ?? 0);
  return 0;
}

function calculateWashDuration(program, params = {}, durationDeltas = {}) {
  const tempKey = params.temp != null ? String(params.temp) : null;
  const baseMinutes = (tempKey != null && program.tempMinutes && program.tempMinutes[tempKey] != null)
    ? program.tempMinutes[tempKey]
    : program.defaultMinutes;
  let minutes = baseMinutes;

  const baseLabel = (tempKey != null && Array.isArray(program.temps) && program.temps.length > 0)
    ? (Number(params.temp) === 0 ? 'Холодная (--)' : `${params.temp}°C`)
    : 'База';
  const breakdown = [{ id: 'base', label: baseLabel, minutes: baseMinutes }];

  if (params.timeSave && program.timeSave) {
    if (tempKey != null && program.timeSaveMinutesByTemp && program.timeSaveMinutesByTemp[tempKey] != null) {
      const nextMinutes = Number(program.timeSaveMinutesByTemp[tempKey]);
      const delta = nextMinutes - minutes;
      minutes = nextMinutes;
      breakdown.push({ id: 'timeSave', label: 'Ускорение', delta });
    } else if (program.id === 'cotton' && params.temp != null && Number(params.temp) <= 20) {
      const nextMinutes = 71;
      const delta = nextMinutes - minutes;
      minutes = nextMinutes;
      breakdown.push({ id: 'timeSave', label: 'Ускорение', delta });
    } else {
      const delta = Number(program.timeSaveDelta) || 0;
      minutes += delta;
      breakdown.push({ id: 'timeSave', label: 'Ускорение', delta });
    }
  }

  if (params.steam && program.steamMode === 'optional') {
    const delta = Number(program.steamDelta) || 0;
    minutes += delta;
    breakdown.push({ id: 'steam', label: 'Пар', delta });
  }

  if (params.spin === 0) {
    const delta = Number(program.spinOffDelta) || 0;
    minutes += delta;
    breakdown.push({ id: 'spin', label: 'Без отжима', delta });
  }

  const defOpt = program.defaultOption ?? null;
  const rawOpt = params.selectedOption !== undefined ? params.selectedOption : defOpt;
  const chosenOpt = (rawOpt && program.options?.[rawOpt]) ? rawOpt : null;
  const optDelta = getWashOptionDelta(program, chosenOpt, durationDeltas) - getWashOptionDelta(program, defOpt, durationDeltas);
  if (chosenOpt !== defOpt) {
    minutes += optDelta;
    if (chosenOpt === null && defOpt) {
      const defName = CALC_OPTION_META[defOpt]?.name || defOpt;
      breakdown.push({ id: 'option', label: `Без «${defName}»`, delta: optDelta });
    } else if (chosenOpt) {
      const chosenName = CALC_OPTION_META[chosenOpt]?.name || chosenOpt;
      breakdown.push({ id: 'option', label: chosenName, delta: optDelta });
    }
  }

  minutes = Math.max(2, minutes);
  const slots = Math.ceil(minutes / 30);
  const isTightBoundary = (minutes % 30 === 0) || (minutes % 30 >= 25);

  const changed = [];
  if (Array.isArray(program.temps) && program.temps.length > 0 && params.temp != null && Number(params.temp) !== program.defaultTemp) {
    changed.push('temp');
  }
  if (program.timeSave && params.timeSave) {
    changed.push('timeSave');
  }
  if (program.steamMode === 'optional' && params.steam) {
    changed.push('steam');
  }
  const isSpinChanged = params.spin !== null && params.spin !== undefined && Number(params.spin) !== program.maxSpin;
  if (isSpinChanged) {
    changed.push('spin');
  }
  if (chosenOpt !== defOpt) {
    changed.push('option');
  }

  const isCotton30TimeSaveExact = (
    program.id === 'cotton' &&
    params.temp != null &&
    Number(params.temp) === 30 &&
    Boolean(params.timeSave) &&
    !params.steam &&
    !isSpinChanged &&
    chosenOpt === defOpt
  );

  let isExact = false;
  if (changed.length === 0 || isCotton30TimeSaveExact) {
    isExact = true;
  } else if (changed.length === 1) {
    const key = changed[0];
    if (key === 'temp') {
      const hasSupportedTemp = Array.isArray(program.temps) && program.temps.includes(Number(params.temp));
      const hasMappedTempMinutes = tempKey != null && program.tempMinutes != null && program.tempMinutes[tempKey] != null;
      isExact = hasSupportedTemp && hasMappedTempMinutes && Boolean(program.verified?.temps ?? program.verified?.temp);
    } else if (key === 'option') {
      isExact = (chosenOpt === null || chosenOpt === 'anti_crease')
        ? true
        : Boolean(program.verified?.[chosenOpt]);
    } else {
      isExact = Boolean(program.verified?.[key]);
    }
  } else {
    isExact = false;
  }

  return { minutes, slots, isExact, isTightBoundary, changed, breakdown };
}

function resetCalcProgram(program) {
  if (!program) return;
  calcState.programId = program.id;
  calcState.temp = program.defaultTemp ?? null;
  calcState.timeSave = false;
  calcState.steam = program.steamMode === 'always';
  calcState.spin = null;
  calcState.selectedOption = program.defaultOption ?? null;
}

function getActiveGuideMachine() {
  return machines.find(m => m.id === guideMachineId) || machines[0] || null;
}

function getAllowedMaxSpin(program, guide) {
  const progMax = Number(program?.maxSpin) || 1000;
  const guideMax = Number(guide?.maxSpinRpm) || 1000;
  return Math.min(progMax, guideMax);
}

function ensureCalcStateForGuide(calculator, guide) {
  const programs = Array.isArray(calculator?.programs) ? calculator.programs : [];
  if (!programs.length) return null;
  let prog = programs.find(p => p.id === calcState.programId);
  if (!prog) {
    prog = programs[0];
    resetCalcProgram(prog);
  }
  const allowedMaxSpin = getAllowedMaxSpin(prog, guide);
  if (calcState.spin != null && calcState.spin > allowedMaxSpin) {
    calcState.spin = null;
  }
  return prog;
}

function getSavedCalcPresets(guide) {
  const presets = new Map();
  for (const saved of readGuideFavorites()) {
    const program = guide.calculator.programs.find(p => p.id === saved?.programId);
    if (!program) continue;
    const config = getCalcConfigPayload(program, {
      temp: program.temps?.includes(saved.temp) ? saved.temp : null,
      spin: program.spinSteps?.includes(saved.spin) && saved.spin <= getAllowedMaxSpin(program, guide) ? saved.spin : null,
      steam: saved.steam === true,
      timeSave: saved.timeSave === true,
      selectedOption: Object.hasOwn(program.options ?? {}, saved.selectedOption) ? saved.selectedOption : null,
    });
    presets.set(getCalcConfigKey(program, config), { program, config });
  }
  return presets;
}

function renderSavedCalcPresets(presets) {
  if (!presets.size) return '';
  const items = [...presets].map(([key, { program, config }]) => {
    const label = getCalcConfigSummaryRu(program, config);
    const presetKey = escAttribute(key);
    return `
      <li class="calc-preset-item">
        <button type="button" class="calc-preset-apply" data-calc-action="apply-preset" data-preset-key="${presetKey}">${esc(label)}</button>
        <button type="button" class="calc-preset-remove" data-calc-action="remove-preset" data-preset-key="${presetKey}" aria-label="Удалить из избранного · ${escAttribute(label)}">✕</button>
      </li>`;
  }).join('');
  return `<div class="calc-section">
    <h4 class="calc-section-label">Сохранённые настройки</h4>
    <ul class="calc-preset-list">${items}</ul>
  </div>`;
}

function handleCalcPresetAction(guide, action, presetKey) {
  const presets = getSavedCalcPresets(guide);
  if (action === 'apply-preset') {
    const preset = presets.get(presetKey);
    if (!preset) return;
    Object.assign(calcState, preset.config);
    haptic.selection();
    renderGuideBody();
    document.getElementById('guide-body').scrollTop = 0;
    return;
  }

  let saved = false;
  if (action === 'remove-preset') {
    if (!presets.delete(presetKey)) return;
  } else {
    const program = ensureCalcStateForGuide(guide.calculator, guide);
    if (!program) return;
    const key = getCalcConfigKey(program, calcState);
    if (!presets.delete(key)) {
      presets.set(key, { program, config: getCalcConfigPayload(program, calcState) });
      saved = true;
    }
  }
  if (saveGuideFavorites([...presets.values()].map(({ config }) => config))) {
    haptic.selection();
    toast(saved ? 'Настройки сохранены' : 'Настройки убраны из избранного');
    renderGuideBody();
  }
}

function renderCalculatorTab(guide) {
  const calc = guide.calculator;
  const programs = [...(calc.programs || [])].sort((a, b) => (a.dialOrder || 0) - (b.dialOrder || 0));
  const program = ensureCalcStateForGuide(calc, guide);
  if (!program) {
    return '<div class="guide-empty">Программы калькулятора не загружены.</div>';
  }

  const res = calculateWashDuration(program, calcState, calc.durationDeltasMinutes);
  const timeText = `${res.isExact ? '' : '~'}${formatMinutesRu(res.minutes)}`;
  const hasTimeDelta = res.breakdown.some(item => item.id !== 'base' && Number(item.delta) !== 0);

  const breakdownHtml = res.breakdown.map(item => {
    if (item.id === 'base') {
      return `<span class="calc-delta-pill base">${esc(item.label)}: ${esc(formatMinutesRu(item.minutes))}</span>`;
    }
    const signCls = item.delta < 0 ? 'neg' : (item.delta > 0 ? 'pos' : 'zero');
    return `<span class="calc-delta-pill ${signCls}">${esc(item.label)} ${esc(formatDeltaMinRu(item.delta))}</span>`;
  }).join('');

  const practicalNote = CALC_PROGRAM_NOTES[program.id] || '';
  const temps = Array.isArray(program.temps) ? program.temps : [];
  const allowedMaxSpin = getAllowedMaxSpin(program, guide);
  const spinSteps = (Array.isArray(program.spinSteps) ? program.spinSteps : []).filter(rpm => rpm <= allowedMaxSpin);
  const spinOffAbs = Math.abs(Number(program.spinOffDelta) || 9);

  // Temperature control HTML
  let tempControlHtml = '';
  if (temps.length > 1) {
    tempControlHtml = `<div class="calc-pills-grid">${temps.map(t => {
      const label = t === 0 ? 'Холодная (--)' : `${t}°`;
      const active = calcState.temp === t ? ' active' : '';
      return `<button type="button" class="calc-pill${active}" data-calc-temp="${t}">${esc(label)}</button>`;
    }).join('')}</div>`;
  } else if (temps.length === 1) {
    tempControlHtml = `<div class="calc-locked-note">Фиксирована: ${esc(String(temps[0]))}°C</div>`;
  } else {
    tempControlHtml = '<div class="calc-locked-note">Автоматически (не регулируется)</div>';
  }

  // Spin control HTML
  const spinPills = [
    `<button type="button" class="calc-pill${calcState.spin === null ? ' active' : ''}" data-calc-spin="default">По умолч.</button>`,
    ...spinSteps.map(rpm => {
      const label = rpm === 0 ? '0 (без)' : String(rpm);
      const active = calcState.spin === rpm ? ' active' : '';
      return `<button type="button" class="calc-pill${active}" data-calc-spin="${rpm}">${esc(label)}</button>`;
    }),
  ].join('');

  // Steam row
  let steamRowHtml = '';
  if (program.steamMode === 'always') {
    steamRowHtml = `
      <div class="calc-toggle-row locked">
        <div class="calc-toggle-info">
          <div class="calc-toggle-title">💨 Пар</div>
          <div class="calc-toggle-sub">Включён всегда — дезинфицирует вещи и убирает аллергены паром (на этой программе не отключается)</div>
        </div>
        <span class="calc-status-chip locked-on">Всегда вкл</span>
      </div>`;
  } else if (program.steamMode === 'optional') {
    const active = calcState.steam;
    steamRowHtml = `
      <button type="button" class="calc-toggle-row${active ? ' active' : ''}" data-calc-toggle="steam" aria-pressed="${active ? 'true' : 'false'}">
        <div class="calc-toggle-info">
          <div class="calc-toggle-title">💨 Пар</div>
          <div class="calc-toggle-sub">Разглаживает складки (проще гладить), освежает вещи и убивает бактерии/аллергены паром в конце цикла</div>
        </div>
        <div class="calc-toggle-right">
          <span class="calc-badge-delta pos">${esc(formatDeltaMinRu(program.steamDelta))}</span>
          <span class="calc-switch${active ? ' on' : ''}" aria-hidden="true"></span>
        </div>
      </button>`;
  } else {
    steamRowHtml = `
      <div class="calc-toggle-row disabled">
        <div class="calc-toggle-info">
          <div class="calc-toggle-title">💨 Пар</div>
          <div class="calc-toggle-sub">Недоступно на этой программе</div>
        </div>
        <span class="calc-status-chip off">—</span>
      </div>`;
  }

  // TimeSave row
  let timeSaveRowHtml = '';
  if (program.timeSave) {
    const active = calcState.timeSave;
    const tKey = calcState.temp != null ? String(calcState.temp) : null;
    const baseAtTemp = (tKey != null && program.tempMinutes?.[tKey] != null)
      ? Number(program.tempMinutes[tKey])
      : program.defaultMinutes;
    let tsBadge = formatDeltaMinRu(program.timeSaveDelta);
    if (tKey != null && program.timeSaveMinutesByTemp?.[tKey] != null) {
      tsBadge = formatDeltaMinRu(Number(program.timeSaveMinutesByTemp[tKey]) - baseAtTemp);
    } else if (program.id === 'cotton' && calcState.temp != null && Number(calcState.temp) <= 20) {
      tsBadge = `~${formatDeltaMinRu(71 - baseAtTemp)}`;
    }
    timeSaveRowHtml = `
      <button type="button" class="calc-toggle-row${active ? ' active' : ''}" data-calc-toggle="timeSave" aria-pressed="${active ? 'true' : 'false'}">
        <div class="calc-toggle-info">
          <div class="calc-toggle-title">⏩ Ускорение (&gt;&gt;)</div>
          <div class="calc-toggle-sub">Укорачивает основной этап стирки и полоскания — подходит для несильно грязных вещей и неполной загрузки</div>
        </div>
        <div class="calc-toggle-right">
          <span class="calc-badge-delta neg">${esc(tsBadge)}</span>
          <span class="calc-switch${active ? ' on' : ''}" aria-hidden="true"></span>
        </div>
      </button>`;
  } else {
    timeSaveRowHtml = `
      <div class="calc-toggle-row disabled">
        <div class="calc-toggle-info">
          <div class="calc-toggle-title">⏩ Ускорение (&gt;&gt;)</div>
          <div class="calc-toggle-sub">Недоступно на этой программе</div>
        </div>
        <span class="calc-status-chip off">—</span>
      </div>`;
  }

  // Extra options (+) — mutually exclusive radio
  const optRowsHtml = ['prewash', 'extra_rinse', 'anti_crease'].map(optId => {
    const meta = CALC_OPTION_META[optId];
    const supported = Boolean(program.options?.[optId]);
    const isDefault = program.defaultOption === optId;
    const isSelected = calcState.selectedOption === optId;
    const deltaVal = getWashOptionDelta(program, optId, calc.durationDeltasMinutes);
    const isEstimatedDelta = optId === 'extra_rinse' && program.extraRinseDelta == null;

    if (!supported) {
      return `
        <div class="calc-toggle-row disabled">
          <div class="calc-toggle-info">
            <div class="calc-toggle-title">${esc(meta.name)}</div>
            <div class="calc-toggle-sub">Недоступно на этой программе</div>
          </div>
          <span class="calc-status-chip off">—</span>
        </div>`;
    }

    let subText = meta.hint;
    if (optId === 'extra_rinse' && isDefault) {
      subText = `Лучше вымывает порошок (вкл. по умолчанию; снятие или выбор другой опции сэкономит ${deltaVal} мин)`;
    }
    const deltaLabel = isEstimatedDelta ? `~${formatDeltaMinRu(deltaVal)}` : formatDeltaMinRu(deltaVal);
    const badgeCls = deltaVal > 0 ? 'pos' : 'zero';

    return `
      <button type="button" class="calc-toggle-row${isSelected ? ' active' : ''}" data-calc-option="${optId}" role="radio" aria-checked="${isSelected ? 'true' : 'false'}">
        <div class="calc-toggle-info">
          <div class="calc-toggle-title">${esc(meta.name)}</div>
          <div class="calc-toggle-sub">${esc(subText)}</div>
        </div>
        <div class="calc-toggle-right">
          <span class="calc-badge-delta ${badgeCls}">${esc(deltaLabel)}</span>
          <span class="calc-radio${isSelected ? ' on' : ''}" aria-hidden="true"></span>
        </div>
      </button>`;
  }).join('');

  const configKey = getCalcConfigKey(program, calcState);
  const isConfirmedByMe = confirmedCalcKeys.has(configKey);
  const presets = getSavedCalcPresets(guide);
  const isSaved = presets.has(configKey);

  return `
    <div class="calc-result-card">
      <div class="calc-result-top">
        <div class="calc-result-time-wrap">
          <div class="calc-result-time">${esc(timeText)}</div>
        </div>
        <div class="calc-result-badges">
          <span class="calc-exact-pill ${res.isExact ? 'exact' : 'approx'}">${res.isExact ? '✓ Точно' : '~ Примерно'}</span>
          <button type="button" class="calc-help-btn" data-calc-action="toggle-approx-hint" aria-label="Что означает точность расчёта">?</button>
          <button type="button" class="calc-help-btn calc-flag-btn" data-calc-action="report-time" aria-label="Сообщить о другом времени">🚩</button>
          ${res.changed.length > 0 ? '<button type="button" class="calc-reset-btn" data-calc-action="reset">Сбросить</button>' : ''}
        </div>
      </div>
      ${calcState.showApproxHint ? `
        <div class="calc-inline-tip">
          <b>✓ Точно</b> — время замерено на реальной машине. <b>~ Примерно</b> — опция ещё не замерялась на этой программе или выбрано 2 и более параметров одновременно (их комбинации могут немного отличаться от суммы дельт).
        </div>
      ` : ''}
      ${res.minutes > 240 ? `
        <div class="calc-info-banner">
          <span>ℹ️</span>
          <span>Цикл дольше 4 ч — дневного лимита записи</span>
        </div>
      ` : ''}
      ${res.changed.length > 0 && hasTimeDelta ? `<div class="calc-breakdown-row">${breakdownHtml}</div>` : ''}
      ${!res.isExact ? `
        <div class="calc-confirm-bar">
          ${isConfirmedByMe ? `
            <span class="calc-confirm-done">✓ Вы подтвердили этот замер</span>
            <button type="button" class="calc-confirm-link" data-calc-action="report-time">Другое время</button>
          ` : `
            <span class="calc-confirm-hint">На дисплее машинки именно так?</span>
            <button type="button" class="calc-confirm-btn" data-calc-action="confirm-time">✓ Подтверждаю (${esc(formatMinutesRu(res.minutes))})</button>
          `}
        </div>
      ` : ''}
      <button type="button" class="calc-preset-save" data-calc-action="toggle-preset" aria-pressed="${isSaved}" title="${isSaved ? 'Убрать из избранного' : 'Сохранить настройки'}">
        <span aria-hidden="true">${isSaved ? '★' : '☆'}</span>
        ${isSaved ? 'Настройки сохранены' : 'Сохранить настройки'}
      </button>
    </div>

    ${renderSavedCalcPresets(presets)}

    <div class="calc-section">
      <label class="calc-section-label" for="calc-program-select">Программа (по шкале селектора 1–15)</label>
      <select id="calc-program-select" class="form-input calc-program-select">
        ${programs.map(p => `<option value="${esc(p.id)}"${p.id === program.id ? ' selected' : ''}>${p.dialOrder}. ${esc(p.nameRu)} · ${esc(formatMinutesRu(p.defaultMinutes))}</option>`).join('')}
      </select>
      <div class="calc-program-desc-card">
        <div class="calc-program-desc-text">${esc(program.description)}</div>
        ${practicalNote ? `<div class="calc-program-note">💡 ${esc(practicalNote)}</div>` : ''}
      </div>
    </div>

    <div class="calc-section">
      <div class="calc-section-head">
        <span class="calc-section-label">Температура (°C)</span>
        <button type="button" class="calc-help-btn small" data-calc-action="toggle-temp-tip" aria-label="Как менять температуру на машине">?</button>
      </div>
      ${calcState.showTempTip ? `
        <div class="calc-inline-tip">
          Как менять на машине: 1-й тап показывает текущую °C, следующие тапы листают по кругу («--» = холодная вода), пауза 2–3 сек сохраняет выбор.
        </div>
      ` : ''}
      ${tempControlHtml}
    </div>

    <div class="calc-section">
      <div class="calc-section-head">
        <span class="calc-section-label">Отжим (об/мин)</span>
        <span class="calc-section-meta">макс. ${allowedMaxSpin}</span>
      </div>
      <div class="calc-pills-grid">${spinPills}</div>
      <div class="calc-field-hint">
        «0 (без)» экономит ${spinOffAbs} мин; 400–${allowedMaxSpin} время не меняют (на 600 бывает +1 мин).
      </div>
    </div>

    <div class="calc-section">
      <div class="calc-section-label">Пар и ускорение</div>
      <div class="calc-toggles-list">
        ${steamRowHtml}
        ${timeSaveRowHtml}
      </div>
    </div>

    <div class="calc-section">
      <div class="calc-section-head">
        <span class="calc-section-label">Доп. опции (+)</span>
        <span class="calc-section-meta">можно выбрать одну</span>
      </div>
      <div class="calc-toggles-list" role="radiogroup" aria-label="Доп. опции">
        ${optRowsHtml}
      </div>
    </div>
  `;
}

function formatPanelCopyRu(text) {
  return String(text || '')
    .replace('(baby, extra_hygiene)', '(Детское, Экстра гигиена)')
    .replace('cotton, speed_15, baby', '«Хлопок», «Быстрая 15\'», «Детское»')
    .replace('prewash -> extra_rinse -> anti_crease -> none', 'Предв. стирка → Доп. полоскание → Антисминание → Выкл.')
    .replace('radio-переключатель', 'можно выбрать только одну')
    .replace('(только при prewash)', '(только если включена опция)')
    .replace('при prewash', 'при предварительной стирке')
    .replace('(maxSpin=600)', '(макс. 600 об/мин)')
    .replace('до maxSpin программы', 'до максимального отжима программы')
    .replace(/\bcotton\b/g, '«Хлопок»')
    .replace(/\bspeed_15\b/g, '«Быстрая 15\'»')
    .replace(/\bbaby\b/g, '«Детское»')
    .replace(/\bextra_hygiene\b/g, '«Экстра гигиена»')
    .replace(/\bprewash\b/g, 'Предварительная стирка')
    .replace(/\bextra_rinse\b/g, 'Доп. полоскание')
    .replace(/\banti_crease\b/g, 'Антисминание')
    .replace(/\bnone\b/g, 'Выкл.');
}

function renderCalculatorPanelTab(guide) {
  const controls = guide.calculator?.controls || {};
  const buttons = Array.isArray(controls.touchButtonsLeftToRight) ? controls.touchButtonsLeftToRight : [];
  const combos = Array.isArray(controls.buttonCombos) ? controls.buttonCombos : [];
  const indicators = Array.isArray(controls.displayIndicators) ? controls.displayIndicators : [];
  const drawer = Array.isArray(controls.detergentDrawerLeftToRight) ? controls.detergentDrawerLeftToRight : [];

  const buttonsHtml = buttons.map(b => {
    const iconSvg = renderMachineIconSvg(b.icon);
    const durBadge = b.affectsDuration
      ? '<span class="calc-panel-tag affects">Меняет время</span>'
      : '<span class="calc-panel-tag neutral">Не меняет время</span>';
    return `
      <div class="calc-panel-item">
        <div class="calc-panel-item-head">
          <div class="calc-panel-item-title">
            <span class="calc-panel-num">${b.position}</span>
            <span class="calc-panel-icon" aria-hidden="true">${iconSvg}</span>
            <span>${esc(b.name)}</span>
          </div>
          ${durBadge}
        </div>
        ${b.behaviorNotes ? `<div class="calc-panel-item-desc">${esc(formatPanelCopyRu(b.behaviorNotes))}</div>` : ''}
      </div>`;
  }).join('');

  const combosHtml = combos.map(c => {
    const iconSvg = renderMachineIconSvg(c.icon);
    const btnNames = (c.buttons || []).map(id => CALC_BUTTON_SHORT_NAMES[id] || id).join(' + ');
    return `
      <div class="calc-panel-item combo">
        <div class="calc-panel-item-head">
          <div class="calc-panel-item-title">
            <span class="calc-panel-icon" aria-hidden="true">${iconSvg}</span>
            <span>${esc(c.name)}</span>
          </div>
          <span class="calc-panel-tag neutral">Держать ${c.holdSeconds || 3} сек</span>
        </div>
        <div class="calc-panel-item-desc">Зажать одновременно: <b>${esc(btnNames)}</b></div>
      </div>`;
  }).join('');

  const indicatorsHtml = indicators.map(ind => {
    const iconSvg = renderMachineIconSvg(ind.icon);
    const posText = CALC_POS_MAP[ind.position] || ind.position || '';
    return `
      <div class="calc-indicator-row">
        <span class="calc-indicator-icon" aria-hidden="true">${iconSvg}</span>
        <div class="calc-indicator-body">
          <div class="calc-indicator-meaning">${esc(formatPanelCopyRu(ind.meaning))}</div>
          ${posText ? `<div class="calc-indicator-pos">${esc(posText)}</div>` : ''}
        </div>
      </div>`;
  }).join('');

  const drawerHtml = drawer.map(comp => {
    const sym = comp.symbol === 'flower' ? '✿' : comp.symbol;
    return `
      <div class="calc-drawer-cell">
        <div class="calc-drawer-sym">${esc(sym)}</div>
        <div class="calc-drawer-purpose">${esc(formatPanelCopyRu(comp.purpose))}</div>
      </div>`;
  }).join('');

  return `
    <div class="calc-section">
      <div class="calc-section-label">Лоток для средств (слева направо)</div>
      <div class="calc-drawer-grid">${drawerHtml}</div>
    </div>

    <div class="calc-section">
      <div class="calc-section-label">Скрытые комбинации (держать 3 сек)</div>
      <div class="calc-panel-list">${combosHtml}</div>
    </div>

    <div class="calc-section">
      <div class="calc-section-label">Сенсорные кнопки панели (слева направо, 1–7)</div>
      <div class="calc-panel-list">${buttonsHtml}</div>
    </div>

    <div class="calc-section">
      <div class="calc-section-label">Значки на дисплее</div>
      <div class="calc-indicators-card">${indicatorsHtml}</div>
    </div>
  `;
}

function buildMachineAiConfig(guide) {
  if (!guide) return '';

  // Calculator mode (Gorenje G200 SimpliCare)
  if (guide.mode === 'calculator' && guide.calculator) {
    const calc = guide.calculator;
    const m = calc.machine || {};
    const deltas = calc.durationDeltasMinutes || {};
    const programs = [...(calc.programs || [])].sort((a, b) => (a.dialOrder || 0) - (b.dialOrder || 0));
    const modelName = [m.brand, m.series].filter(Boolean).join(' ') || 'Стиральная машина';
    const guideMaxSpin = Number(guide.maxSpinRpm) || 1000;
    const allowedSpinSteps = (Array.isArray(m.spinStepsRpm) ? m.spinStepsRpm : [0, 400, 600, 800, 1000])
      .filter(rpm => rpm <= guideMaxSpin);
    const cotton = programs.find(p => p.id === 'cotton');
    const cleanCell = (v) => String(v ?? '').replace(/;/g, ',');
    const extraRinseFallback = Number(deltas.extra_rinse_fallback_estimated ?? 15);

    const lines = [
      `Машина: ${modelName}, до ${guide.maxLoadKg || 9} кг. Отжим: ${allowedSpinSteps.join(', ')} об/мин (рек. 800, макс. ${guideMaxSpin} в крайних случаях).`,
      'Расчёт времени (мин): база по °C + модификаторы, минимум 2 мин. Доп. опции (+) взаимоисключающие (максимум одна опция: Предв. / Доп.пол. / Антисм. / нет).',
      `Дельты: Пар +${deltas.steam}, Предв. стирка +${deltas.prewash} (отсек I), Доп. полоскание — по программе (+6..+18 или +${extraRinseFallback}≈), Антисминание +${deltas.anti_crease ?? 0}, Отжим 400–${guideMaxSpin} = +0 (на 600 бывает +1), Без отжима (0) = −${Math.abs(deltas.spin_off_standard)} (на макс. 600: −${Math.abs(deltas.spin_off_delicate_600)}).`,
    ];
    if (cotton) {
      const specialParts = [];
      if (cotton.defaultOption === 'extra_rinse' && cotton.extraRinseDelta != null) {
        specialParts.push(`«${cotton.nameRu}» по умолч. ${cotton.defaultMinutes} мин уже включает Доп. полоскание (+${cotton.extraRinseDelta}; снятие/Антисм. = −${cotton.extraRinseDelta}, выбор Предв. = +${Number(deltas.prewash) - Number(cotton.extraRinseDelta)})`);
      }
      if (cotton.timeSaveMinutesByTemp) {
        const ts30 = cotton.timeSaveMinutesByTemp['30'];
        const ts40 = cotton.timeSaveMinutesByTemp['40'];
        specialParts.push(`«${cotton.nameRu}» + Ускорение: 30°→${ts30} мин (точно), 40°→${ts40} мин (точно), 0/20°→≈71 мин, 60/90°→−${Math.abs(cotton.timeSaveDelta)} мин`);
      }
      if (specialParts.length) {
        lines.push(`Особое: ${specialParts.join('; ')}.`);
      }
    }
    lines.push('Точность: базовые времена, °C, Пар и Ускорение точные (вкл. Хлопок 30°+Уск.); 2+ изменений или ≈ — оценка.');
    lines.push('');
    lines.push('Режимы (название ; мин ; °C ; макс. отжим ; опции ; заметка):');

    for (const p of programs) {
      const hasDefRinse = p.defaultOption === 'extra_rinse';
      const allowedMaxSpin = getAllowedMaxSpin(p, guide);
      const minsCol = hasDefRinse ? `${p.defaultMinutes} (с доп.пол.)` : String(p.defaultMinutes);

      let tempCol = 'авто';
      const temps = Array.isArray(p.temps) ? p.temps : [];
      if (temps.length === 1) {
        tempCol = `${temps[0]}° фикс.`;
      } else if (temps.length > 1) {
        const mappedVals = p.tempMinutes
          ? temps.map(t => p.tempMinutes[String(t)]).filter(v => v != null)
          : [];
        const hasVaryingTempMin = new Set(mappedVals).size > 1;
        if (hasVaryingTempMin) {
          const groups = [];
          for (const t of temps) {
            const val = p.tempMinutes[String(t)];
            const prev = groups[groups.length - 1];
            if (prev && prev.val === val) prev.ts.push(t);
            else groups.push({ ts: [t], val });
          }
          const mapStr = groups.map(g => `${g.ts.join('/')}°:${g.val}`).join(', ');
          tempCol = `${mapStr} (умолч. ${p.defaultTemp}°${p.verified?.temps === false ? ', ≈' : ''})`;
        } else {
          tempCol = `${temps.join('/')}° (умолч. ${p.defaultTemp}°${p.verified?.temps === false ? ', ≈' : ''})`;
        }
      }

      const optList = [];
      if (p.steamMode === 'always') {
        optList.push('Пар (всегда)');
      } else if (p.steamMode === 'optional') {
        optList.push(`Пар +${p.steamDelta}${p.verified?.steam === false ? '≈' : ''}`);
      }
      if (p.timeSave) {
        optList.push(`Уск. −${Math.abs(p.timeSaveDelta)}`);
      }
      if (p.options?.prewash) {
        optList.push(`Предв. +${deltas.prewash}${p.verified?.prewash === false ? '≈' : ''}`);
      }
      if (p.options?.extra_rinse) {
        const erDelta = p.extraRinseDelta != null ? p.extraRinseDelta : extraRinseFallback;
        const approxMark = (p.extraRinseDelta == null || p.verified?.extra_rinse === false) ? '≈' : '';
        optList.push(hasDefRinse ? `Доп.пол. +${erDelta}${approxMark} (умолч.)` : `Доп.пол. +${erDelta}${approxMark}`);
      }
      if (p.options?.anti_crease) {
        optList.push('Антисм.');
      }
      const optsCol = optList.length ? optList.join(', ') : '—';

      const noteCol = CALC_PROGRAM_AI_NOTES_RU[p.id] || p.description || '';
      lines.push([p.nameRu, minsCol, tempCol, allowedMaxSpin, optsCol, noteCol].map(cleanCell).join(' ; '));
    }

    return lines.join('\n');
  }

  // Static guide mode
  if (Array.isArray(guide.programs) && guide.programs.length) {
    const cleanCell = (v) => String(v ?? '').replace(/;/g, ',');
    const lines = [
      `Машина: до ${guide.maxLoadKg || 6} кг. Отжим: рек. 600, макс. ${guide.maxSpinRpm || 800} об/мин.`,
      '',
      'Режимы (название ; мин ; °C ; макс. кг ; макс. отжим):',
    ];
    for (const p of guide.programs) {
      const cols = [
        p.name,
        p.durationMin != null ? String(p.durationMin) : '—',
        p.temp || '—',
        p.maxLoadKg || '—',
        p.maxSpinRpm != null ? String(p.maxSpinRpm) : '—',
      ];
      lines.push(cols.map(cleanCell).join(' ; '));
    }
    return lines.join('\n');
  }

  return '';
}

function buildCalculatorAiPrompt(guide) {
  return buildMachineAiConfig(guide);
}

async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  if (!str) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
      const ta = document.createElement('textarea');
      ta.value = str;
      if (typeof ta.setAttribute === 'function') ta.setAttribute('readonly', '');
      if (ta.style) {
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        ta.style.fontSize = '16px';
      }
      document.body.appendChild(ta);
      try {
        if (typeof ta.select === 'function') ta.select();
        if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, str.length);
        return typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
      } finally {
        if (ta.parentNode && typeof ta.parentNode.removeChild === 'function') {
          ta.parentNode.removeChild(ta);
        } else if (typeof ta.remove === 'function') {
          ta.remove();
        } else if (typeof document.body.removeChild === 'function') {
          document.body.removeChild(ta);
        }
      }
    }
  } catch {}
  return false;
}

function renderAiCopySection(guide) {
  const copyRowHtml = `
    <div class="calc-ai-copy-row">
      <button type="button" class="calc-ai-copy-btn${calcState.copiedAi ? ' copied' : ''}" data-calc-action="copy-ai">
        <span class="calc-ai-copy-label">${calcState.copiedAi ? '✓ Скопировано в буфер' : '✨ Скопировать для нейросети'}</span>
      </button>
      <button type="button" class="calc-help-btn" data-calc-action="toggle-ai-help" aria-label="Зачем копировать для нейросети">?</button>
    </div>
  `;
  const helpHtml = calcState.showAiHelp ? `
    <div class="calc-inline-tip">
      Копирует компактный конфиг стиральной машины (режимы, время, °C, отжим и опции), чтобы нейросеть понимала её работу и могла подобрать режим.
    </div>
  ` : '';
  const fallbackHtml = calcState.showCopyFallback ? `
    <div class="calc-ai-fallback-box">
      <div class="calc-ai-fallback-head">
        <span>Выделите и скопируйте текст вручную:</span>
        <button type="button" class="calc-ai-fallback-close" data-calc-action="close-copy-fallback" aria-label="Скрыть">✕</button>
      </div>
      <textarea class="calc-ai-fallback-text" readonly rows="5">${esc(buildMachineAiConfig(guide))}</textarea>
    </div>
  ` : '';
  return copyRowHtml + helpHtml + fallbackHtml;
}

function renderCalculatorGuide(bodyEl, guide) {
  const isPanel = calcState.subTab === 'panel';
  const spinBannerHtml = guide.spinRecommendation
    ? `<div class="guide-spin-note danger"><span class="guide-spin-note-icon" aria-hidden="true">⚠️</span><span>${esc(guide.spinRecommendation)}</span></div>`
    : '';
  const subTabsHtml = `
    <div class="calc-subtabs" role="tablist">
      <button type="button" class="calc-subtab${!isPanel ? ' active' : ''}" data-calc-subtab="calc" role="tab" aria-selected="${!isPanel ? 'true' : 'false'}">⏱ Калькулятор</button>
      <button type="button" class="calc-subtab${isPanel ? ' active' : ''}" data-calc-subtab="panel" role="tab" aria-selected="${isPanel ? 'true' : 'false'}">🎛 Панель и фичи</button>
    </div>
  `;
  const contentHtml = isPanel ? renderCalculatorPanelTab(guide) : renderCalculatorTab(guide);
  bodyEl.innerHTML = spinBannerHtml + subTabsHtml + renderAiCopySection(guide) + contentHtml;
}

function openGuideModal() {
  guideMachineId = selectedMachine ?? machines[0]?.id ?? null;
  renderGuideModal();
  const modal = document.getElementById('guide-modal');
  if (modal) {
    modal.classList.add('open');
    pushModal(closeGuideModal);
  }
}

function closeGuideModal() {
  clearCalcCopyFeedback();
  const modal = document.getElementById('guide-modal');
  if (modal) modal.classList.remove('open');
  popModal(closeGuideModal);
}

function renderGuideFloorTabs() {
  const tabsEl = document.getElementById('guide-floor-tabs');
  if (!tabsEl) return;
  if (machines.length <= 1) {
    tabsEl.style.display = 'none';
    tabsEl.innerHTML = '';
    return;
  }
  tabsEl.style.display = 'flex';
  tabsEl.innerHTML = machines.map(m =>
    `<button type="button" class="guide-floor-tab${m.id === guideMachineId ? ' active' : ''}" data-id="${m.id}"><span class="machine-tab-dot" aria-hidden="true"></span><span>${esc(m.name)}</span></button>`
  ).join('');
}

function renderGuideProgramCard(prog, isFavorite) {
  let durHtml = '';
  const hasVariants = Array.isArray(prog.durationVariants) && prog.durationVariants.length > 0;
  const hasRange = Array.isArray(prog.durationRangeMin) && prog.durationRangeMin.length === 2
    && Number.isFinite(Number(prog.durationRangeMin[0])) && Number.isFinite(Number(prog.durationRangeMin[1]));
  const noteText = prog.durationNote || prog.durationSource || '';

  if (prog.durationMin != null) {
    const mins = Number(prog.durationMin);
    const label = mins >= 60
      ? `${formatMinutesRu(mins)} <span class="guide-dur-mins">(${mins} мин)</span>`
      : `${mins} мин`;
    const sourceHtml = noteText
      ? `<div class="guide-dur-source">${esc(noteText)}</div>`
      : '';
    durHtml = `<div class="guide-dur-wrap"><span class="guide-dur-badge">${label}</span>${sourceHtml}</div>`;
  } else if (hasRange) {
    const minM = Number(prog.durationRangeMin[0]);
    const maxM = Number(prog.durationRangeMin[1]);
    const badgeLabel = maxM < 60
      ? `~${minM}–${maxM} мин`
      : `~${formatMinutesCompactRu(minM)} – ${formatMinutesCompactRu(maxM)}`;
    const subParts = [];
    if (maxM >= 60) subParts.push(`~${minM}–${maxM} мин`);
    if (noteText) subParts.push(noteText);
    const subHtml = subParts.length
      ? `<div class="guide-dur-source">${esc(subParts.join(' · '))}</div>`
      : '';
    durHtml = `<div class="guide-dur-wrap"><span class="guide-dur-badge guide-duration-badge approx">${badgeLabel}</span>${subHtml}</div>`;
  } else if (!hasVariants) {
    durHtml = `<div class="guide-dur-wrap"><span class="guide-dur-badge muted">В инструкции время не указано</span></div>`;
  }

  let variantsHtml = '';
  if (prog.durationMin == null && !hasRange && hasVariants) {
    variantsHtml = `<div class="guide-variants">${prog.durationVariants.map(v => {
      const mins = Number(v.minutes);
      const timeStr = mins >= 60 ? `${formatMinutesRu(mins)} (${mins} мин)` : `${mins} мин`;
      return `<span class="guide-variant-pill">${esc(v.label)} — ${timeStr}</span>`;
    }).join('')}</div>${noteText ? `<div class="guide-dur-source" style="text-align:left;">${esc(noteText)}</div>` : ''}`;
  }

  const metaPills = [];
  if (prog.temp) metaPills.push(`<span class="guide-meta-pill">🌡 ${esc(prog.temp)}</span>`);
  if (prog.maxLoadKg) {
    const loadStr = String(prog.maxLoadKg).trim();
    const loadText = /^до\s/i.test(loadStr) ? loadStr : `до ${loadStr}`;
    metaPills.push(`<span class="guide-meta-pill">⚖️ ${esc(loadText)}</span>`);
  }
  if (prog.maxSpinRpm != null) {
    const rpm = Number(prog.maxSpinRpm);
    const spinText = rpm > 0 ? `${rpm} об/мин` : 'без отжима';
    metaPills.push(`<span class="guide-meta-pill">🔄 ${esc(spinText)}</span>`);
  }
  if (prog.waterL != null) {
    metaPills.push(`<span class="guide-meta-pill subtle">💧 ${esc(String(prog.waterL))} л</span>`);
  }
  if (prog.energyKwh != null) {
    metaPills.push(`<span class="guide-meta-pill subtle">⚡ ${esc(String(prog.energyKwh))} кВт·ч</span>`);
  }

  const tagsHtml = Array.isArray(prog.tags) && prog.tags.length
    ? `<div class="guide-tags-row">${prog.tags.map(t => `<span class="guide-tag">${esc(t)}</span>`).join('')}</div>`
    : '';

  const descHtml = prog.description
    ? `<div class="guide-program-desc">${esc(prog.description)}</div>`
    : '';

  return `<div class="guide-program-card">
    <div class="guide-program-top">
      <div class="guide-program-name">${esc(prog.name)}</div>
      ${durHtml}
      <button type="button" class="guide-favorite-btn" data-guide-favorite="${escAttribute(prog.id || prog.name)}"
        aria-label="Избранное · ${escAttribute(prog.name)}" aria-pressed="${isFavorite}"
        title="${isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}">
        <span aria-hidden="true">${isFavorite ? '★' : '☆'}</span>
      </button>
    </div>
    ${variantsHtml}
    ${metaPills.length ? `<div class="guide-meta-row">${metaPills.join('')}</div>` : ''}
    ${tagsHtml}
    ${descHtml}
  </div>`;
}

function renderGuideBody() {
  const titleEl = document.getElementById('guide-modal-title');
  const subtitleEl = document.getElementById('guide-modal-subtitle');
  const bodyEl = document.getElementById('guide-body');
  if (!bodyEl) return;

  const machine = getActiveGuideMachine();
  const guide = machine?.guide || null;
  const isCalc = guide?.mode === 'calculator' && guide?.calculator;

  if (titleEl) {
    const floorTitle = guide?.floorLabel || machine?.name || '';
    const prefix = isCalc ? 'Калькулятор стирки' : 'Режимы стирки';
    titleEl.textContent = floorTitle ? `${prefix} · ${floorTitle}` : prefix;
  }
  if (subtitleEl) {
    subtitleEl.textContent = guide?.subtitle || '';
  }

  if (isCalc) {
    renderCalculatorGuide(bodyEl, guide);
    return;
  }

  if (!guide || !Array.isArray(guide.programs) || !guide.programs.length) {
    bodyEl.innerHTML = '<div class="guide-empty">Справочник режимов для этой машины недоступен.</div>';
    return;
  }

  let html = '';
  if (guide.spinRecommendation) {
    html += `<div class="guide-spin-note danger"><span class="guide-spin-note-icon" aria-hidden="true">⚠️</span><span>${esc(guide.spinRecommendation)}</span></div>`;
  }
  html += renderAiCopySection(guide);

  const favorites = new Set(readGuideFavorites());
  const programs = guide.programs
    .map(program => ({ program, favorite: favorites.has(program.id) || favorites.has(program.name) }))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite));
  html += `<div class="guide-programs-list">${programs.map(({ program, favorite }) => renderGuideProgramCard(program, favorite)).join('')}</div>`;

  if (Array.isArray(guide.footnotes) && guide.footnotes.length) {
    html += `<div class="guide-footnotes">${guide.footnotes.map(note => `<div class="guide-footnote-item">${esc(note)}</div>`).join('')}</div>`;
  }

  bodyEl.innerHTML = html;
}

function renderGuideModal() {
  const modal = document.getElementById('guide-modal');
  if (modal && guideMachineId != null) {
    modal.dataset.machine = String(guideMachineId);
  }
  renderGuideFloorTabs();
  renderGuideBody();
}

document.getElementById('open-guide-btn')?.addEventListener('click', () => {
  haptic.light();
  openGuideModal();
});
document.getElementById('guide-close-btn')?.addEventListener('click', closeGuideModal);
document.getElementById('guide-modal')?.addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeGuideModal();
});
document.getElementById('guide-floor-tabs')?.addEventListener('click', (event) => {
  const tab = event.target.closest?.('.guide-floor-tab');
  if (!tab || !event.currentTarget.contains(tab)) return;
  const nextId = Number(tab.dataset.id);
  if (!Number.isFinite(nextId) || nextId === guideMachineId) return;
  haptic.selection();
  clearCalcCopyFeedback();
  guideMachineId = nextId;
  renderGuideModal();
});
document.getElementById('guide-body')?.addEventListener('change', (event) => {
  if (event.target?.id !== 'calc-program-select') return;
  const guide = getActiveGuideMachine()?.guide;
  const programs = guide?.calculator?.programs;
  if (!Array.isArray(programs)) return;
  const nextProg = programs.find(p => p.id === event.target.value);
  if (!nextProg) return;
  haptic.selection();
  resetCalcProgram(nextProg);
  renderGuideBody();
});
document.getElementById('guide-body')?.addEventListener('click', (event) => {
  const guide = getActiveGuideMachine()?.guide;
  if (!guide) return;
  const target = event.target;
  if (!target?.closest) return;

  const favoriteBtn = target.closest('[data-guide-favorite]');
  if (favoriteBtn) {
    const key = favoriteBtn.dataset.guideFavorite;
    const program = guide.programs?.find(p => (p.id || p.name) === key);
    if (!program) return;
    const favorites = readGuideFavorites();
    const remaining = favorites.filter(value => typeof value === 'string' && value !== key && value !== program.name);
    const wasFavorite = favorites.includes(key) || favorites.includes(program.name);
    if (!wasFavorite) remaining.push(key);
    if (!saveGuideFavorites(remaining)) return;
    haptic.selection();
    renderGuideBody();
    if (!wasFavorite) event.currentTarget.scrollTop = 0;
    if (event.detail === 0) {
      [...event.currentTarget.querySelectorAll('[data-guide-favorite]')]
        .find(button => button.dataset.guideFavorite === key)?.focus();
    }
    return;
  }

  const actionBtn = target.closest('[data-calc-action]');
  if (actionBtn) {
    const action = actionBtn.dataset.calcAction;
    if (action === 'toggle-ai-help') {
      calcState.showAiHelp = !calcState.showAiHelp;
      haptic.selection();
      renderGuideBody();
      return;
    }
    if (action === 'close-copy-fallback') {
      calcState.showCopyFallback = false;
      haptic.selection();
      renderGuideBody();
      return;
    }
    if (action === 'copy-ai') {
      const promptText = buildMachineAiConfig(guide);
      const startMachineId = guideMachineId;
      const seq = ++calcCopySeq;
      copyTextToClipboard(promptText).then((ok) => {
        if (
          seq !== calcCopySeq ||
          guideMachineId !== startMachineId ||
          !document.getElementById('guide-modal')?.classList.contains('open')
        ) {
          return;
        }
        if (ok) {
          if (calcCopyResetTimer !== null && typeof clearTimeout === 'function') {
            clearTimeout(calcCopyResetTimer);
            calcCopyResetTimer = null;
          }
          calcState.copiedAi = true;
          calcState.showCopyFallback = false;
          haptic.success();
          toast('Конфиг скопирован — можно вставлять в нейросеть');
          renderGuideBody();
          calcCopyResetTimer = setTimeout(() => {
            calcCopyResetTimer = null;
            if (seq !== calcCopySeq) return;
            if (calcState.copiedAi) {
              calcState.copiedAi = false;
              if (
                guideMachineId === startMachineId &&
                document.getElementById('guide-modal')?.classList.contains('open')
              ) {
                renderGuideBody();
              }
            }
          }, 2200);
        } else {
          calcState.copiedAi = false;
          calcState.showCopyFallback = true;
          haptic.error();
          toast('Не удалось скопировать автоматически — скопируйте текст ниже');
          renderGuideBody();
        }
      });
      return;
    }
  }

  if (guide.mode !== 'calculator' || !guide.calculator) return;

  const subTabBtn = target.closest('[data-calc-subtab]');
  if (subTabBtn) {
    const nextTab = subTabBtn.dataset.calcSubtab;
    if (nextTab && nextTab !== calcState.subTab) {
      calcState.subTab = nextTab;
      haptic.selection();
      renderGuideBody();
    }
    return;
  }

  if (actionBtn) {
    const action = actionBtn.dataset.calcAction;
    if (action === 'toggle-preset' || action === 'apply-preset' || action === 'remove-preset') {
      handleCalcPresetAction(guide, action, actionBtn.dataset.presetKey);
    } else if (action === 'reset') {
      const prog = ensureCalcStateForGuide(guide.calculator, guide);
      resetCalcProgram(prog);
      haptic.selection();
      renderGuideBody();
    } else if (action === 'toggle-approx-hint') {
      calcState.showApproxHint = !calcState.showApproxHint;
      haptic.selection();
      renderGuideBody();
    } else if (action === 'toggle-temp-tip') {
      calcState.showTempTip = !calcState.showTempTip;
      haptic.selection();
      renderGuideBody();
    } else if (action === 'report-time') {
      const prog = ensureCalcStateForGuide(guide.calculator, guide);
      if (!prog) return;
      const res = calculateWashDuration(prog, calcState, guide.calculator.durationDeltasMinutes);
      const snapshot = {
        program: prog,
        config: getCalcConfigPayload(prog, calcState),
        configKey: getCalcConfigKey(prog, calcState),
        summaryRu: getCalcConfigSummaryRu(prog, calcState),
        res,
      };
      haptic.light();
      openCalcReportModal(snapshot);
    } else if (action === 'confirm-time') {
      const prog = ensureCalcStateForGuide(guide.calculator, guide);
      if (!prog) return;
      const res = calculateWashDuration(prog, calcState, guide.calculator.durationDeltasMinutes);
      if (res.isExact) return;
      const config = getCalcConfigPayload(prog, calcState);
      const configKey = getCalcConfigKey(prog, calcState);
      const summaryRu = getCalcConfigSummaryRu(prog, calcState);
      const timeLabel = formatMinutesRu(res.minutes);
      const html = `
        <div style="text-align:left; font-size:13.5px; line-height:1.45;">
          <div style="margin-bottom:8px; padding:8px 10px; border-radius:9px; background:var(--secondary-bg);"><b>${esc(summaryRu)}</b></div>
          <div>Подтверждайте, <b>только если прямо сейчас видите ровно ${esc(timeLabel)} на дисплее стиральной машины</b> до запуска стирки при этих же настройках. По подтверждениям мы переводим режимы в «Точно» для всех.</div>
        </div>`;
      showConfirmModal('Подтвердить время?', html, {
        okText: 'Да, на экране точно так',
        cancelText: 'Отмена',
      }).then(async (confirmed) => {
        if (!confirmed) return;
        try {
          await api('/api/calculator-report', {
            method: 'POST',
            body: { kind: 'confirm', config, shownMinutes: res.minutes, isExactShown: res.isExact },
          });
          markCalcKeyConfirmed(configKey);
          haptic.success();
          toast('Спасибо! Подтверждение сохранено ✓');
          if (getActiveGuideMachine()?.guide?.mode === 'calculator') {
            renderGuideBody();
          }
        } catch (e) {
          haptic.error();
          toast(e.message || 'Не удалось сохранить подтверждение.');
        }
      });
    }
    return;
  }

  const tempBtn = target.closest('[data-calc-temp]');
  if (tempBtn) {
    const nextTemp = Number(tempBtn.dataset.calcTemp);
    if (Number.isFinite(nextTemp) && nextTemp !== calcState.temp) {
      calcState.temp = nextTemp;
      haptic.selection();
      renderGuideBody();
    }
    return;
  }

  const spinBtn = target.closest('[data-calc-spin]');
  if (spinBtn) {
    const raw = spinBtn.dataset.calcSpin;
    const nextSpin = raw === 'default' ? null : Number(raw);
    if (nextSpin !== calcState.spin) {
      calcState.spin = nextSpin;
      haptic.selection();
      renderGuideBody();
    }
    return;
  }

  const toggleBtn = target.closest('[data-calc-toggle]');
  if (toggleBtn) {
    const prog = ensureCalcStateForGuide(guide.calculator, guide);
    const kind = toggleBtn.dataset.calcToggle;
    if (kind === 'timeSave' && prog?.timeSave) {
      calcState.timeSave = !calcState.timeSave;
      haptic.selection();
      renderGuideBody();
    } else if (kind === 'steam' && prog?.steamMode === 'optional') {
      calcState.steam = !calcState.steam;
      haptic.selection();
      renderGuideBody();
    }
    return;
  }

  const optBtn = target.closest('[data-calc-option]');
  if (optBtn) {
    const prog = ensureCalcStateForGuide(guide.calculator, guide);
    const optId = optBtn.dataset.calcOption;
    if (optId && prog?.options?.[optId]) {
      calcState.selectedOption = calcState.selectedOption === optId ? null : optId;
      haptic.selection();
      renderGuideBody();
    }
  }
});

document.getElementById('calc-report-close')?.addEventListener('click', closeCalcReportModal);
document.getElementById('calc-report-modal')?.addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeCalcReportModal();
});
document.getElementById('calc-report-submit')?.addEventListener('click', async () => {
  const snapshot = calcReportSnapshot;
  if (!snapshot) return;
  const hRaw = (document.getElementById('calc-report-hours')?.value || '').trim();
  const mRaw = (document.getElementById('calc-report-mins')?.value || '').trim();
  const comment = (document.getElementById('calc-report-comment')?.value || '').trim();
  if (hRaw === '' && mRaw === '') {
    haptic.error();
    setCalcReportMsg('Укажите часы и/или минуты с дисплея машинки.', true);
    return;
  }
  const h = hRaw === '' ? 0 : Number(hRaw);
  const m = mRaw === '' ? 0 : Number(mRaw);
  if (!Number.isInteger(h) || h < 0 || h > 9 || !Number.isInteger(m) || m < 0 || m > 59) {
    haptic.error();
    setCalcReportMsg('Введите корректное время (часы 0–9, минуты 0–59).', true);
    return;
  }
  const reportedMinutes = h * 60 + m;
  if (reportedMinutes < 2 || reportedMinutes > 600) {
    haptic.error();
    setCalcReportMsg('Время должно быть от 2 минут до 10 часов.', true);
    return;
  }
  if (reportedMinutes === snapshot.res.minutes) {
    haptic.error();
    setCalcReportMsg('Это время совпадает с тем, что уже показывает калькулятор.', true);
    return;
  }
  const submitBtn = document.getElementById('calc-report-submit');
  if (submitBtn) submitBtn.disabled = true;
  setCalcReportMsg('Отправляем…');
  try {
    await api('/api/calculator-report', {
      method: 'POST',
      body: {
        kind: 'mismatch',
        config: snapshot.config,
        shownMinutes: snapshot.res.minutes,
        isExactShown: snapshot.res.isExact,
        reportedMinutes,
        comment,
      },
    });
    closeCalcReportModal();
    haptic.success();
    toast('Спасибо! Замер отправлен ✓');
  } catch (e) {
    haptic.error();
    setCalcReportMsg(e.message || 'Не удалось отправить замер.', true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

// ── Date Navigation & Carousel ──
function getMinDaysOffset() { return -appConfig.daysBehind; }
function getMaxDaysOffset() { return appConfig.daysAhead; }

function getMinDate() { return addDays(todayStr(), getMinDaysOffset()); }
function getMaxDate() { return addDays(todayStr(), getMaxDaysOffset()); }

function selectDate(newDate) {
  const minDate = getMinDate();
  const maxDate = getMaxDate();
  if (newDate < minDate) newDate = minDate;
  if (newDate > maxDate) newDate = maxDate;
  if (selectedDate !== newDate && !editingBooking) {
    // Keep a selection only while moving across the boundary of a real
    // cross-midnight range. A normal selection must not survive navigation to
    // an unrelated date.
    if (selectedSlots.length > 0) {
      const slotDates = new Set(selectedSlots.map(s => localDateMoscow(s)));
      const movingToNextDate = newDate === addDays(selectedDate, 1);
      const movingToPreviousDate = newDate === addDays(selectedDate, -1);
      const maxSlots = Number(appConfig.maxMergedSlots) || 16;
      const selectedStartMs = Math.min(...selectedSlots.map(startUtc => Date.parse(startUtc)));
      const selectedLastMs = Math.max(...selectedSlots.map(startUtc => Date.parse(startUtc)));
      const selectedStartMinutes = Number(localTimeMoscow(new Date(selectedStartMs).toISOString()).slice(0, 2)) * 60
        + Number(localTimeMoscow(new Date(selectedStartMs).toISOString()).slice(3, 5));
      const selectedLastMinutes = Number(localTimeMoscow(new Date(selectedLastMs).toISOString()).slice(0, 2)) * 60
        + Number(localTimeMoscow(new Date(selectedLastMs).toISOString()).slice(3, 5));
      const crossMidnightPossible = movingToNextDate
        && selectedLastMinutes >= 24 * 60 - (maxSlots - 1) * 30;
      const crossMidnightFromPreviousPossible = movingToPreviousDate
        && selectedStartMinutes <= (maxSlots - 1) * 30;
      const selectedEndDate = localDateMoscow(new Date(selectedLastMs + 30 * 60 * 1000).toISOString());
      const keepSelection = slotDates.has(newDate)
        || (crossMidnightPossible && selectedEndDate === newDate)
        || crossMidnightFromPreviousPossible;
      if (!keepSelection) {
        selectedSlots = [];
        updateFloatPanel();
      }
    }
  }
  selectedDate = newDate;
  updateDateLabel();
  renderDateStrip();
  loadSchedule();
}

function changeDateBy(delta) {
  const nextDate = addDays(selectedDate, delta);
  if (nextDate < getMinDate() || nextDate > getMaxDate()) return false;
  haptic.light();
  selectDate(nextDate);
  return true;
}

function updateDateLabel() {
  document.getElementById('date-label').textContent = formatDateRu(selectedDate);
  document.getElementById('date-sublabel').textContent = formatDateSubRu(selectedDate);
  const todayBtn = document.getElementById('date-today');
  todayBtn.classList.toggle('hidden', selectedDate === todayStr());

  const minDate = getMinDate();
  const maxDate = getMaxDate();
  const prevBtn = document.getElementById('date-prev');
  const nextBtn = document.getElementById('date-next');
  if (prevBtn) {
    prevBtn.disabled = (selectedDate <= minDate);
  }
  if (nextBtn) {
    nextBtn.disabled = (selectedDate >= maxDate);
  }
}

function renderDateStrip() {
  const strip = document.getElementById('date-strip');
  if (!strip) return;
  const today = todayStr();
  const daysRu = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const monthsRu = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

  let html = '';
  for (let offset = getMinDaysOffset(); offset <= getMaxDaysOffset(); offset++) {
    const dStr = addDays(today, offset);
    const [y, m, d] = dStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dayOfWeek = daysRu[dt.getUTCDay()];
    const monthShort = monthsRu[m - 1];
    const isToday = dStr === today;
    const isSelected = dStr === selectedDate;

    let cls = 'date-chip';
    if (isSelected) cls += ' active';
    if (isToday) cls += ' today';
    if (isServiceDate(dStr)) cls += ' service';

    html += `<div class="${cls}" data-date="${dStr}">
      <span class="date-chip-weekday">${isToday ? 'Сегодня' : dayOfWeek}</span>
      <span class="date-chip-day">${d}</span>
      <span class="date-chip-month">${monthShort}</span>
    </div>`;
  }
  strip.innerHTML = html;

  const activeChip = strip.querySelector('.date-chip.active');
  if (activeChip) {
    const wrap = strip.parentElement;
    const chip = activeChip.getBoundingClientRect();
    wrap.scrollLeft += chip.left - wrap.getBoundingClientRect().left + (chip.width - wrap.clientWidth) / 2;
  }
}

document.getElementById('date-strip').addEventListener('click', (event) => {
  const chip = event.target.closest('.date-chip');
  if (!chip || !event.currentTarget.contains(chip)) return;
  haptic.light();
  selectDate(chip.dataset.date);
});

document.getElementById('date-prev').addEventListener('click', () => {
  changeDateBy(-1);
});

document.getElementById('date-next').addEventListener('click', () => {
  changeDateBy(1);
});

document.getElementById('date-today').addEventListener('click', () => {
  haptic.light();
  selectDate(todayStr());
});

// ── Swipe date navigation ──
const scheduleScreen = document.getElementById('screen-schedule');
const SWIPE_DISTANCE = 52;
const SWIPE_AXIS_RATIO = 1.2;
let scheduleSwipe = null;
let suppressScheduleClickUntil = 0;

function isSwipeExcludedTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return Boolean(target.closest(
    '.schedule-topbar, .machine-bar, .machine-tabs, .float-panel, .modal-overlay, .nav, button, input, select, textarea, a'
  ));
}

function resetScheduleSwipe() {
  scheduleSwipe = null;
}

scheduleScreen?.addEventListener('pointerdown', event => {
  if (currentScreen !== 'schedule' || editingBooking || modalStack.length > 0) return;
  if (event.pointerType && event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
  if (event.isPrimary === false || isSwipeExcludedTarget(event.target)) return;
  scheduleSwipe = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY };
});

scheduleScreen?.addEventListener('pointerup', event => {
  const swipe = scheduleSwipe;
  resetScheduleSwipe();
  if (!swipe || (event.pointerId !== undefined && event.pointerId !== swipe.pointerId)) return;

  const dx = event.clientX - swipe.startX;
  const dy = event.clientY - swipe.startY;
  if (Math.abs(dx) < SWIPE_DISTANCE || Math.abs(dx) <= Math.abs(dy) * SWIPE_AXIS_RATIO) return;

  // A horizontal swipe that started on a slot must not also trigger its click.
  suppressScheduleClickUntil = Date.now() + 500;
  changeDateBy(dx < 0 ? 1 : -1);
});

scheduleScreen?.addEventListener('pointercancel', resetScheduleSwipe);
scheduleScreen?.addEventListener('lostpointercapture', resetScheduleSwipe);
scheduleScreen?.addEventListener('click', event => {
  if (Date.now() >= suppressScheduleClickUntil) return;
  suppressScheduleClickUntil = 0;
  event.preventDefault?.();
  event.stopPropagation?.();
}, true);

document.getElementById('date-center-btn').addEventListener('click', () => {
  haptic.light();
  openCalendarModal();
});

// ── Calendar Modal ──
let calCurrentYear = null;
let calCurrentMonth = null; // 0-indexed

function openCalendarModal() {
  const [y, m] = selectedDate.split('-').map(Number);
  calCurrentYear = y;
  calCurrentMonth = m - 1;
  renderCalendarModal();
  document.getElementById('calendar-modal').classList.add('open');
  pushModal(closeCalendarModal);
}

function closeCalendarModal() {
  document.getElementById('calendar-modal').classList.remove('open');
  popModal(closeCalendarModal);
}

function renderCalendarModal() {
  const monthNames = [
    'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
    'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'
  ];
  document.getElementById('cal-month-title').textContent = `${monthNames[calCurrentMonth]} ${calCurrentYear}`;

  const grid = document.getElementById('cal-grid');
  grid.innerHTML = '';

  const firstDay = new Date(Date.UTC(calCurrentYear, calCurrentMonth, 1));
  const daysInMonth = new Date(Date.UTC(calCurrentYear, calCurrentMonth + 1, 0)).getUTCDate();

  let startDayOfWeek = firstDay.getUTCDay() - 1;
  if (startDayOfWeek === -1) startDayOfWeek = 6;

  for (let i = 0; i < startDayOfWeek; i++) {
    const emptyCell = document.createElement('div');
    emptyCell.className = 'cal-cell empty';
    grid.appendChild(emptyCell);
  }

  const today = todayStr();
  const minDate = getMinDate();
  const maxDate = getMaxDate();

  for (let day = 1; day <= daysInMonth; day++) {
    const mStr = String(calCurrentMonth + 1).padStart(2, '0');
    const dStr = String(day).padStart(2, '0');
    const isoDate = `${calCurrentYear}-${mStr}-${dStr}`;

    const cell = document.createElement('div');
    cell.className = 'cal-cell';
    cell.textContent = String(day);

    const isInRange = isoDate >= minDate && isoDate <= maxDate;
    if (!isInRange) {
      cell.classList.add('disabled');
    } else {
      if (isoDate === selectedDate) cell.classList.add('selected');
      if (isoDate === today) cell.classList.add('today');
      if (isServiceDate(isoDate)) cell.classList.add('service');

      cell.addEventListener('click', () => {
        haptic.light();
        closeCalendarModal();
        selectDate(isoDate);
      });
    }

    grid.appendChild(cell);
  }
}

document.getElementById('cal-prev-month').addEventListener('click', () => {
  calCurrentMonth--;
  if (calCurrentMonth < 0) { calCurrentMonth = 11; calCurrentYear--; }
  renderCalendarModal();
});
document.getElementById('cal-next-month').addEventListener('click', () => {
  calCurrentMonth++;
  if (calCurrentMonth > 11) { calCurrentMonth = 0; calCurrentYear++; }
  renderCalendarModal();
});
document.getElementById('cal-btn-today').addEventListener('click', () => {
  haptic.light();
  closeCalendarModal();
  selectDate(todayStr());
});
document.getElementById('cal-btn-close').addEventListener('click', () => {
  closeCalendarModal();
});
document.getElementById('calendar-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'calendar-modal') closeCalendarModal();
});

document.getElementById('float-clear')?.addEventListener('click', () => {
  haptic.light();
  selectedSlots = [];
  renderSlots();
  updateFloatPanel();
});

// ── Edit mode banner ──
function updateEditBanner() {
  const banner = document.getElementById('edit-banner');
  if (!banner) return;
  banner.classList.toggle('visible', !!editingBooking);
  const textEl = document.getElementById('edit-banner-text');
  if (textEl) {
    const machineName = machines.length > 1
      ? getMachineName(selectedMachine ?? editingBooking?.machine_id)
      : '';
    textEl.textContent = machineName
      ? `✏️ Выберите новое время (${machineName})`
      : '✏️ Выберите новое время';
  }
}

document.getElementById('edit-cancel').addEventListener('click', () => {
  editingBooking = null;
  selectedSlots = [];
  updateEditBanner();
  renderSlots();
});

// ── Live Machine Status ("Прямо сейчас") ──
let liveMachineStatusCache = new Map(); // machineId -> { isBooked, endClock }

function updateNowIndicator() {
  const ind = document.getElementById('now-indicator');
  if (!ind) return;

  const nowMs = Date.now();
  const today = todayStr();

  // If viewing today, determine real-time status from scheduleData
  if (selectedDate === today && scheduleData.length) {
    if (scheduleNowStatus?.isBooked && scheduleNowStatus.endUtc) {
      const endClock = localTimeMoscow(scheduleNowStatus.endUtc);
      liveMachineStatusCache.set(selectedMachine, { isBooked: true, endClock });
      ind.className = 'now-indicator busy';
      ind.innerHTML = `<span class="now-indicator-dot"></span><span>Сейчас: до <b>${endClock}</b></span>`;
      ind.style.display = 'inline-flex';
      return;
    }
    const currentSlot = scheduleData.find(s => {
      const sMs = new Date(s.startUtc).getTime();
      const eMs = new Date(s.endUtc).getTime();
      return nowMs >= sMs && nowMs < eMs;
    });

    if (currentSlot && currentSlot.status === 'booked') {
      const endIso = currentSlot.fullEndUtc || currentSlot.endUtc;
      const endClock = localTimeMoscow(endIso);
      liveMachineStatusCache.set(selectedMachine, { isBooked: true, endClock });
      ind.className = 'now-indicator busy';
      ind.innerHTML = `<span class="now-indicator-dot"></span><span>Сейчас: до <b>${endClock}</b></span>`;
      ind.style.display = 'inline-flex';
      return;
    } else if (currentSlot) {
      liveMachineStatusCache.set(selectedMachine, { isBooked: false });
      ind.className = 'now-indicator free';
      ind.innerHTML = `<span class="now-indicator-dot"></span><span><b>Сейчас свободна</b></span>`;
      ind.style.display = 'inline-flex';
      return;
    }
  }

  // If viewing another date, check cache for current machine
  const cached = liveMachineStatusCache.get(selectedMachine);
  if (cached) {
    if (cached.isBooked) {
      ind.className = 'now-indicator busy';
      ind.innerHTML = `<span class="now-indicator-dot"></span><span>Сейчас: до <b>${cached.endClock}</b></span>`;
      ind.style.display = 'inline-flex';
    } else {
      ind.className = 'now-indicator free';
      ind.innerHTML = `<span class="now-indicator-dot"></span><span><b>Сейчас свободна</b></span>`;
      ind.style.display = 'inline-flex';
    }
  } else {
    ind.style.display = 'none';
  }
}

// ── Schedule ──
let scheduleRequestId = 0; // monotonic counter to discard stale responses
let shouldAutoScroll = false; // only scroll to current time on explicit navigation
let renderedScheduleItems = [];
async function loadSchedule(autoScroll = true) {
  if (!selectedMachine) return;
  shouldAutoScroll = autoScroll;
  const container = document.getElementById('slots-container');

  // Show/hide edit banner
  updateEditBanner();

  // Capture request params; ignore response if user switched machine/date before it arrived
  const reqId = ++scheduleRequestId;
  const reqDate = selectedDate;
  const reqMachine = selectedMachine;
  const cacheKey = `${reqDate}:${reqMachine}`;
  const requestEpoch = scheduleCacheEpoch;
  const cached = scheduleCache.get(cacheKey);
  const cacheAge = cached ? Date.now() - cached.fetchedAt : Infinity;

  // Paint cached data immediately. A stale entry is still useful while the
  // network request is in flight, so navigation never flashes a loading state.
  if (cached) {
    scheduleData = cached.slots;
    scheduleNowStatus = cached.nowStatus;
    renderSlots();
    updateNowIndicator();
    if (cacheAge <= SCHEDULE_CACHE_TTL_MS) return;
  } else {
    container.innerHTML = '<div class="loading"><div class="spinner"></div><br>Загрузка…</div>';
  }

  try {
    let request = scheduleInFlight.get(cacheKey);
    if (!request) {
      request = api(`/api/schedule?date=${reqDate}&machine_id=${reqMachine}`)
        .finally(() => {
          if (scheduleInFlight.get(cacheKey) === request) scheduleInFlight.delete(cacheKey);
        });
      scheduleInFlight.set(cacheKey, request);
    }
    const data = await request;
    if (requestEpoch === scheduleCacheEpoch) {
      scheduleCache.set(cacheKey, {
        slots: data.slots || [],
        nowStatus: data.nowStatus || null,
        fetchedAt: Date.now(),
      });
    }
    // Discard stale response: user already navigated away
    if (reqId !== scheduleRequestId || requestEpoch !== scheduleCacheEpoch) return;
    scheduleData = data.slots || [];
    scheduleNowStatus = data.nowStatus || null;
    renderSlots();
    updateNowIndicator();
  } catch (e) {
    if (reqId !== scheduleRequestId || requestEpoch !== scheduleCacheEpoch) return;
    // Keep a stale schedule visible if refresh failed. It is preferable to a
    // blank screen and the next auto-refresh will retry automatically.
    if (cached) return;
    container.innerHTML = `<div class="empty-state">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
      <div style="margin-top:8px">Ошибка: ${esc(e.message)}</div>
      <button class="btn-outline" onclick="loadSchedule()" style="margin-top:12px">Повторить</button>
    </div>`;
  }
}

function renderSlots() {
  const container = document.getElementById('slots-container');
  const now = new Date().toISOString();
  const userId = currentUser?.telegram_id;
  renderedScheduleItems = [];

  if (isServiceDate(selectedDate)) {
    container.innerHTML = `<div class="empty-state service-day">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
      </svg>
      <div class="service-day-title">Служебный день</div>
      <div style="margin-top:4px">Запись недоступна. 1-го числа каждого месяца проводится обслуживание.</div>
    </div>`;
    return;
  }

  if (!scheduleData.length) {
    container.innerHTML = '<div class="empty-state">Нет данных для этой даты</div>';
    return;
  }

  // Group consecutive occupied slots strictly by bookingId so the schedule,
  // detail modal, and "My Bookings" always agree on booking boundaries.
  const items = [];
  let i = 0;
  while (i < scheduleData.length) {
    const slot = scheduleData[i];
    const isSelected = selectedSlots.includes(slot.startUtc);
    const isBooked = slot.status === 'booked' && !isSelected && (!editingBooking || slot.bookingId !== editingBooking.id);

    if (isBooked) {
      const groupBookingId = slot.bookingId;
      const groupOwnerId = slot.userId;
      const groupOwnerName = slot.userName;
      const groupOwnerRoom = slot.userRoom;
      const groupIsMine = (slot.isMine !== undefined) ? slot.isMine : (Boolean(userId) && slot.userId === userId);
      const groupSlots = [slot];
      let j = i + 1;
      while (j < scheduleData.length) {
        const nextSlot = scheduleData[j];
        const nextIsSelected = selectedSlots.includes(nextSlot.startUtc);
        if (nextSlot.status === 'booked' && !nextIsSelected
          && nextSlot.bookingId && nextSlot.bookingId === groupBookingId
          && nextSlot.startUtc === groupSlots[groupSlots.length - 1].endUtc) {
          groupSlots.push(nextSlot);
          j++;
        } else {
          break;
        }
      }

      const fullStartUtc = groupSlots[0].fullStartUtc || groupSlots[0].startUtc;
      const fullEndUtc = groupSlots[groupSlots.length - 1].fullEndUtc || groupSlots[groupSlots.length - 1].endUtc;
      const fullSlotsCount = groupSlots[0].fullSlotsCount || groupSlots.length;

      items.push({
        type: 'booked-block',
        slots: groupSlots,
        userId: groupOwnerId,
        userName: groupOwnerName,
        userRoom: groupOwnerRoom,
        userUsername: groupSlots[0].userUsername || null,
        bookingId: groupBookingId,
        revision: groupSlots[0].revision ?? null,
        isMine: groupIsMine,
        startUtc: groupSlots[0].startUtc,
        endUtc: groupSlots[groupSlots.length - 1].endUtc,
        fullStartUtc,
        fullEndUtc,
        fullSlotsCount,
        startIndex: i,
        endIndex: j - 1,
      });
      i = j;
    } else {
      items.push({
        type: 'single-slot',
        slot: slot,
        index: i,
      });
      i++;
    }
  }

  if (!items.length) {
    container.innerHTML = `<div class="empty-state">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
      </svg>
      <div style="margin-top:8px">На этот день нет свободных слотов или записей</div>
    </div>`;
    return;
  }

  let html = '<div class="slots-list" id="slots-list">';

  items.forEach((item, itemIdx) => {
    if (item.type === 'booked-block') {
      const k = item.slots.length; // visible slots on current day

      // Overall generalized range across midnight
      const overallStartUtc = item.fullStartUtc || item.startUtc;
      const overallEndUtc = item.fullEndUtc || item.endUtc;
      const totalSlots = item.fullSlotsCount || k;
      const isPast = overallEndUtc <= now;

      const fullStartTime = localTimeMoscow(overallStartUtc);
      const fullEndTime = localTimeMoscow(overallEndUtc);
      const timeRange = `${fullStartTime} — ${fullEndTime}`;
      const durStr = formatDuration(totalSlots);

      const startDate = localDateMoscow(overallStartUtc);
      const endDate = localDateMoscow(new Date(new Date(overallEndUtc).getTime() - 1).toISOString());
      const isCrossMidnight = startDate !== endDate;
      // Keep ordinary occupied rows compact. A cross-midnight badge may wrap
      // on narrow screens, so give only those blocks the extra two-line room.
      const baseHeight = isCrossMidnight ? 76 : 58;
      const height = Math.max(baseHeight, Math.round(baseHeight + (k - 1) * 9));

      let crossBadge = '';
      if (isCrossMidnight) {
        if (selectedDate === startDate) {
          crossBadge = '<span class="cross-badge">🌙 +1 день</span>';
        } else if (selectedDate === endDate && startDate === addDays(todayStr(), -1)) {
          crossBadge = '<span class="cross-badge">🌙 с вчера</span>';
        } else if (selectedDate === endDate) {
          crossBadge = `<span class="cross-badge">🌙 с ${formatDateShortRu(startDate)}</span>`;
        } else {
          crossBadge = '<span class="cross-badge">🌙 переход суток</span>';
        }
      }

      let cls = 'slot-booked-block';
      if (item.isMine) cls += ' mine';
      if (isPast) cls += ' past';
      if (isCrossMidnight) cls += ' cross-midnight';

      const badgeText = item.isMine ? '🔵 Ваша запись' : '🔴 Занято';
      const userText = esc(item.userName || 'Жилец');
      const roomText = item.userRoom ? `к. ${esc(item.userRoom)}` : '';

      const startMs = new Date(item.startUtc).getTime();
      const endMs = new Date(item.endUtc).getTime();

      html += `<div class="${cls}" style="height:${height}px" data-slot-count="${k}" data-start-ms="${startMs}" data-end-ms="${endMs}" data-item-idx="${itemIdx}">
        <div class="block-inner">
          <div class="block-top">
            <div class="block-time-group">
              <span class="block-time">${timeRange}</span>
              <span class="block-dur">· ${durStr}</span>
              ${crossBadge}
            </div>
            <span class="block-badge">${badgeText}</span>
          </div>
          <div class="block-bottom">
            <span class="block-user">👤 ${userText}</span>
            ${roomText ? `<span class="block-room">· ${roomText}</span>` : ''}
            ${item.isMine ? '<span class="slot-you">вы</span>' : ''}
            ${!item.isMine ? `<span style="font-size:11px; color:var(--link); margin-left:auto; display:flex; align-items:center; gap:2px;">💬 Написать</span>` : ''}
          </div>
        </div>
      </div>`;
    } else {
      const slot = item.slot;
      const i = item.index;
      const isPast = slot.endUtc <= now;
      const isSelected = selectedSlots.includes(slot.startUtc);

      let cls = 'slot-row';
      if (isPast) cls += ' past';
      if (isSelected) cls += ' selected';
      else cls += ' free';

      const startMs = new Date(slot.startUtc).getTime();
      const endMs = new Date(slot.endUtc).getTime();

      html += `<div class="${cls}" data-idx="${i}" data-start-ms="${startMs}" data-end-ms="${endMs}">
        <div class="slot-bar"></div>
        <div class="slot-time">${slot.label}</div>
        <div class="slot-info">${isSelected ? '<span style="color:var(--btn);font-weight:600;">✓ Выбрано</span>' : '<span style="color:var(--hint);font-size:12px;">Свободно</span>'}</div>
      </div>`;
    }
  });

  html += '</div>';
  renderedScheduleItems = items;
  container.innerHTML = html;

  // Find target element for auto-scroll on today's schedule
  const nowMs = Date.now();
  const allElements = container.querySelectorAll('[data-start-ms]');
  let nowTargetEl = null;

  allElements.forEach(el => {
    const sMs = Number(el.dataset.startMs);
    const eMs = Number(el.dataset.endMs);
    if (nowMs >= sMs && nowMs < eMs) {
      nowTargetEl = el;
    }
  });

  updateFloatPanel();

  if (pendingScrollToSlotUtc) {
    const targetMs = Date.parse(pendingScrollToSlotUtc);
    pendingScrollToSlotUtc = null;
    shouldAutoScroll = false;
    scrollScheduleToSlot([...allElements].find(el =>
      Number(el.dataset.startMs) <= targetMs && targetMs < Number(el.dataset.endMs)
    ));
  } else if (shouldAutoScroll && selectedDate === todayStr() && nowTargetEl) {
    shouldAutoScroll = false;
    scrollScheduleToSlot(nowTargetEl);
  }
}

function scrollScheduleToSlot(target) {
  if (!target || !scheduleScreen.clientHeight) return;
  const screen = scheduleScreen.getBoundingClientRect();
  const top = screen.top + scheduleScreen.querySelector('.schedule-topbar').offsetHeight;
  const bottom = document.querySelector('.nav').getBoundingClientRect().top;
  if (bottom <= top) return;
  const row = target.getBoundingClientRect();
  scheduleScreen.scrollTop += row.top + row.height / 2 - (top + bottom) / 2;
}

// Bind once to the stable parent; clicks on labels and icons still reach the
// same slot after each repaint, without recreating dozens of listeners.
document.getElementById('slots-container').addEventListener('click', async (event) => {
  const el = event.target.closest('.slot-row.free:not(.past), .slot-row.selected, .slot-booked-block');
  if (!el || !event.currentTarget.contains(el)) return;
  haptic.light();
  if (el.classList.contains('slot-booked-block')) {
    const item = renderedScheduleItems[Number(el.dataset.itemIdx)];
    if (item) openSlotModal(item);
  } else {
    await toggleSlot(Number(el.dataset.idx));
  }
});

// ── Contact / Booking Detail Modal Handlers ──
function openSlotModal(item) {
  const modal = document.getElementById('contact-modal');
  const avatar = document.getElementById('contact-avatar');
  const title = document.getElementById('contact-modal-title');
  const room = document.getElementById('contact-modal-room');
  const status = document.getElementById('contact-modal-status');
  const time = document.getElementById('contact-modal-time');
  const duration = document.getElementById('contact-modal-duration');
  const crossHint = document.getElementById('contact-cross-hint');
  const actions = document.getElementById('contact-modal-actions');
  const machineRow = document.getElementById('contact-modal-machine-row');
  const machineVal = document.getElementById('contact-modal-machine');

  const activeMachineName = machines.length > 1 ? getMachineName(selectedMachine) : '';
  if (machineRow && machineVal) {
    if (activeMachineName) {
      machineRow.style.display = '';
      machineVal.textContent = activeMachineName;
    } else {
      machineRow.style.display = 'none';
      machineVal.textContent = '';
    }
  }

  const overallStartUtc = item.fullStartUtc || item.startUtc;
  const overallEndUtc = item.fullEndUtc || item.endUtc;
  const totalSlots = item.fullSlotsCount || item.slots.length;
  const fullStartTime = localTimeMoscow(overallStartUtc);
  const fullEndTime = localTimeMoscow(overallEndUtc);
  const startDate = localDateMoscow(overallStartUtc);
  const endDate = localDateMoscow(new Date(new Date(overallEndUtc).getTime() - 1).toISOString());
  const isCross = startDate !== endDate;

  time.textContent = `${fullStartTime} — ${fullEndTime}`;
  duration.textContent = `${formatDuration(totalSlots)} (${totalSlots} ${totalSlots < 5 ? 'слота' : 'слотов'})`;

  if (isCross) {
    crossHint.style.display = 'flex';
    crossHint.innerHTML = `🌙 Переход через полночь: с ${fullStartTime} (${formatDateShortRu(startDate)}) до ${fullEndTime} (${formatDateShortRu(endDate)})`;
  } else {
    crossHint.style.display = 'none';
  }

  const isPast = overallEndUtc <= new Date().toISOString();

  if (item.isMine) {
    // Current user's own booking
    avatar.className = 'contact-avatar mine';
    avatar.textContent = '✓';
    title.textContent = 'Ваша запись';
    room.textContent = item.userRoom ? `Комната ${esc(item.userRoom)}` : 'Ваше бронирование';

    if (isPast) {
      status.innerHTML = '<span style="color:var(--hint); font-weight:700;">Завершена</span>';
      actions.innerHTML = `
        <button class="btn-outline" style="width:100%; justify-content:center; margin-top:2px;" onclick="closeContactModal()">Закрыть</button>
      `;
    } else {
      const isCurrent = new Date(overallStartUtc).getTime() <= Date.now() && new Date(overallEndUtc).getTime() > Date.now();
      status.innerHTML = isCurrent
        ? '<span style="color:#ff9500; font-weight:700;">⚡ Идёт стирка</span>'
        : '<span style="color:#007aff; font-weight:700;">🔵 Ваша запись</span>';

      actions.innerHTML = `
        <button class="btn" id="modal-btn-edit">✏️ Изменить время</button>
        <button class="btn-danger" id="modal-btn-cancel" style="width:100%; justify-content:center;">🗑️ Отменить запись</button>
        <button class="btn-outline" style="width:100%; justify-content:center; margin-top:2px;" onclick="closeContactModal()">Закрыть</button>
      `;

      document.getElementById('modal-btn-edit').onclick = () => {
        closeContactModal();
        startEditFromSchedule(item);
      };

      document.getElementById('modal-btn-cancel').onclick = async () => {
        closeContactModal();
        const oldSlots = buildSlotRange(overallStartUtc, overallEndUtc);
        const hotIntervals = computeFreedHotIntervals(selectedMachine, oldSlots);
        const modalOpts = {
          okText: 'Да, отменить',
          cancelText: 'Отмена',
          isDanger: true,
          returnDetails: true,
        };
        if (hotIntervals.length > 0) {
          const preview = hotIntervals.map(formatHotIntervalBrief).join(', ');
          modalOpts.checkbox = {
            label: `Уведомить об отмене (${preview})`,
            hint: 'Бот сообщит об освободившемся времени подписчикам на горящие слоты',
            defaultChecked: true,
          };
        }
        const { confirmed, checked } = await showConfirmModal(
          'Отмена записи',
          'Вы уверены, что хотите отменить эту запись?',
          modalOpts,
        );
        if (!confirmed) return;
        try {
          const deleteBody = { notifyHotSlot: checked };
          if (item.revision != null) deleteBody.revision = item.revision;
          const res = await api(`/api/bookings/${item.bookingId}`, { method: 'DELETE', body: deleteBody });
          await fetchMyBookings(true).catch(() => {});
          haptic.success();
          const suffix = res.hotSlotQueued ? ' · уведомим подписчиков' : '';
          toast(res.truncated ? `Оставшееся время отменено${suffix} ✓` : `Запись отменена${suffix} ✓`);
          loadSchedule();
        } catch (e) {
          haptic.error();
          toast(e.message);
        }
      };
    }
  } else {
    // Another resident's booking -> Instant Telegram contact!
    avatar.className = 'contact-avatar';
    avatar.textContent = item.userName ? item.userName.charAt(0).toUpperCase() : '👤';
    title.textContent = esc(item.userName || 'Жилец');
    room.textContent = item.userRoom ? `Комната ${esc(item.userRoom)}` : 'Сосед по общежитию';
    status.innerHTML = isPast
      ? '<span style="color:var(--hint); font-weight:700;">Завершена</span>'
      : '<span style="color:#ff3b30; font-weight:700;">🔴 Занято</span>';

    const cleanUsername = (item.userUsername || '').replace(/^@/, '').trim();
    const targetUserId = item.userId || '';
    const btnLabel = cleanUsername ? `Написать @${esc(cleanUsername)} в TG` : 'Написать в TG';

    actions.innerHTML = `
      <button class="btn-tg" onclick="openTelegramContact('${esc(cleanUsername)}', '${esc(targetUserId)}'); closeContactModal();">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 00-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.95-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.75-.55 2.92-1.27 4.86-2.11 5.83-2.52 2.78-1.16 3.35-1.36 3.73-1.36.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .38z"/></svg>
        <span>${btnLabel}</span>
      </button>
      <button class="btn-outline" style="width:100%; justify-content:center; margin-top:2px;" onclick="closeContactModal()">Закрыть</button>
    `;
  }

  modal.classList.add('open');
  pushModal(closeContactModal);
}

function closeContactModal() {
  document.getElementById('contact-modal')?.classList.remove('open');
  popModal(closeContactModal);
}
window.closeContactModal = closeContactModal;

document.getElementById('contact-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'contact-modal') closeContactModal();
});

async function startEditFromSchedule(item) {
  haptic.light();
  try {
    const data = await api('/api/my-bookings');
    const b = (data.bookings || []).find(x => x.id === item.bookingId);
    if (!b) {
      toast('Запись не найдена');
      return;
    }
    editingBooking = b;
    selectedDate = b.startLocal;
    selectedMachine = b.machine_id;
    selectedSlots = [];
    const startMs = new Date(b.start_utc).getTime();
    const endMs = new Date(b.end_utc).getTime();
    for (let t = startMs; t < endMs; t += 30 * 60 * 1000) {
      selectedSlots.push(new Date(t).toISOString());
    }
    updateDateLabel();
    renderMachineTabs();
    showScreen('schedule');
    toast('Редактирование: выберите новое время');
  } catch (e) {
    toast(e.message);
  }
}

async function contactResidentDirect(bookingId) {
  haptic.medium();
  try {
    const res = await api(`/api/contact/${bookingId}`, { method: 'POST' });
    haptic.success();
    toast(res.message || 'Запрос на связь отправлен в Telegram ✓');
  } catch (e) {
    haptic.error();
    toast(e.message || 'Ошибка отправки запроса');
  }
}
window.contactResidentDirect = contactResidentDirect;

async function toggleSlot(idx) {
  const slot = scheduleData[idx];
  if (!slot) return;
  const isOurSlot = (slot.status === 'booked' && (
    (currentUser && slot.userId === currentUser.telegram_id) ||
    (editingBooking && slot.bookingId === editingBooking.id)
  ));
  if (slot.status === 'booked' && !isOurSlot) {
    haptic.error();
    toast('Слот занят');
    return;
  }

  const startUtc = slot.startUtc;
  const pos = selectedSlots.indexOf(startUtc);

  if (pos >= 0) {
    if (editingBooking && new Date(editingBooking.start_utc).getTime() <= Date.now() && new Date(slot.endUtc).getTime() <= Date.now()) {
      haptic.error();
      toast('Начавшиеся слоты нельзя отменить');
      return;
    }
    if (selectedSlots.length === 1) {
      selectedSlots = [];
    } else {
      const isStartedBooking = editingBooking && new Date(editingBooking.start_utc).getTime() <= Date.now();
      const left = selectedSlots.slice(0, pos);
      const right = selectedSlots.slice(pos + 1);
      selectedSlots = isStartedBooking ? left : (left.length >= right.length ? left : right);
    }
    haptic.selection();
    renderSlots();
    return;
  }

  // When no slots are selected: select single slot
  if (selectedSlots.length === 0) {
    if (!myBookingsCacheLoaded) {
      // Boot and screen navigation prefetch the cache. If a user taps before
      // that request completes, start it in the background and let the server
      // remain the final source of truth for the daily limit.
      fetchMyBookings().catch(() => {});
    }
    const isPast = new Date(slot.endUtc).getTime() <= Date.now();
    if (isPast && (!editingBooking || slot.bookingId !== editingBooking.id)) {
      haptic.error();
      toast('Прошедшее время забронировать нельзя');
      return;
    }

    if (!isTaxFreeSlotIso(startUtc)) {
      const slotDate = localDateMoscow(startUtc);
      const alreadyBookedCount = countUsedQuotaSlotsForDate(slotDate, editingBooking?.id || null);

      if (alreadyBookedCount + 1 > appConfig.maxSlots) {
        haptic.error();
        toast(`Лимит: ${formatDuration(appConfig.maxSlots)} в сутки. Уже забронировано ${formatDuration(alreadyBookedCount)}`);
        return;
      }
    }

    selectedSlots = [startUtc];
    haptic.selection();
    renderSlots();
    return;
  }

  // One or more slots already selected: perform adjacent extension or range selection
  const sorted = [...selectedSlots].sort();
  const firstSelectedUtc = sorted[0];
  const lastSelectedUtc = sorted[sorted.length - 1];

  let firstSelectedIdx = scheduleData.findIndex(s => s.startUtc === firstSelectedUtc);
  let lastSelectedIdx = scheduleData.findIndex(s => s.startUtc === lastSelectedUtc);
  let candidateSlots;

  if (firstSelectedIdx === -1 || lastSelectedIdx === -1) {
    // The first selected slot can be on the previous date. Build the range
    // from UTC instants so a 23:00 → 03:00 selection remains contiguous.
    const clickedMs = Date.parse(startUtc);
    const firstMs = Date.parse(firstSelectedUtc);
    const lastMs = Date.parse(lastSelectedUtc);
    let rangeStartMs = Math.min(firstMs, clickedMs);
    let rangeEndMs = Math.max(lastMs, clickedMs);
    // A click on the boundary (10:00 then 13:00) ends the range at that
    // boundary. Keep the same rule when the range crosses midnight.
    if (clickedMs > lastMs && new Date(clickedMs).getUTCMinutes() === new Date(firstMs).getUTCMinutes()) rangeEndMs -= 30 * 60 * 1000;
    if (clickedMs < firstMs && selectedSlots.length === 1 && new Date(clickedMs).getUTCMinutes() === new Date(lastMs).getUTCMinutes()) rangeEndMs -= 30 * 60 * 1000;
    const byStart = new Map(scheduleData.map(s => [s.startUtc, s]));
    candidateSlots = [];
    for (let t = rangeStartMs; t <= rangeEndMs; t += 30 * 60 * 1000) {
      const iso = new Date(t).toISOString();
      candidateSlots.push(byStart.get(iso) || {
        startUtc: iso,
        endUtc: new Date(t + 30 * 60 * 1000).toISOString(),
        status: 'free',
      });
    }
  } else {
    let targetStartIdx = firstSelectedIdx;
    let targetEndIdx = lastSelectedIdx;
    if (idx > lastSelectedIdx) {
      if (idx === lastSelectedIdx + 1) targetEndIdx = idx;
      else {
        const startMin = new Date(scheduleData[firstSelectedIdx].startUtc).getUTCMinutes();
        const clickedMin = new Date(scheduleData[idx].startUtc).getUTCMinutes();
        targetEndIdx = clickedMin === startMin ? idx - 1 : idx;
      }
    } else if (idx < firstSelectedIdx) {
      if (idx === firstSelectedIdx - 1) targetStartIdx = idx;
      else {
        targetStartIdx = idx;
        if (selectedSlots.length === 1) {
          const clickedMin = new Date(scheduleData[idx].startUtc).getUTCMinutes();
          const lastMin = new Date(scheduleData[lastSelectedIdx].startUtc).getUTCMinutes();
          if (clickedMin === lastMin) targetEndIdx = lastSelectedIdx - 1;
        }
      }
    }
    if (targetStartIdx > targetEndIdx) targetEndIdx = targetStartIdx;
    candidateSlots = scheduleData.slice(targetStartIdx, targetEndIdx + 1);
  }

  const maxMerged = Number(appConfig.maxMergedSlots) || 16;
  const maxQuota = Number(appConfig.maxSlots) || 8;
  const candidateQuotaCount = candidateSlots.filter(s => !isTaxFreeSlotIso(s.startUtc)).length;
  if (candidateSlots.length > maxMerged || candidateQuotaCount > maxQuota) {
    haptic.error();
    toast('Максимум 4 часа (8 слотов) в одной записи');
    return;
  }

  if (candidateSlots.length === 0) return;

  // Check if any slot is past
  const nowMs = Date.now();
  const hasPast = candidateSlots.some(s => {
    if (editingBooking && new Date(editingBooking.start_utc).getTime() <= nowMs && (s.bookingId === editingBooking.id || s.userId === currentUser?.telegram_id)) {
      return false;
    }
    return new Date(s.endUtc).getTime() <= nowMs;
  });
  if (hasPast) {
    haptic.error();
    toast('В выбранном интервале есть прошедшие слоты');
    return;
  }

  // Check if any slot in the range is booked by someone else
  const hasBooked = candidateSlots.some(s => {
    if (s.status === 'booked') {
      const isOur = (
        (currentUser && s.userId === currentUser.telegram_id) ||
        (editingBooking && s.bookingId === editingBooking.id)
      );
      if (!isOur) return true;
    }
    return false;
  });
  if (hasBooked) {
    haptic.error();
    toast('В выбранном интервале есть занятые слоты');
    return;
  }

  // Check daily limit across days
  if (!myBookingsCacheLoaded) {
    try {
      await fetchMyBookings();
    } catch (e) {
      haptic.error();
      toast('Не удалось загрузить ваши записи. Повторите попытку.');
      return;
    }
  }
  const candidateSlotsByDay = new Map();
  for (const s of candidateSlots) {
    if (isTaxFreeSlotIso(s.startUtc)) continue;
    const d = localDateMoscow(s.startUtc);
    candidateSlotsByDay.set(d, (candidateSlotsByDay.get(d) || 0) + 1);
  }

  let limitErr = null;
  for (const [d, candCount] of candidateSlotsByDay.entries()) {
    const alreadyBooked = countUsedQuotaSlotsForDate(d, editingBooking?.id || null);
    if (alreadyBooked + candCount > appConfig.maxSlots) {
      limitErr = `Лимит: ${formatDuration(appConfig.maxSlots)} в сутки. Уже забронировано ${formatDuration(alreadyBooked)}`;
      break;
    }
  }

  if (limitErr) {
    haptic.error();
    toast(limitErr);
    return;
  }

  selectedSlots = candidateSlots.map(s => s.startUtc);
  haptic.selection();
  renderSlots();
}

function updateFloatPanel() {
  const panel = document.getElementById('float-panel');
  const scheduleScreen = document.getElementById('screen-schedule');
  const summary = document.getElementById('float-summary');
  const detail = document.getElementById('float-detail');
  const error = document.getElementById('float-error');
  const btn = document.getElementById('float-book');

  const hasSelection = selectedSlots.length > 0;
  scheduleScreen?.classList.toggle('has-float-panel', hasSelection && currentScreen === 'schedule');
  if (!hasSelection) {
    panel.classList.remove('visible');
    return;
  }

  panel.classList.add('visible');
  error.textContent = '';

  const sorted = [...selectedSlots].sort();
  const startIso = sorted[0];
  const lastIso = sorted[sorted.length - 1];
  const endIso = new Date(new Date(lastIso).getTime() + 30 * 60 * 1000).toISOString();

  const startDate = localDateMoscow(startIso);
  const endDate = localDateMoscow(lastIso);
  const startTime = localTimeMoscow(startIso);
  const endTime = localTimeMoscow(endIso);

  if (startDate === endDate) {
    summary.textContent = `${startTime} — ${endTime}`;
  } else {
    summary.textContent = `${formatDateShortRu(startDate)} ${startTime} — ${formatDateShortRu(endDate)} ${endTime}`;
  }

  const countWord = sorted.length === 1 ? 'слот' : (sorted.length < 5 ? 'слота' : 'слотов');
  const activeMachineName = machines.length > 1 ? getMachineName(selectedMachine) : '';
  detail.textContent = activeMachineName
    ? `${activeMachineName} · ${formatDuration(sorted.length)} · ${sorted.length} ${countWord}`
    : `${formatDuration(sorted.length)} · ${sorted.length} ${countWord}`;

  btn.textContent = editingBooking
    ? `💾 Сохранить ${startTime}–${endTime}`
    : `Забронировать ${startTime}–${endTime}`;

  // If the last selected row is behind the floating panel (e.g. 23:30–00:00),
  // scroll the schedule container so the selected slot remains visible above it.
  if (
    currentScreen === 'schedule' &&
    scheduleScreen &&
    typeof document.getElementById('slots-container')?.querySelectorAll === 'function'
  ) {
    const selectedRows = document.getElementById('slots-container').querySelectorAll('.slot-row.selected');
    const lastRow = selectedRows[selectedRows.length - 1];
    if (lastRow && typeof lastRow.getBoundingClientRect === 'function') {
      const rowRect = lastRow.getBoundingClientRect();
      const panelHeight = panel.offsetHeight || (typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect().height : 0) || 140;
      const viewportHeight = window.innerHeight || scheduleScreen.clientHeight || 0;
      const targetPanelTop = viewportHeight - 56 - panelHeight;
      if (viewportHeight > 0 && rowRect.bottom > targetPanelTop - 8) {
        scheduleScreen.scrollTop += Math.ceil(rowRect.bottom - targetPanelTop + 12);
      }
    }
  }
}

// ── Book / Edit ──
let isBookingInProgress = false;
document.getElementById('float-book').addEventListener('click', async () => {
  if (currentScreen !== 'schedule') {
    selectedSlots = [];
    updateFloatPanel();
    return;
  }
  if (isBookingInProgress || selectedSlots.length === 0) return;
  isBookingInProgress = true;
  const btn = document.getElementById('float-book');
  const error = document.getElementById('float-error');
  error.textContent = '';

  const sorted = [...selectedSlots].sort();
  const startIso = sorted[0];
  const lastIso = sorted[sorted.length - 1];
  const endIso = new Date(new Date(lastIso).getTime() + 30 * 60 * 1000).toISOString();

  const startDate = localDateMoscow(startIso);
  const endDate = localDateMoscow(lastIso);
  const startTime = localTimeMoscow(startIso);
  const endTime = localTimeMoscow(endIso);

  const countWord = sorted.length === 1 ? 'слот' : (sorted.length < 5 ? 'слота' : 'слотов');
  const slotsCountStr = `${sorted.length} ${countWord}`;
  const durStr = formatDuration(sorted.length);

  const machineObj = machines.find(m => m.id === selectedMachine);
  const machineName = machineObj ? machineObj.name : `Машина ${selectedMachine}`;

  let questionHtml = '';
  let dateDisplayHtml = '';
  if (startDate === endDate) {
    const dateFormatted = formatDateConfirmation(startDate);
    questionHtml = `Вы уверены, что хотите ${editingBooking ? 'изменить запись на' : 'забронировать стирку с'} <b>${startTime}</b> до <b>${endTime}</b> <b>${dateFormatted}</b>?`;
    dateDisplayHtml = `<b>${dateFormatted}</b>`;
  } else {
    const startFmt = formatDateConfirmation(startDate);
    const endFmt = formatDateConfirmation(endDate);
    questionHtml = `Вы уверены, что хотите ${editingBooking ? 'изменить запись на' : 'забронировать стирку с'} <b>${startTime}</b> (<b>${startFmt}</b>) до <b>${endTime}</b> (<b>${endFmt}</b>)?`;
    dateDisplayHtml = `<b>${startFmt} — ${endFmt}</b>`;
  }

  const confirmHtml = `
    <div style="margin-bottom: 12px; font-size: 14.5px; line-height: 1.45; color: var(--text);">
      ${questionHtml}
    </div>
    <div class="confirm-info-box">
      <div class="confirm-info-row"><span>🧺 Машина:</span> <b>${esc(machineName)}</b></div>
      <div class="confirm-info-row"><span>⏱ Время:</span> <b>${startTime} — ${endTime}</b></div>
      <div class="confirm-info-row"><span>📅 Дата:</span> ${dateDisplayHtml}</div>
      <div class="confirm-info-row"><span>⏳ Длительность:</span> <b>${durStr}</b> (<b>${slotsCountStr}</b>)</div>
    </div>
  `;

  haptic.light();
  try {
    const confirmOpts = {
      okText: editingBooking ? 'Сохранить' : 'Да, забронировать',
      cancelText: 'Отмена',
      isDanger: false,
      isHtml: true,
      returnDetails: true,
    };
    if (editingBooking) {
      const oldSlots = buildSlotRange(editingBooking.start_utc, editingBooking.end_utc);
      const hotIntervals = computeFreedHotIntervals(editingBooking.machine_id, oldSlots, selectedMachine, selectedSlots);
      if (hotIntervals.length > 0) {
        const preview = hotIntervals.map(formatHotIntervalBrief).join(', ');
        confirmOpts.checkbox = {
          label: `Уведомить об освободившемся времени (${preview})`,
          hint: 'Бот сообщит об освободившемся времени подписчикам на горящие слоты',
          defaultChecked: true,
        };
      }
    }

    const { confirmed, checked } = await showConfirmModal(
      editingBooking ? 'Подтверждение изменений' : 'Подтверждение бронирования',
      confirmHtml,
      confirmOpts,
    );

    if (!confirmed) return;

    btn.disabled = true;
    haptic.medium();

    if (editingBooking) {
      const res = await api(`/api/bookings/${editingBooking.id}`, {
        method: 'PUT',
        body: {
          slotStarts: selectedSlots,
          revision: editingBooking.revision,
          machineId: selectedMachine,
          notifyHotSlot: checked,
        }
      });
      editingBooking = null;
      document.getElementById('edit-banner').classList.remove('visible');
      haptic.success();
      toast(res.hotSlotQueued ? 'Запись изменена · уведомим подписчиков ✓' : 'Запись изменена ✓');
    } else {
      const res = await api('/api/book', {
        method: 'POST',
        body: { machineId: selectedMachine, slotStarts: selectedSlots }
      });
      if (res.watchClosed) {
        activeWatch = null;
        updateProfileWatchUi();
      }
      haptic.success();
      toast(res.watchClosed ? 'Забронировано ✓ (поиск выполнен)' : 'Забронировано ✓');
    }
    // Keep daily-limit checks in sync immediately after a successful mutation.
    await fetchMyBookings(true).catch(() => {});
    selectedSlots = [];
    updateFloatPanel();
    loadSchedule();
  } catch (e) {
    error.textContent = e.message;
    haptic.error();
    toast(e.message);
  } finally {
    isBookingInProgress = false;
    btn.disabled = false;
  }
});

let myBookingsCache = [];
let myBookingsCacheLoaded = false;
async function fetchMyBookings(force = false) {
  if (myBookingsCacheLoaded && !force) return myBookingsCache;
  const data = await api('/api/my-bookings');
  myBookingsCache = data.bookings || [];
  myBookingsCacheLoaded = true;
  return myBookingsCache;
}

// ── My Bookings ──
async function loadMyBookings() {
  const container = document.getElementById('bookings-list');
  container.innerHTML = '<div class="loading"><div class="spinner"></div><br>Загрузка…</div>';

  try {
    const bookings = await fetchMyBookings(true);

    if (!bookings.length) {
      container.innerHTML = `<div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>
        </svg>
        <div style="margin-top:8px">У вас пока нет записей</div>
        <div style="color:var(--hint); font-size:13px; margin-top:4px">Перейдите в расписание, чтобы забронировать время</div>
      </div>`;
      return;
    }

    container.innerHTML = bookings.sort((a, b) => {
      // Order: current first, then future (ascending), then past (descending)
      if (a.is_current && !b.is_current) return -1;
      if (!a.is_current && b.is_current) return 1;
      if (!a.is_past && !b.is_past) return a.start_utc < b.start_utc ? -1 : 1;
      if (a.is_past !== b.is_past) return a.is_past ? 1 : -1;
      return a.start_utc > b.start_utc ? -1 : 1;
    }).map(b => {
      const timeRange = b.startTimeLocal && b.endTimeLocal
        ? `${b.startTimeLocal} — ${b.endTimeLocal}`
        : formatTimeRange(b.start_utc, b.end_utc);
      const badge = b.is_current
        ? '<span class="badge" style="background:color-mix(in srgb, #ff9500 15%, var(--bg)); color:#ff9500;">⚡ Идёт стирка</span>'
        : b.is_past
          ? '<span class="badge badge-past">Прошла</span>'
          : '<span class="badge badge-upcoming">Впереди</span>';

      // Show both dates explicitly for cross-midnight bookings
      const startDate = b.startLocal;
      const endDate = b.endLocal;
      const dateDisplay = startDate !== endDate
        ? `${startDate} — ${endDate}`
        : startDate;

      const slotsCount = Math.max(1, Math.round((Date.parse(b.end_utc) - Date.parse(b.start_utc)) / (30 * 60_000)));
      const durLabel = formatDuration(slotsCount);
      const relLabel = (!b.is_past && !b.is_current) ? ` · ${formatRelativeStart(b.start_utc)}` : '';

      let actions = '';
      if (!b.is_past) {
        actions = `<div class="booking-card-actions">
          <button class="btn-outline" data-edit="${b.id}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            Изменить
          </button>
          <button class="btn-danger" data-cancel="${b.id}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            Отменить
          </button>
        </div>`;
      }

      return `<div class="booking-card">
        <div class="booking-card-header">
          <div class="booking-card-title">${esc(b.machine_name)}</div>
          ${badge}
        </div>
        <div class="booking-card-time">${dateDisplay} · ${timeRange}</div>
        <div class="booking-card-meta">${durLabel}${relLabel}</div>
        ${actions}
      </div>`;
    }).join('');

    // Cancel handlers
    container.querySelectorAll('[data-cancel]').forEach(btn => {
      btn.addEventListener('click', async () => {
        haptic.medium();
        const id = btn.dataset.cancel;
        const booking = bookings.find(b => b.id === id);
        const modalOpts = {
          okText: 'Да, отменить',
          cancelText: 'Отмена',
          isDanger: true,
          returnDetails: true,
        };
        if (booking) {
          const hotIntervals = computeFreedHotIntervals(booking.machine_id, buildSlotRange(booking.start_utc, booking.end_utc));
          if (hotIntervals.length > 0) {
            const preview = hotIntervals.map(formatHotIntervalBrief).join(', ');
            modalOpts.checkbox = {
              label: `Уведомить об отмене (${preview})`,
              hint: 'Бот сообщит об освободившемся времени подписчикам на горящие слоты',
              defaultChecked: true,
            };
          }
        }
        const { confirmed, checked } = await showConfirmModal('Отмена записи', 'Вы уверены, что хотите отменить эту запись?', modalOpts);
        if (!confirmed) return;
        try {
          const deleteBody = { notifyHotSlot: checked };
          if (booking?.revision != null) deleteBody.revision = booking.revision;
          const res = await api(`/api/bookings/${id}`, { method: 'DELETE', body: deleteBody });
          await fetchMyBookings(true).catch(() => {});
          haptic.success();
          const suffix = res.hotSlotQueued ? ' · уведомим подписчиков' : '';
          toast(res.truncated ? `Оставшееся время отменено${suffix} ✓` : `Запись отменена${suffix} ✓`);
          loadMyBookings();
        } catch (e) { haptic.error(); toast(e.message); }
      });
    });

    // Edit handlers
    container.querySelectorAll('[data-edit]').forEach(btn => {
      btn.addEventListener('click', () => {
        haptic.light();
        const id = btn.dataset.edit;
        const booking = bookings.find(b => b.id === id);
        if (!booking) return;
        editingBooking = booking;
        selectedDate = booking.startLocal;
        selectedMachine = booking.machine_id;
        selectedSlots = [];
        const startMs = new Date(booking.start_utc).getTime();
        const endMs = new Date(booking.end_utc).getTime();
        for (let t = startMs; t < endMs; t += 30 * 60 * 1000) {
          selectedSlots.push(new Date(t).toISOString());
        }
        updateDateLabel();
        renderMachineTabs();
        showScreen('schedule');
        toast('Редактирование: выберите новое время');
      });
    });
  } catch (e) {
    container.innerHTML = `<div class="empty-state">Ошибка: ${esc(e.message)}</div>`;
  }
}

window.openTelegramContact = function(username, userId) {
  haptic.light();
  const clean = (username || '').replace(/^@/, '').trim();
  if (clean) {
    const url = 'https://t.me/' + clean;
    if (window.Telegram?.WebApp?.openTelegramLink) {
      try {
        window.Telegram.WebApp.openTelegramLink(url);
        return;
      } catch (e) {
        // fallback to window.open
      }
    }
    window.open(url, '_blank');
    return;
  }
  if (userId) {
    const tgUrl = 'tg://user?id=' + encodeURIComponent(userId);
    try {
      window.Telegram?.WebApp?.openTelegramLink?.(tgUrl);
      window.location.href = tgUrl;
    } catch (e) {
      window.open(tgUrl, '_blank');
    }
    return;
  }
  toast('Контакты не указаны');
};

window.openTelegramUser = function(username) {
  window.openTelegramContact(username, '');
};

// ── Auto-refresh ──
let resumeInProgress = false;

function syncScheduleDay(resetToDefault = false) {
  const today = todayStr();
  if (scheduleDay === today) return false;

  const hasDraft = editingBooking || selectedSlots.length;
  const resetDate = !hasDraft && (resetToDefault || selectedDate === scheduleDay || selectedDate < getMinDate());
  scheduleDay = today;
  if (resetDate) {
    selectedDate = today;
    pendingScrollToSlotUtc = null;
    if (resetToDefault) {
      selectedMachine = defaultMachineId ?? getRoomNearestMachineId();
      renderMachineTabs();
    }
  }

  updateDateLabel();
  renderDateStrip();
  if (document.getElementById('calendar-modal').classList.contains('open')) renderCalendarModal();
  return resetDate;
}

function startAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (document.hidden || tg?.isActive === false || resumeInProgress || !currentUser) return;
    if (currentScreen === 'schedule') loadSchedule(syncScheduleDay());
  }, 30000);
}

async function resumeApp() {
  if (!refreshTimer || !currentUser || resumeInProgress || document.hidden || tg?.isActive === false) return;
  resumeInProgress = true;
  try {
    const authed = await checkAuth();
    if (document.hidden || tg?.isActive === false) return;
    if (!authed && !isDemo) {
      if (!currentUser) {
        toast('Сессия устарела. Перезапустите приложение.');
        setTimeout(() => tg?.close?.(), 1500);
        return;
      }
      toast('Не удалось проверить соединение.');
    }
    if (!defaultMachineSaveInProgress) {
      const savedMachine = resolveEffectiveDefaultMachineId();
      if (savedMachine !== defaultMachineId) {
        defaultMachineId = savedMachine;
        if (savedMachine !== null) setStoredDefaultMachineId(savedMachine);
        renderProfileDefaultMachine();
      }
    }
    const dateChanged = syncScheduleDay(true);
    if (currentScreen === 'schedule') loadSchedule(dateChanged);
  } finally {
    resumeInProgress = false;
  }
}

document.addEventListener?.('visibilitychange', () => {
  if (!document.hidden) resumeApp();
});
window.addEventListener?.('pageshow', event => {
  if (event.persisted) resumeApp();
});
tg?.onEvent?.('activated', () => {
  tg.expand();
  resumeApp();
});

function applyDeepLinkFromSearch(searchStr) {
  const raw = typeof searchStr === 'string'
    ? searchStr
    : (typeof window !== 'undefined' && typeof window.location?.search === 'string' ? window.location.search : '');
  if (!raw) return false;
  const params = new URLSearchParams(raw);
  const paramSlot = params.get('slot');
  const slotDate = paramSlot && Number.isFinite(Date.parse(paramSlot)) ? localDateMoscow(paramSlot) : null;
  const paramDate = params.get('date') || slotDate;
  const paramMachineId = params.get('machineId');

  if (paramDate && (!/^\d{4}-\d{2}-\d{2}$/.test(paramDate) || paramDate < getMinDate()
    || paramDate > getMaxDate() || addDays(paramDate, 0) !== paramDate)) {
    return false;
  }
  let changed = false;
  if (paramMachineId && machines.some(m => m.id === Number(paramMachineId))) {
    selectedMachine = Number(paramMachineId);
    deepLinkMachineOverride = true;
    changed = true;
  }
  if (paramDate) {
    selectedDate = paramDate;
    changed = true;
  }
  if (slotDate === selectedDate) {
    pendingScrollToSlotUtc = paramSlot;
    changed = true;
  }
  if (changed) {
    updateDateLabel();
    renderDateStrip();
    renderMachineTabs();
  }
  return changed;
}

async function openInitialSchedule() {
  await loadMachines();
  selectedDate = scheduleDay = todayStr();
  applyDeepLinkFromSearch();
  if (window.location.search && window.history?.replaceState) {
    // Keep notification targets for this launch only and preserve Telegram's fragment.
    const url = new URL(window.location.href);
    const launchParams = ['date', 'slot', 'machineId'];
    if (launchParams.some(param => url.searchParams.has(param))) {
      launchParams.forEach(param => url.searchParams.delete(param));
      try {
        window.history.replaceState(window.history.state, '', url);
      } catch { /* Schedule navigation still works if the WebView restricts history changes. */ }
    }
  }
  refreshPreferencesQuietly();
  showScreen('schedule');
  startAutoRefresh();
  maybeShowPatchNote();
  maybeShowDefaultMachinePrompt();
}

// ── Boot ──
(async function init() {
  // Auto-fill name from Telegram WebApp user if available
  const tgUser = tg?.initDataUnsafe?.user;
  if (tgUser?.first_name) {
    const regName = document.getElementById('reg-name');
    if (regName && !regName.value) {
      regName.value = tgUser.first_name;
    }
  }

  updateDateLabel();
  renderDateStrip();

  const authed = await checkAuth();
  if (!authed) {
    if (isAuthTransportError(authCheckError)) showAuthErrorScreen();
    else showRegistrationScreen();
    return;
  }

  await openInitialSchedule();
})();
