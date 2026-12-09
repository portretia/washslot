import { CONFIG } from './config.js';

const encoder = new TextEncoder();

async function hmac(key, value) {
  const raw = typeof key === 'string' ? encoder.encode(key) : key;
  const imported = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(value)));
}

function hex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function sameHex(a, b) {
  if (!/^[0-9a-f]{64}$/i.test(b)) return false;
  const normalized = b.toLowerCase();
  let difference = 0;
  for (let i = 0; i < 64; i++) difference |= a.charCodeAt(i) ^ normalized.charCodeAt(i);
  return difference === 0;
}

export async function validateInitData(initData, botToken, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof initData !== 'string' || !initData || !botToken || initData.length > 8192)
    return { ok: false, error: 'Нет данных Telegram.' };
  const params = new URLSearchParams(initData);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length || params.getAll('hash').length !== 1 ||
      params.getAll('auth_date').length !== 1 || params.getAll('user').length !== 1)
    return { ok: false, error: 'Неверные данные Telegram.' };
  const hash = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate > nowSeconds + 60 ||
      nowSeconds - authDate > CONFIG.INIT_DATA_MAX_AGE_SECONDS)
    return { ok: false, error: 'Вход в Telegram устарел. Откройте приложение снова.' };
  const data = [...params.entries()].filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = await hmac('WebAppData', botToken);
  const expected = hex(await hmac(secret, data));
  if (!sameHex(expected, hash)) return { ok: false, error: 'Подпись Telegram не совпала.' };
  try {
    const user = JSON.parse(params.get('user'));
    if (!Number.isSafeInteger(user.id) || user.id <= 0 || typeof user.first_name !== 'string')
      return { ok: false, error: 'Неверный профиль Telegram.' };
    return { ok: true, user };
  } catch {
    return { ok: false, error: 'Неверный профиль Telegram.' };
  }
}
