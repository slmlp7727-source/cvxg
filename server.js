const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const DatabaseSync = require('node:sqlite').DatabaseSync;
require('dotenv').config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const MAX_BODY_BYTES = '32kb';

if (process.env.NODE_ENV === 'production' && !BOT_TOKEN) {
  throw new Error('BOT_TOKEN is required in production');
}

app.disable('x-powered-by');
app.use(cors({ origin: process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map(value => value.trim()).filter(Boolean) : true }));
app.use(express.json({ limit: MAX_BODY_BYTES }));

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'playerok.sqlite'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, first_name TEXT NOT NULL, username TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deals (
    id TEXT PRIMARY KEY, buyer_id TEXT NOT NULL REFERENCES users(id), seller_id TEXT REFERENCES users(id),
    invite_hash TEXT UNIQUE, title TEXT NOT NULL, price REAL NOT NULL, seller_contact TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL, terms TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
    step INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deal_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    actor_id TEXT, actor_name TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT, deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users(id), target_id TEXT NOT NULL REFERENCES users(id),
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), text TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
    UNIQUE(deal_id, author_id)
  );
  CREATE INDEX IF NOT EXISTS idx_deals_buyer ON deals(buyer_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_deals_seller ON deals(seller_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_events_deal ON deal_events(deal_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_deal ON messages(deal_id, id ASC);
`);

try { db.exec('ALTER TABLE deals ADD COLUMN invited_seller_id TEXT REFERENCES users(id)'); } catch (error) {
  if (!String(error.message).includes('duplicate column name')) throw error;
}

const getUser = db.prepare('SELECT id, first_name, username, created_at FROM users WHERE id = ?');
const findUserByUsername = db.prepare('SELECT id, first_name, username, created_at FROM users WHERE lower(username) = lower(?) LIMIT 1');
const upsertUser = db.prepare(`INSERT INTO users (id, first_name, username, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET first_name=excluded.first_name, username=excluded.username`);
const getDeal = db.prepare('SELECT * FROM deals WHERE id = ?');
const dealMembers = db.prepare('SELECT id FROM deals WHERE buyer_id = ? OR seller_id = ? ORDER BY updated_at DESC');
const getEvents = db.prepare('SELECT actor_name AS actor, text, created_at AS time FROM deal_events WHERE deal_id = ? ORDER BY id DESC LIMIT 300');
const getMessages = db.prepare(`SELECT m.id, m.sender_id, u.first_name AS sender_name, m.text, m.created_at AS time
  FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.deal_id = ? ORDER BY m.id ASC LIMIT 500`);
const getReviewsForUser = db.prepare(`SELECT r.id, r.rating, r.text, r.created_at AS time, r.deal_id,
  u.id AS author_id, u.first_name AS author_name, u.username AS author_username
  FROM reviews r JOIN users u ON u.id = r.author_id WHERE r.target_id = ? ORDER BY r.id DESC LIMIT 50`);
const reviewStatsForUser = db.prepare(`SELECT COUNT(*) AS count, ROUND(AVG(rating), 1) AS average FROM reviews WHERE target_id = ?`);
const existingReview = db.prepare('SELECT id FROM reviews WHERE deal_id = ? AND author_id = ?');
const addReview = db.prepare('INSERT INTO reviews (deal_id, author_id, target_id, rating, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
const addEvent = db.prepare('INSERT INTO deal_events (deal_id, actor_id, actor_name, text, created_at) VALUES (?, ?, ?, ?, ?)');
function profileForUser(userId) {
  const user = getUser.get(userId);
  if (!user) return null;
  const totals = db.prepare(`SELECT
    COUNT(*) AS total,
    SUM(CASE WHEN step = 4 THEN 1 ELSE 0 END) AS completed,
    SUM(CASE WHEN step < 4 THEN 1 ELSE 0 END) AS active
    FROM deals WHERE buyer_id = ? OR seller_id = ?`).get(userId, userId);
  const reviewStats = reviewStatsForUser.get(userId);
  return {
    id: user.id,
    firstName: user.first_name,
    username: user.username,
    joinedAt: user.created_at,
    totalDeals: Number(totals?.total || 0),
    completedDeals: Number(totals?.completed || 0),
    activeDeals: Number(totals?.active || 0),
    rating: reviewStats?.average == null ? null : Number(reviewStats.average),
    reviewCount: Number(reviewStats?.count || 0),
    reviews: getReviewsForUser.all(userId)
  };
}
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
const statuses = ['Ожидает продавца', 'Продавец принял условия', 'Ожидает передачи товара', 'Ожидает подтверждения покупателя', 'Завершена', 'Отменена'];

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== 'string' || !initData || initData.length > 8192) return null;
  const params = new URLSearchParams(initData);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return null;
  const receivedHash = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash) || !Number.isFinite(authDate)) return null;
  const now = Math.floor(Date.now() / 1000);
  const maxAge = Number(process.env.INIT_DATA_MAX_AGE_SECONDS || 600);
  if (authDate > now + 60 || now - authDate > maxAge) return null;
  params.delete('hash');
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const expected = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  const actual = Buffer.from(receivedHash, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  let user;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { return null; }
  if (!user || typeof user.id !== 'number' || !Number.isSafeInteger(user.id) || user.id <= 0) return null;
  return { id: String(user.id), first_name: String(user.first_name || 'Пользователь').slice(0, 100), username: user.username ? String(user.username).slice(0, 100) : null };
}

function auth(req, res, next) {
  const initData = req.get('X-Telegram-Init-Data');
  const user = verifyTelegramInitData(initData);
  if (!user) return res.status(401).json({ error: 'Откройте приложение через Telegram' });
  upsertUser.run(user.id, user.first_name, user.username, new Date().toISOString());
  req.user = user;
  next();
}
function fail(res, status, message) { return res.status(status).json({ error: message }); }
function cleanText(value, max, required = false) {
  if (typeof value !== 'string') return required ? null : '';
  const result = value.trim();
  return result.length <= max && (!required || result.length > 0) ? result : null;
}
function participant(deal, userId) { return deal && (deal.buyer_id === userId || deal.seller_id === userId); }
function serializeDeal(row, includeDetails = false) {
  if (!row) return null;
  const buyer = getUser.get(row.buyer_id);
  const seller = row.seller_id ? getUser.get(row.seller_id) : null;
  const result = {
    id: row.id, buyerId: row.buyer_id, sellerId: row.seller_id,
    title: row.title, price: row.price, seller: row.seller_contact, category: row.category,
    terms: row.terms, status: row.status, step: row.step,
    buyerName: buyer?.first_name || 'Покупатель', sellerName: seller?.first_name || row.seller_contact || 'Продавец',
    createdAt: row.created_at, updatedAt: row.updated_at
  };
  if (includeDetails) {
    result.events = getEvents.all(row.id);
    result.messages = getMessages.all(row.id);
    const sellerProfile = row.seller_id ? profileForUser(row.seller_id) : null;
    result.sellerProfile = sellerProfile ? { ...sellerProfile, reviews: undefined } : null;
  }
  return result;
}
function inviteLink(req, inviteToken) {
  const base = process.env.MINI_APP_URL || `${req.protocol}://${req.get('host')}/telegram-miniapp-advanced.html`;
  return `${base.split('#')[0]}#invite=${encodeURIComponent(inviteToken)}`;
}
function miniAppLink(req, fragment = '') {
  const base = process.env.MINI_APP_URL || `${req.protocol}://${req.get('host')}/telegram-miniapp-advanced.html`;
  return `${base.split('#')[0]}${fragment ? `#${fragment}` : ''}`;
}
function normalizeTelegramUsername(value) {
  if (typeof value !== 'string') return null;
  const username = value.trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{5,32}$/.test(username) ? username : null;
}
async function sendTelegramMessage(chatId, text, replyMarkup = null) {
  if (!BOT_TOKEN) throw new Error('Telegram bot is not configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const payload = { chat_id: chatId, text };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const response = await fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) throw new Error(result?.description || `Telegram API HTTP ${response.status}`);
  } finally { clearTimeout(timer); }
}

app.get('/api/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString(), payments: false }));
app.post('/api/bot/register', (req, res) => {
  const supplied = req.get('X-Bot-Token') || '';
  const expected = Buffer.from(BOT_TOKEN);
  const actual = Buffer.from(supplied);
  if (!BOT_TOKEN || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return fail(res, 401, 'Unauthorized');
  const user = req.body;
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) return fail(res, 400, 'Invalid Telegram user');
  const firstName = cleanText(String(user.first_name || ''), 100, true);
  const username = user.username ? normalizeTelegramUsername(String(user.username)) : null;
  if (!firstName || (user.username && !username)) return fail(res, 400, 'Invalid Telegram user');
  upsertUser.run(String(user.id), firstName, username, new Date().toISOString());
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => res.json({ user: req.user, profile: profileForUser(req.user.id) }));
app.get('/api/users/:id/profile', auth, (req, res) => {
  const profile = profileForUser(String(req.params.id).slice(0, 100));
  if (!profile) return fail(res, 404, 'Профиль не найден');
  res.json({ profile });
});
app.post('/api/deals/:id/reviews', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!participant(row, req.user.id)) return fail(res, row ? 403 : 404, row ? 'Оставить отзыв могут только участники сделки' : 'Сделка не найдена');
  if (row.step !== 4) return fail(res, 409, 'Отзыв можно оставить только после завершения сделки');
  const targetId = row.buyer_id === req.user.id ? row.seller_id : row.buyer_id;
  if (!targetId) return fail(res, 409, 'У сделки нет второго участника');
  if (existingReview.get(row.id, req.user.id)) return fail(res, 409, 'Вы уже оставили отзыв по этой сделке');
  const rating = Number(req.body.rating);
  const text = cleanText(req.body.text, 1000) ?? '';
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || text === null) return fail(res, 400, 'Укажите оценку от 1 до 5 и текст не длиннее 1000 символов');
  const now = new Date().toISOString();
  try {
    transaction(() => {
      addReview.run(row.id, req.user.id, targetId, rating, text, now);
      addEvent.run(row.id, req.user.id, req.user.first_name, 'Участник оставил отзыв', now);
    });
  } catch (error) {
    if (String(error.message).includes('UNIQUE constraint')) return fail(res, 409, 'Вы уже оставили отзыв по этой сделке');
    throw error;
  }
  res.status(201).json({ profile: profileForUser(targetId) });
});

app.get('/api/deals', auth, (req, res) => {
  const rows = dealMembers.all(req.user.id, req.user.id).map(({ id }) => getDeal.get(id)).filter(Boolean);
  const query = cleanText(String(req.query.q || ''), 120) || '';
  const status = cleanText(String(req.query.status || ''), 40) || '';
  const deals = rows.map(row => {
    const deal = serializeDeal(row);
    deal.hasReviewed = Boolean(existingReview.get(row.id, req.user.id));
    return deal;
  }).filter(deal => (!status || (status === 'done' ? deal.step === 4 : status === 'cancelled' ? deal.step === 5 : status === 'active' ? deal.step < 4 : deal.status === status)) && (!query || [deal.title, deal.seller, deal.category, deal.terms, deal.status, deal.id].join(' ').toLocaleLowerCase('ru').includes(query.toLocaleLowerCase('ru'))));
  res.json({ deals });
});

app.post('/api/deals', auth, async (req, res) => {
  const title = cleanText(req.body.title, 160, true);
  const price = Number(req.body.price);
  const sellerContact = cleanText(req.body.seller, 120) ?? '';
  const username = normalizeTelegramUsername(sellerContact);
  const category = cleanText(req.body.category, 80, true);
  const terms = cleanText(req.body.terms, 4000) ?? '';
  if (!title || !category || !Number.isFinite(price) || price <= 0 || price > 100000000) return fail(res, 400, 'Проверьте название, категорию и цену');
  if (!username) return fail(res, 400, 'Укажите корректный Telegram username продавца (например, @username)');
  const seller = findUserByUsername.get(username);
  if (!seller) return fail(res, 400, 'Продавец не найден. Попросите его открыть бота и нажать /start, затем повторите создание сделки');
  if (seller.id === req.user.id) return fail(res, 400, 'Нельзя пригласить себя в свою сделку');
  const id = crypto.randomUUID();
  const inviteToken = crypto.randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  const inviteHash = crypto.createHash('sha256').update(inviteToken).digest('hex');
  try {
    transaction(() => {
      db.prepare(`INSERT INTO deals (id,buyer_id,seller_id,invited_seller_id,invite_hash,title,price,seller_contact,category,terms,status,step,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?)`).run(id, req.user.id, null, seller.id, inviteHash, title, price, `@${seller.username}`, category, terms, statuses[0], now, now);
      addEvent.run(id, req.user.id, req.user.first_name, 'Сделка создана; продавцу отправлено приглашение', now);
    });
  } catch (error) {
    console.error('Create deal transaction failed:', error.message);
    return fail(res, 500, 'Не удалось создать сделку');
  }
  try {
    const miniAppUrl = miniAppLink(req, `invite=${encodeURIComponent(inviteToken)}`);
    await sendTelegramMessage(
      seller.id,
      `Вас пригласили в сделку Playerok.\n\nТовар: ${title}\nСумма по условиям: ${new Intl.NumberFormat('ru-RU').format(price)} ₽\nСоздатель: ${req.user.first_name}\n\nНажмите «Принять сделку», если согласны с условиями.`,
      { inline_keyboard: [
        [{ text: 'Принять сделку', callback_data: `accept:${id}` }],
        [{ text: 'Открыть Mini App', web_app: { url: miniAppUrl } }]
      ] }
    );
  } catch (error) {
    console.error('Telegram seller invite failed:', error.message);
    db.prepare('DELETE FROM deals WHERE id=?').run(id);
    return fail(res, 502, 'Не удалось доставить приглашение продавцу. Сделка не создана; попросите продавца проверить, что бот не заблокирован, и повторите попытку');
  }
  res.status(201).json({ deal: serializeDeal(getDeal.get(id), true) });
});

app.post('/api/deals/:id/invite', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!row) return fail(res, 404, 'Сделка не найдена');
  if (row.buyer_id !== req.user.id) return fail(res, 403, 'Приглашение может получить только создатель сделки');
  if (row.seller_id || row.step !== 0 || !row.invite_hash) return fail(res, 409, 'Продавец уже присоединился или приглашение больше не действует');
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const now = new Date().toISOString();
  const result = db.prepare('UPDATE deals SET invite_hash=?, updated_at=? WHERE id=? AND buyer_id=? AND seller_id IS NULL AND invited_seller_id=? AND step=0').run(hash, now, row.id, req.user.id, row.invited_seller_id);
  if (!result.changes) return fail(res, 409, 'Не удалось обновить приглашение');
  res.json({ inviteUrl: inviteLink(req, token) });
});

app.post('/api/bot/deals/:id/accept', (req, res) => {
  const supplied = Buffer.from(req.get('X-Bot-Token') || '');
  const expected = Buffer.from(BOT_TOKEN);
  if (!BOT_TOKEN || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return fail(res, 401, 'Unauthorized');
  const telegramId = req.body?.telegramId;
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0) return fail(res, 400, 'Invalid Telegram user');
  const userId = String(telegramId);
  const row = getDeal.get(req.params.id);
  if (!row) return fail(res, 404, 'Сделка не найдена');
  if (row.invited_seller_id !== userId) return fail(res, 403, 'Это приглашение предназначено другому продавцу');
  if (row.seller_id === userId) return fail(res, 409, 'Вы уже приняли эту сделку');
  if (row.seller_id || row.step !== 0 || !row.invite_hash) return fail(res, 409, 'Приглашение больше не действует');
  const seller = getUser.get(userId);
  if (!seller) return fail(res, 404, 'Сначала нажмите /start у бота');
  const now = new Date().toISOString();
  try {
    transaction(() => {
      const changed = db.prepare('UPDATE deals SET seller_id=?, invited_seller_id=NULL, invite_hash=NULL, status=?, step=1, updated_at=? WHERE id=? AND seller_id IS NULL AND invited_seller_id=? AND step=0 AND invite_hash IS NOT NULL').run(userId, statuses[1], now, row.id, userId);
      if (!changed.changes) throw new Error('invite-used');
      addEvent.run(row.id, userId, seller.first_name, 'Продавец присоединился и принял условия', now);
      db.prepare('INSERT INTO messages (deal_id,sender_id,text,created_at) VALUES (?,?,?,?)').run(row.id, userId, 'Я присоединился к сделке и принимаю указанные условия.', now);
    });
  } catch { return fail(res, 409, 'Сделка уже принята или приглашение больше не действует'); }
  res.json({ ok: true, deal: serializeDeal(getDeal.get(row.id)) });
});

app.post('/api/invites/accept', auth, (req, res) => {
  const token = cleanText(req.body.token, 128, true);
  if (!token) return fail(res, 400, 'Приглашение некорректно');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const row = db.prepare('SELECT * FROM deals WHERE invite_hash = ?').get(hash);
  if (!row) return fail(res, 404, 'Приглашение недействительно или уже использовано');
  if (row.seller_id && row.seller_id !== req.user.id) return fail(res, 403, 'Это приглашение предназначено другому продавцу');
  if (!row.invited_seller_id || row.invited_seller_id !== req.user.id) return fail(res, 403, 'Это приглашение предназначено другому продавцу');
  if (row.seller_id === req.user.id) return fail(res, 409, 'Вы уже присоединились к сделке');
  if (!row.invited_seller_id || row.invited_seller_id !== req.user.id) return fail(res, 403, 'Это приглашение предназначено другому продавцу');
  if (row.seller_id === req.user.id) return fail(res, 409, 'Вы уже присоединились к сделке');
  const now = new Date().toISOString();
  const join = () => {
    const result = db.prepare('UPDATE deals SET seller_id=?, invited_seller_id=NULL, invite_hash=NULL, status=?, step=1, updated_at=? WHERE id=? AND invite_hash=? AND seller_id IS NULL AND invited_seller_id=?').run(req.user.id, statuses[1], now, row.id, hash, req.user.id);
    if (!result.changes) throw new Error('invite-used');
    addEvent.run(row.id, req.user.id, req.user.first_name, 'Продавец присоединился и принял условия', now);
    db.prepare('INSERT INTO messages (deal_id,sender_id,text,created_at) VALUES (?,?,?,?)').run(row.id, req.user.id, 'Я присоединился к сделке и принимаю указанные условия.', now);
  };
  try { transaction(join); } catch { return fail(res, 409, 'Приглашение уже использовано'); }
  res.json({ deal: serializeDeal(getDeal.get(row.id), true) });
});

app.get('/api/deals/:id', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!participant(row, req.user.id)) return fail(res, row ? 403 : 404, row ? 'Нет доступа к этой сделке' : 'Сделка не найдена');
  res.json({ deal: serializeDeal(row, true) });
});

app.post('/api/deals/:id/status', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!participant(row, req.user.id)) return fail(res, row ? 403 : 404, row ? 'Нет доступа к этой сделке' : 'Сделка не найдена');
  const action = req.body.action;
  const transitions = {
    start_delivery: { from: 1, to: 2, role: 'seller', text: 'Продавец отметил начало передачи товара' },
    mark_delivered: { from: 2, to: 3, role: 'seller', text: 'Продавец отметил передачу товара' },
    confirm_received: { from: 3, to: 4, role: 'buyer', text: 'Покупатель подтвердил получение товара' },
    cancel: { from: [0,1,2,3], to: 5, role: 'either', text: 'Сделка отменена участником' }
  };
  const transition = transitions[action];
  if (!transition) return fail(res, 400, 'Неизвестное действие');
  const expectedRoleId = transition.role === 'buyer' ? row.buyer_id : transition.role === 'seller' ? row.seller_id : null;
  if (expectedRoleId && expectedRoleId !== req.user.id) return fail(res, 403, 'Это действие доступно другой стороне сделки');
  const from = Array.isArray(transition.from) ? transition.from.includes(row.step) : row.step === transition.from;
  if (!from) return fail(res, 409, 'Этап сделки уже изменился или действие недоступно');
  const now = new Date().toISOString();
  const update = () => {
    const result = db.prepare('UPDATE deals SET status=?, step=?, updated_at=? WHERE id=? AND step=?').run(statuses[transition.to], transition.to, now, row.id, row.step);
    if (!result.changes) throw new Error('stale');
    addEvent.run(row.id, req.user.id, req.user.first_name, transition.text, now);
  };
  try { transaction(update); } catch { return fail(res, 409, 'Этап сделки уже изменился; обновите страницу'); }
  res.json({ deal: serializeDeal(getDeal.get(row.id), true) });
});

app.get('/api/deals/:id/messages', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!participant(row, req.user.id)) return fail(res, row ? 403 : 404, row ? 'Нет доступа к этой сделке' : 'Сделка не найдена');
  res.json({ messages: getMessages.all(row.id) });
});
app.post('/api/deals/:id/messages', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!participant(row, req.user.id)) return fail(res, row ? 403 : 404, row ? 'Нет доступа к этой сделке' : 'Сделка не найдена');
  if (row.step >= 4) return fail(res, 409, 'В завершённой или отменённой сделке чат доступен только для чтения');
  const text = cleanText(req.body.text, 2000, true);
  if (!text) return fail(res, 400, 'Сообщение пустое или слишком длинное');
  const now = new Date().toISOString();
  const send = () => {
    const result = db.prepare('INSERT INTO messages (deal_id,sender_id,text,created_at) VALUES (?,?,?,?)').run(row.id, req.user.id, text, now);
    addEvent.run(row.id, req.user.id, req.user.first_name, 'Новое сообщение в чате', now);
    db.prepare('UPDATE deals SET updated_at=? WHERE id=?').run(now, row.id);
    return result.lastInsertRowid;
  };
  const messageId = transaction(send);
  res.status(201).json({ message: getMessages.all(row.id).find(message => message.id === messageId) });
});

app.use(express.static(__dirname, { index: false, dotfiles: 'ignore' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error('Request error:', err.message);
  res.status(err.status || 500).json({ error: err.status === 413 ? 'Запрос слишком большой' : 'Внутренняя ошибка сервера' });
});

app.listen(PORT, () => console.log(`Playerok API listening on port ${PORT}; money operations disabled`));
