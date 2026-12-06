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
  CREATE INDEX IF NOT EXISTS idx_deals_buyer ON deals(buyer_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_deals_seller ON deals(seller_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_events_deal ON deal_events(deal_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_deal ON messages(deal_id, id ASC);
`);

const getUser = db.prepare('SELECT id, first_name, username FROM users WHERE id = ?');
const upsertUser = db.prepare(`INSERT INTO users (id, first_name, username, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET first_name=excluded.first_name, username=excluded.username`);
const getDeal = db.prepare('SELECT * FROM deals WHERE id = ?');
const dealMembers = db.prepare('SELECT id FROM deals WHERE buyer_id = ? OR seller_id = ? ORDER BY updated_at DESC');
const getEvents = db.prepare('SELECT actor_name AS actor, text, created_at AS time FROM deal_events WHERE deal_id = ? ORDER BY id DESC LIMIT 300');
const getMessages = db.prepare(`SELECT m.id, m.sender_id, u.first_name AS sender_name, m.text, m.created_at AS time
  FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.deal_id = ? ORDER BY m.id ASC LIMIT 500`);
const addEvent = db.prepare('INSERT INTO deal_events (deal_id, actor_id, actor_name, text, created_at) VALUES (?, ?, ?, ?, ?)');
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
  if (includeDetails) { result.events = getEvents.all(row.id); result.messages = getMessages.all(row.id); }
  return result;
}
function inviteLink(req, inviteToken) {
  const base = process.env.MINI_APP_URL || `${req.protocol}://${req.get('host')}/telegram-miniapp-advanced.html`;
  return `${base.split('#')[0]}#invite=${encodeURIComponent(inviteToken)}`;
}

app.get('/api/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString(), payments: false }));
app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));

app.get('/api/deals', auth, (req, res) => {
  const rows = dealMembers.all(req.user.id, req.user.id).map(({ id }) => getDeal.get(id)).filter(Boolean);
  const query = cleanText(String(req.query.q || ''), 120) || '';
  const status = cleanText(String(req.query.status || ''), 40) || '';
  const deals = rows.map(row => serializeDeal(row)).filter(deal => (!status || (status === 'done' ? deal.step === 4 : status === 'cancelled' ? deal.step === 5 : status === 'active' ? deal.step < 4 : deal.status === status)) && (!query || [deal.title, deal.seller, deal.category, deal.terms, deal.status, deal.id].join(' ').toLocaleLowerCase('ru').includes(query.toLocaleLowerCase('ru'))));
  res.json({ deals });
});

app.post('/api/deals', auth, (req, res) => {
  const title = cleanText(req.body.title, 160, true);
  const price = Number(req.body.price);
  const sellerContact = cleanText(req.body.seller, 120) ?? '';
  const category = cleanText(req.body.category, 80, true);
  const terms = cleanText(req.body.terms, 4000) ?? '';
  if (!title || !category || !Number.isFinite(price) || price <= 0 || price > 100000000) return fail(res, 400, 'Проверьте название, категорию и цену');
  const id = crypto.randomUUID();
  const inviteToken = crypto.randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  const inviteHash = crypto.createHash('sha256').update(inviteToken).digest('hex');
  try {
    transaction(() => {
      const result = db.prepare(`INSERT INTO deals (id,buyer_id,invite_hash,title,price,seller_contact,category,terms,status,step,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,0,?,?)`).run(id, req.user.id, inviteHash, title, price, sellerContact, category, terms, statuses[0], now, now);
      addEvent.run(id, req.user.id, req.user.first_name, 'Сделка создана', now);
      return result.lastInsertRowid;
    });
  } catch (error) {
    console.error('Create deal transaction failed:', error.message);
    return fail(res, 500, 'Не удалось создать сделку');
  }
  res.status(201).json({ deal: serializeDeal(getDeal.get(id), true), inviteUrl: inviteLink(req, inviteToken) });
});

app.post('/api/deals/:id/invite', auth, (req, res) => {
  const row = getDeal.get(req.params.id);
  if (!row) return fail(res, 404, 'Сделка не найдена');
  if (row.buyer_id !== req.user.id) return fail(res, 403, 'Приглашение может получить только создатель сделки');
  if (row.seller_id || row.step !== 0 || !row.invite_hash) return fail(res, 409, 'Продавец уже присоединился или приглашение больше не действует');
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const now = new Date().toISOString();
  const result = db.prepare('UPDATE deals SET invite_hash=?, updated_at=? WHERE id=? AND buyer_id=? AND seller_id IS NULL AND step=0').run(hash, now, row.id, req.user.id);
  if (!result.changes) return fail(res, 409, 'Не удалось обновить приглашение');
  res.json({ inviteUrl: inviteLink(req, token) });
});

app.post('/api/invites/accept', auth, (req, res) => {
  const token = cleanText(req.body.token, 128, true);
  if (!token) return fail(res, 400, 'Приглашение некорректно');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const row = db.prepare('SELECT * FROM deals WHERE invite_hash = ?').get(hash);
  if (!row) return fail(res, 404, 'Приглашение недействительно или уже использовано');
  if (row.buyer_id === req.user.id) return fail(res, 400, 'Нельзя принять своё приглашение');
  if (row.seller_id) return fail(res, 409, 'К сделке уже присоединился продавец');
  const now = new Date().toISOString();
  const join = () => {
    const result = db.prepare('UPDATE deals SET seller_id=?, invite_hash=NULL, status=?, step=1, updated_at=? WHERE id=? AND invite_hash=? AND seller_id IS NULL').run(req.user.id, statuses[1], now, row.id, hash);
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
