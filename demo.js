// demo.js — local demo server powered by the real Worker (src/worker.js) + Node built-in SQLite (node:sqlite)
// Run: node demo.js   →  http://localhost:8787
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './src/worker.js';
import { dayTimeline, localDate, addDays } from './src/time.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8787;
const PUBLIC = path.join(__dirname, 'public');

const DEMO_BOT_TOKEN = 'DEMO_BOT_TOKEN_1234567890:ABCdefGHIjklMNOpqrSTUvwxYZ';
const DEMO_USER = { id: 777000, first_name: 'Алексей', username: 'alex_dorm' };

// ── HMAC signing for Telegram WebApp initData ────────────────────────────────
async function hmacSign(key, data) {
  const enc = new TextEncoder();
  const raw = typeof key === 'string' ? enc.encode(key) : key;
  const imported = await crypto.subtle.importKey(
    'raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, enc.encode(data)));
}

function toHex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function buildSignedInitData(user = DEMO_USER) {
  const authDate = Math.floor(Date.now() / 1000);
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('user', JSON.stringify(user));
  const checkEntries = [...params.entries()]
    .filter(([k]) => k !== 'hash')
    .sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = checkEntries.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmacSign('WebAppData', DEMO_BOT_TOKEN);
  const hash = toHex(await hmacSign(secret, dataCheckString));
  params.set('hash', hash);
  return params.toString();
}

// Intercept outbound Telegram Bot API calls in local demo mode so notifications/contact work offline
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url || '';
  if (url.startsWith('https://api.telegram.org/')) {
    let payload = {};
    try { payload = JSON.parse(init?.body || '{}'); } catch {}
    console.log('  [TG Bot API Mock]', url.split('/').pop(), payload);
    return new Response(JSON.stringify({
      ok: true,
      result: { message_id: Math.floor(Math.random() * 100000) + 1 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return originalFetch(input, init);
};

// ── In-memory D1-compatible SQLite database using real migrations ────────────
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0001_init.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0002_reliability.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0003_features.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0004_patch_note.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0005_smart_watch.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0006_bug_reports.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0007_two_machines.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0008_default_machine.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0009_watch_any_machine.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(__dirname, 'migrations/0010_hot_slot_machine_and_time_reports.sql'), 'utf8'));

class PreparedStatement {
  constructor(query, params = []) {
    this.query = query;
    this.params = params;
  }
  bind(...params) {
    return new PreparedStatement(this.query, params);
  }
  async first() {
    return db.prepare(this.query).get(...this.params);
  }
  async all() {
    return { results: db.prepare(this.query).all(...this.params) };
  }
  async run() {
    const res = db.prepare(this.query).run(...this.params);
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
        for (const s of stmts) results.push(await s.run());
        db.exec('COMMIT');
        return results;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  },
  TELEGRAM_BOT_TOKEN: DEMO_BOT_TOKEN,
  TELEGRAM_WEBHOOK_SECRET: 'demo_webhook_secret',
};

const ctx = { waitUntil: (p) => Promise.resolve(p).catch(console.error) };

// ── Seed realistic demo data ─────────────────────────────────────────────────
function seedDemoData() {
  const now = new Date().toISOString();

  // Pre-register the local demo user + neighbors so you can test immediately
  // (You can still edit your name/room in the Profile tab)
  const seedUsers = [
    [DEMO_USER.id, DEMO_USER.first_name, DEMO_USER.username, 'Алексей', '304'],
    [222222222, 'Мария', 'maria_dorm', 'Мария', '204'],
    [333333333, 'Дмитрий', 'dmitry_dorm', 'Дмитрий', '412'],
    [444444444, 'Анна', 'anna_dorm', 'Анна', '115'],
    [555555555, 'Илья', 'ilya_dorm', 'Илья', '508'],
  ];

  const insertUser = db.prepare(`
    INSERT INTO users (telegram_id, first_name, username, display_name, room, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const u of seedUsers) {
    insertUser.run(...u, now, now);
  }

  const insertNotif = db.prepare(`
    INSERT INTO notification_settings (user_id, reminders, hot_slots) VALUES (?, 0, 1)
  `);
  insertNotif.run(222222222);
  insertNotif.run(333333333);

  const today = localDate(new Date());
  const tomorrow = addDays(today, 1);
  const dayAfter = addDays(today, 2);
  const todaySlots = dayTimeline(today);
  const tomorrowSlots = dayTimeline(tomorrow);
  const dayAfterSlots = dayTimeline(dayAfter);

  function insertSeedBooking(id, userId, machineId, slotObjs) {
    const startUtc = slotObjs[0].startUtc;
    const endUtc = slotObjs[slotObjs.length - 1].endUtc;
    db.prepare(`
      INSERT INTO bookings (id, user_id, machine_id, start_utc, end_utc, revision, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `).run(id, userId, machineId, startUtc, endUtc, now);
    const insSlot = db.prepare(`
      INSERT INTO booking_slots (machine_id, slot_start, booking_id) VALUES (?, ?, ?)
    `);
    for (const s of slotObjs) {
      insSlot.run(machineId, s.startUtc, id);
    }
    db.prepare(`INSERT INTO booking_revision_claims (booking_id, revision) VALUES (?, 0)`).run(id);
  }

  // 1) Maria: 3 slots (10:00–11:30 today)
  insertSeedBooking('demo-maria', 222222222, 1, todaySlots.slice(20, 23));

  // 2) Anna: 1 slot (14:00–14:30 today) — tests compact 1-slot card layout
  insertSeedBooking('demo-anna', 444444444, 1, todaySlots.slice(28, 29));

  // 3) Ilya: 2 slots (19:00–20:00 today) — tests compact 2-slot card layout
  // Leaves 20:00–24:00 free today so 23:30–00:00 and cross-midnight Today->Tomorrow can be tested directly!
  insertSeedBooking('demo-ilya', 555555555, 1, todaySlots.slice(38, 40));

  // 4) Dmitry: 4 slots crossing midnight (23:00–01:00 tomorrow -> day after) on 3 этаж
  insertSeedBooking('demo-dmitry', 333333333, 1, [
    tomorrowSlots[46],
    tomorrowSlots[47],
    dayAfterSlots[0],
    dayAfterSlots[1],
  ]);

  // Machine 2 (5 этаж) demo bookings
  // 5) Dmitry: 3 slots (11:00–12:30 today) on 5 этаж
  insertSeedBooking('demo-dmitry-5f', 333333333, 2, todaySlots.slice(22, 25));

  // 6) Maria: 3 slots (15:30–17:00 today) on 5 этаж
  insertSeedBooking('demo-maria-5f', 222222222, 2, todaySlots.slice(31, 34));

  // 7) Anna: 3 slots (10:00–11:30 tomorrow) on 5 этаж
  insertSeedBooking('demo-anna-5f', 444444444, 2, tomorrowSlots.slice(20, 23));
}

seedDemoData();

// ── HTTP Server ──────────────────────────────────────────────────────────────
function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
  const pathname = url.pathname;

  // Delegate /api/* and /webhook to the real Cloudflare Worker (src/worker.js)
  if (pathname.startsWith('/api/') || pathname === '/webhook') {
    try {
      const signedInitData = await buildSignedInitData();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (v !== undefined) headers.set(k, v);
      }

      // If browser sent 'tma demo' or no Authorization header, upgrade to valid signed initData
      const authHeader = headers.get('Authorization') || '';
      if (!authHeader || /^tma\s+demo$/i.test(authHeader.trim())) {
        headers.set('Authorization', `tma ${signedInitData}`);
      }

      let bodyBuffer = undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const raw = await readRawBody(req);
        if (raw.length > 0) {
          try {
            const parsed = JSON.parse(raw.toString('utf8'));
            if (!parsed.initData || parsed.initData === 'demo') {
              parsed.initData = signedInitData;
            }
            bodyBuffer = Buffer.from(JSON.stringify(parsed), 'utf8');
          } catch {
            bodyBuffer = raw;
          }
        }
      }

      const workerReq = new Request(url.toString(), {
        method: req.method,
        headers,
        body: bodyBuffer,
      });

      const workerRes = await worker.fetch(workerReq, env, ctx);
      const resHeaders = {};
      workerRes.headers.forEach((v, k) => { resHeaders[k] = v; });
      resHeaders['Cache-Control'] = 'no-store, no-cache, must-revalidate';

      const arrayBuf = await workerRes.arrayBuffer();
      res.writeHead(workerRes.status, resHeaders);
      res.end(Buffer.from(arrayBuf));
    } catch (e) {
      console.error('Demo API error:', e);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: e.message || 'Internal Demo Error' }));
    }
    return;
  }

  // ── Static files from public/ (with no-store cache headers + live asset version) ──
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const filePath = path.join(PUBLIC, relPath);

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
    };
    const mime = mimeMap[ext] || 'application/octet-stream';
    const noCacheHeaders = {
      'Content-Type': mime,
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    };

    if (relPath === 'index.html') {
      const signedInitData = await buildSignedInitData();
      const v = Date.now();
      let html = fs.readFileSync(filePath, 'utf8');
      // Bust browser cache on styles.css and app.js every reload
      html = html
        .replace('href="./styles.css"', `href="./styles.css?v=${v}"`)
        .replace('src="./app.js"', `src="./app.js?v=${v}"`);

      // Inject valid Telegram WebApp context when opened in a regular browser outside Telegram
      const injectScript = `<script>
(function() {
  window.Telegram = window.Telegram || {};
  const w = window.Telegram.WebApp || {};
  if (!w.initData) {
    const proxy = Object.create(w);
    Object.defineProperty(proxy, 'initData', { value: ${JSON.stringify(signedInitData)}, enumerable: true });
    Object.defineProperty(proxy, 'initDataUnsafe', { value: { user: ${JSON.stringify(DEMO_USER)} }, enumerable: true });
    window.Telegram.WebApp = proxy;
  }
})();
</script>`;
      html = html.replace('<script src="./app.js', `${injectScript}\n<script src="./app.js`);

      res.writeHead(200, noCacheHeaders);
      res.end(html);
      return;
    }

    res.writeHead(200, noCacheHeaders);
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'Файл не найден' }));
});

server.listen(PORT, () => {
  console.log(`\n  🧺 Демо-сервер стирки v1.1 запущен (реальный src/worker.js + SQLite)!`);
  console.log(`  🌐 Откройте в браузере: http://localhost:${PORT}`);
  console.log(`  Нажмите Ctrl+C для остановки\n`);
});
