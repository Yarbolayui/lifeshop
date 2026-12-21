// 資料庫：SQLite（單一檔案 data/shop.db），第一次啟動自動建表並放入範例資料
const path = require('path');
const fs = require('fs');
// 使用 Node.js 內建的 SQLite（node:sqlite），不需要另外編譯任何套件
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'shop.db');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
// 交易：db.transaction(fn)() → 全部成功才寫入，出錯就整筆還原
db.transaction = fn => (...args) => {
  db.exec('BEGIN');
  try { const r = fn(...args); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};

db.exec(`
CREATE TABLE IF NOT EXISTS categories(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id),
  price INTEGER NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0,
  specs TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  sold INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_user_id TEXT UNIQUE,
  display_name TEXT,
  picture TEXT,
  name TEXT, phone TEXT,
  store_id TEXT, store_name TEXT, store_addr TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  name TEXT NOT NULL, phone TEXT NOT NULL,
  store_id TEXT, store_name TEXT NOT NULL, store_addr TEXT,
  items TEXT NOT NULL,
  subtotal INTEGER NOT NULL, ship_fee INTEGER NOT NULL, total INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  tracking_no TEXT NOT NULL DEFAULT '',
  logistics_id TEXT NOT NULL DEFAULT '',
  logistics_code TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE TABLE IF NOT EXISTS order_logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id),
  at INTEGER NOT NULL,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS notices(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS line_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,
  ok INTEGER NOT NULL,
  error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// 舊資料庫升級：補上付款與配送欄位
for (const sql of [
  "ALTER TABLE orders ADD COLUMN delivery TEXT NOT NULL DEFAULT 'cvs'",
  "ALTER TABLE orders ADD COLUMN payment TEXT NOT NULL DEFAULT 'cod'",
  "ALTER TABLE orders ADD COLUMN pay_status TEXT NOT NULL DEFAULT '取貨付款'",
  "ALTER TABLE orders ADD COLUMN pay_ref TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN address TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN meet TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE users ADD COLUMN address TEXT",
]) { try { db.exec(sql); } catch { /* 欄位已存在 */ } }

const DEFAULTS = {
  shop: { name: '小日子生活舖', tagline: '好用的生活小物，一次買齊', sub: '廚房、清潔、收納，挑好就送到 7-11', shipFee: 70, freeShipOver: 0, cutoff: '17:00' },
  announcement: { on: true, title: '購物說明', body: '歡迎光臨！\n\n運費：全站 7-11 取貨付款，運費 70 元。\n出貨時間：平日 17:00 前下單當日出貨，假日不出貨。\n售後：收到商品 7 天內如有瑕疵，請拍照聯絡我們辦理退換。' },
  marquee: { on: true, text: '新品上架中，歡迎選購', speed: '中' },
  line: { on: true, events: { order: true, ship: true, stock: true, arrive: true, pay: true }, lowStock: 5, remindAt: '15:00' },
  // 配送方式（各自的運費、可用的付款方式）與匯款帳戶
  pay: {
    cvs: { on: true, fee: 70, cod: true, transfer: true },
    home: { on: false, fee: 120, cod: true, transfer: true },
    meet: { on: false, cash: true, transfer: true, places: '台北車站 東三門\n板橋車站 北一門', note: '面交時間請於備註填寫，我們會再跟你確認' },
    bank: { code: '', name: '', account: '', holder: '' },
    transferDays: 3,
  },
};

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  const base = DEFAULTS[key] || {};
  if (!row) return structuredClone(base);
  try { return { ...base, ...JSON.parse(row.value) }; } catch { return structuredClone(base); }
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

function seedIfEmpty() {
  const n = db.prepare('SELECT COUNT(*) c FROM categories').get().c;
  if (n) return;
  const cats = ['廚房', '浴室清潔', '收納', '居家'];
  const insC = db.prepare('INSERT INTO categories(name,sort) VALUES(?,?)');
  cats.forEach((c, i) => insC.run(c, i));
  const cid = name => db.prepare('SELECT id FROM categories WHERE name=?').get(name).id;
  const insP = db.prepare('INSERT INTO products(name,category_id,price,stock,specs,image,sold,active,sort,created_at) VALUES(?,?,?,?,?,?,?,1,?,?)');
  [
    ['竹纖維洗碗布 5入', '廚房', 129, 42, '原色,灰色,粉色'],
    ['矽膠萬用保鮮蓋 6件組', '廚房', 249, 18, '綠色,藍色'],
    ['天然橄欖手工皂', '浴室清潔', 89, 60, '薰衣草,茶樹,無香'],
    ['防滑植絨衣架 10入', '收納', 199, 7, '黑色,奶茶色'],
    ['可折疊棉麻收納籃', '收納', 299, 25, '小,中,大'],
    ['濾水壺替換濾芯 3入', '居家', 399, 33, '標準款'],
  ].forEach(([name, c, price, stock, specs], i) => insP.run(name, cid(c), price, stock, specs, '', 0, i, Date.now()));
}
seedIfEmpty();

module.exports = { db, getSetting, setSetting };
