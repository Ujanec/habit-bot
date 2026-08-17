'use strict';
/*
 * Habit Tracker TMA — backend для бота (Node.js 18+, без зависимостей).
 *
 * Функции:
 *  1) Пуш-напоминания: мини-приложение шлёт расписание на /api/reminders,
 *     планировщик отправляет сообщения в заданное локальное время пользователя.
 *  2) Оплата Премиума через Telegram Stars: /api/create-invoice создаёт счёт
 *     (currency XTR), webhook-поллинг подтверждает оплату и включает premium.
 *  3) /start — приветствие с кнопкой открытия мини-приложения.
 *
 * Переменные окружения:
 *   BOT_TOKEN      — токен от @BotFather (обязательно)
 *   PORT           — порт HTTP-сервера (по умолчанию 3000)
 *   APP_URL        — HTTPS-URL опубликованного index.html (для кнопки в /start)
 *   PREMIUM_PRICE  — цена в Stars (по умолчанию 99)
 *
 * Запуск:  BOT_TOKEN=123:abc APP_URL=https://you.github.io/app/index.html node bot.js
 * Сервер должен быть доступен по HTTPS (Render / Railway / VPS + Caddy и т.п.).
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.BOT_TOKEN || '';
const PORT = Number(process.env.PORT || 3000);
const PREMIUM_PRICE = Number(process.env.PREMIUM_PRICE || 99);
const APP_URL = process.env.APP_URL || '';
const DB_FILE = path.join(__dirname, 'data.json');

if (!TOKEN) console.error('WARNING: BOT_TOKEN is not set — payments and reminders will not work.');

/* ===== Хранилище (JSON-файл) ===== */
let db = { users: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (_) {}
let saveT = null;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    fs.writeFile(DB_FILE, JSON.stringify(db), () => {});
  }, 300);
}
function getUser(uid) {
  if (!db.users[uid]) db.users[uid] = { premium: false, reminders: [], tzOffset: 0, lastNotified: {} };
  return db.users[uid];
}

/* ===== Telegram Bot API ===== */
function tgApi(method, payload) {
  return new Promise((resolve) => {
    const data = JSON.stringify(payload || {});
    const req = https.request({
      host: 'api.telegram.org',
      path: '/bot' + TOKEN + '/' + method,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, (res) => {
      let b = ''; res.on('data', (c) => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.write(data); req.end();
  });
}

/* ===== Проверка initData от мини-приложения (HMAC-SHA256) ===== */
function checkInitData(initData) {
  try {
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');
    if (!hash) return null;
    p.delete('hash');
    const str = [...p.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => k + '=' + v)
      .join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
    if (calc !== hash) return null;
    const user = JSON.parse(p.get('user') || 'null');
    return user && user.id ? user : null;
  } catch (_) { return null; }
}

/* ===== HTTP API для мини-приложения ===== */
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}'); return;
  }
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    const send = (o, code) => {
      res.writeHead(code || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    let j; try { j = JSON.parse(body || '{}'); } catch (_) { j = {}; }
    const user = checkInitData(String(j.initData || ''));
    if (!user) { send({ error: 'unauthorized' }, 401); return; }
    const uid = String(user.id);
    const u = getUser(uid);

    if (req.url === '/api/premium-status') {
      send({ premium: !!u.premium });
    } else if (req.url === '/api/create-invoice') {
      const r = await tgApi('createInvoiceLink', {
        title: 'Habit Tracker Premium',
        description: 'Unlimited habits, no ads, extended stats.',
        payload: 'premium_' + uid,
        currency: 'XTR',
        prices: [{ label: 'Premium', amount: PREMIUM_PRICE }]
      });
      if (r && r.ok) send({ link: r.result });
      else { console.error('createInvoiceLink failed', r); send({ error: 'invoice' }, 500); }
    } else if (req.url === '/api/reminders') {
      u.reminders = Array.isArray(j.reminders) ? j.reminders.slice(0, 100) : [];
      u.tzOffset = Number(j.tzOffset) || 0;
      save();
      send({ ok: true });
    } else {
      send({ error: 'not found' }, 404);
    }
  });
});
server.listen(PORT, () => console.log('API listening on :' + PORT));

/* ===== Long polling: оплата Stars + /start ===== */
let offset = 0;
async function poll() {
  if (!TOKEN) return;
  const r = await tgApi('getUpdates', { timeout: 30, offset });
  if (r && r.ok) {
    for (const up of r.result) {
      offset = up.update_id + 1;
      if (up.pre_checkout_query) {
        await tgApi('answerPreCheckoutQuery', { pre_checkout_query_id: up.pre_checkout_query.id, ok: true });
      }
      const m = up.message;
      if (m) {
        if (m.successful_payment) {
          const uid = String(m.from.id);
          getUser(uid).premium = true;
          save();
          await tgApi('sendMessage', { chat_id: m.chat.id, text: '⭐ Премиум активирован! Откройте мини-приложение — лимит привычек снят навсегда.' });
        } else if (m.text && m.text.indexOf('/start') === 0) {
          const msg = { chat_id: m.chat.id, text: '👋 Привет! Отслеживай привычки в мини-приложении — жми кнопку ниже или кнопку меню.' };
          if (APP_URL) msg.reply_markup = { inline_keyboard: [[{ text: '📅 Открыть Habit Tracker', web_app: { url: APP_URL } }]] };
          await tgApi('sendMessage', msg);
        }
      }
    }
  }
  setImmediate(poll);
}
poll();

/* ===== Планировщик напоминаний (каждые 30 сек) ===== */
setInterval(async () => {
  if (!TOKEN) return;
  const now = Date.now();
  let dirty = false;
  for (const uid in db.users) {
    const u = db.users[uid];
    if (!u.reminders || !u.reminders.length) continue;
    // getTimezoneOffset(): UTC = local + offset => local = UTC - offset
    const local = new Date(now - (u.tzOffset || 0) * 60000);
    const hh = String(local.getUTCHours()).padStart(2, '0') + ':' + String(local.getUTCMinutes()).padStart(2, '0');
    const day = (local.getUTCDay() + 6) % 7; // 0 = Пн
    const dateKey = local.toISOString().slice(0, 10);
    for (const r of u.reminders) {
      if (!r.time || r.time !== hh) continue;
      if (!r.days || !r.days[day]) continue;
      const k = dateKey + '_' + r.id;
      if (u.lastNotified[k]) continue;
      u.lastNotified[k] = true;
      dirty = true;
      await tgApi('sendMessage', { chat_id: uid, text: '⏰ ' + (r.emoji || '') + ' ' + (r.name || 'Habit') + ' — время привычки!' });
    }
    if (Object.keys(u.lastNotified).length > 400) { u.lastNotified = {}; dirty = true; }
  }
  if (dirty) save();
}, 30000);
