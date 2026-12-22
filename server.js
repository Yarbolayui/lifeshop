require('dotenv').config();
// 內建 SQLite 會印一行「實驗性功能」提醒，不影響運作，這裡把它關掉
const _emit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : _emit.call(process, w, ...a));
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const multer = require('multer');
const { db, getSetting, setSetting } = require('./lib/db');
const line = require('./lib/line');
const lg = require('./lib/logistics');

const PORT = +process.env.PORT || 3000;
const TZ = 'Asia/Taipei';
const app = express();
app.set('trust proxy', 1);

if (!process.env.SESSION_SECRET) {
  // 沒設定就用隨機金鑰，避免用到公開的預設值（缺點：重啟後所有人要重新登入）
  process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('⚠ 尚未設定 SESSION_SECRET，暫時使用隨機金鑰。請在環境變數設定一組長的隨機字串');
}
if (process.env.RENDER && !process.env.DB_FILE) console.warn('⚠ 資料庫沒有放在永久磁碟上（未設定 DB_FILE），重新部署後訂單和商品會消失！');
if (!process.env.ADMIN_PASSWORD) console.warn('⚠ 尚未設定 ADMIN_PASSWORD，後台無法登入');

let agentSys = null; // 代理系統（下方啟用）
// LINE webhook 需要原始 body 驗證簽章，要放在 json parser 之前
app.post('/webhook/line', express.raw({ type: '*/*' }), (req, res) => {
  if (!line.verifyWebhook(req.body, req.get('x-line-signature'))) return res.sendStatus(401);
  try {
    const body = JSON.parse(req.body.toString('utf8'));
    for (const ev of body.events || []) {
      if (agentSys && agentSys.handleLineEvent(ev)) continue; // 代理綁定 LINE
      const s = ev.source || {};
      const id = s.groupId || s.roomId || s.userId;
      if (id) console.log(`[LINE webhook] ${s.type} id=${id}  ← 可以把這個 id 填進 LINE_PUSH_TO`);
    }
  } catch {}
  res.sendStatus(200);
});

app.get('/healthz', (req, res) => res.type('text').send('ok'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieSession({
  name: 'ls', keys: [process.env.SESSION_SECRET],
  maxAge: 30 * 864e5, sameSite: 'lax', httpOnly: true,
  secure: (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || '').startsWith('https://'),
}));

// ---------- 工具 ----------
const now = () => Date.now();
const money = n => '$' + Math.round(n).toLocaleString('zh-TW');
const tpe = (t = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(t).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, wd: p.weekday, ymd: `${p.year.slice(2)}${p.month}${p.day}` };
};
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const int = v => Number.isFinite(+v) ? Math.round(+v) : NaN;

function log(orderId, status, note = '') {
  db.prepare('INSERT INTO order_logs(order_id,at,status,note) VALUES(?,?,?,?)').run(orderId, now(), status, note);
}
function notify(kind, text, lineText) {
  db.prepare('INSERT INTO notices(at,kind,text) VALUES(?,?,?)').run(now(), kind, text);
  const cfg = getSetting('line');
  if (cfg.on && cfg.events[kind]) line.push(lineText || text).catch(e => console.error('LINE 推播失敗', e));
}
function setStatus(o, status, note, extra = {}) {
  const sets = Object.keys(extra).map(k => `${k}=@${k}`).join(',');
  db.prepare(`UPDATE orders SET status=@status,updated_at=@t${sets ? ',' + sets : ''} WHERE id=@id`).run({ status, t: now(), id: o.id, ...extra });
  log(o.id, status, note);
  if (['已取貨', '已送達', '已完成'].includes(status) && o.payment !== 'transfer') db.prepare("UPDATE orders SET pay_status='已付款' WHERE id=?").run(o.id);
  if (status === '已到店') notify('arrive', `${o.id} 已到 ${o.store_name}`, `【已到店】${o.id}\n${o.name} 的包裹已到 ${o.store_name}\n取貨付款 ${money(o.total)}`);
  if (status === '已取貨') notify('arrive', `${o.id} 買家已取貨，貨款 ${money(o.total)}`);
  if (status === '已送達') notify('arrive', `${o.id} 宅配已送達 ${o.name}`);
  if (status === '未取貨') notify('arrive', `${o.id} 買家逾期未取貨，包裹將退回`, `【未取貨】${o.id} ${o.name}\n逾期未取，包裹將退回`);
}
const productRow = p => p && ({ ...p, specs: p.specs ? p.specs.split(',') : [], active: !!p.active });

// ---------- 圖片上傳 ----------
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, f, cb) => cb(null, crypto.randomBytes(10).toString('hex') + ({ 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[f.mimetype] || '.jpg')),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, f, cb) => cb(null, /^image\/(jpeg|png|webp|gif)$/.test(f.mimetype)),
});
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d' }));
// 網站首頁：預設顯示總部指定的商店頁（代理系統模式）；MAIN_STORE=1 時改回原本的主商店首頁
app.get(['/', '/index.html'], (req, res, next) => {
  if (process.env.MAIN_STORE === '1') return next();
  const slug = getSetting('home_link').slug;
  const ok = slug && db.prepare('SELECT 1 FROM agent_links l JOIN agents a ON a.id=l.agent_id WHERE l.slug=? AND l.active=1 AND a.active=1').get(slug);
  if (ok) return res.sendFile(path.join(__dirname, 'public', 'link.html'));
  res.redirect('/agent');
});
app.get('/api/home', (req, res) => res.json({ slug: getSetting('home_link').slug || '' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], index: false }));

// ======================================================================
// 買家登入（LINE Login）
// ======================================================================
const DEV_LOGIN = () => process.env.DEV_LOGIN === '1';
app.get('/auth/line', (req, res) => {
  const back = /^\/[a-z0-9#/_-]*$/i.test(req.query.back || '') ? req.query.back : '/';
  if (!line.loginEnabled()) {
    if (!DEV_LOGIN()) return res.status(503).send('尚未設定 LINE Login（LINE_LOGIN_CHANNEL_ID / SECRET / BASE_URL）');
    const u = db.prepare('SELECT * FROM users WHERE line_user_id=?').get('dev-user') ||
      (db.prepare('INSERT INTO users(line_user_id,display_name,created_at) VALUES(?,?,?)').run('dev-user', '測試買家', now()),
       db.prepare('SELECT * FROM users WHERE line_user_id=?').get('dev-user'));
    req.session.uid = u.id; return res.redirect(back);
  }
  const state = crypto.randomBytes(16).toString('hex');
  req.session.state = state; req.session.back = back;
  res.redirect(line.loginUrl(state));
});
app.get('/auth/line/callback', async (req, res) => {
  if (!req.query.code || req.query.state !== req.session.state) return res.status(400).send('登入驗證失敗，請重新登入');
  try {
    const p = await line.exchangeCode(req.query.code);
    let u = db.prepare('SELECT * FROM users WHERE line_user_id=?').get(p.userId);
    if (!u) {
      db.prepare('INSERT INTO users(line_user_id,display_name,picture,created_at) VALUES(?,?,?,?)').run(p.userId, p.displayName, p.pictureUrl || '', now());
      u = db.prepare('SELECT * FROM users WHERE line_user_id=?').get(p.userId);
    } else db.prepare('UPDATE users SET display_name=?,picture=? WHERE id=?').run(p.displayName, p.pictureUrl || '', u.id);
    req.session.uid = u.id; const back = req.session.back || '/';
    req.session.state = null; req.session.back = null;
    res.redirect(back);
  } catch (e) { console.error(e); res.status(500).send('LINE 登入失敗，請稍後再試'); }
});
app.post('/auth/logout', (req, res) => { req.session.uid = null; res.json({ ok: true }); });

const me = req => req.session.uid ? db.prepare('SELECT * FROM users WHERE id=?').get(req.session.uid) : null;
const needUser = (req, res, next) => { req.user = me(req); req.user ? next() : bad(res, '請先登入', 401); };

// ======================================================================
// 前台 API
// ======================================================================
// ---- 配送與付款 ----
const DELIVERY = { cvs: '7-11 取貨', home: '宅配到府', meet: '面交' };
const PAYMENT = { cod: '取貨付款', transfer: '銀行匯款', cash: '面交付現' };
// 各配送方式的狀態流程
const FLOWS = { cvs: ['待出貨', '已出貨', '運送中', '已到店', '已取貨'], home: ['待出貨', '已出貨', '已送達'], meet: ['待面交', '已完成'] };
const DONE = ['已取貨', '已送達', '已完成'];
function payOptions() {
  const p = getSetting('pay'), out = [];
  if (p.cvs.on) out.push({ key: 'cvs', label: DELIVERY.cvs, fee: +p.cvs.fee || 0, pays: [p.cvs.cod && 'cod', p.cvs.transfer && 'transfer'].filter(Boolean) });
  if (p.home.on) out.push({ key: 'home', label: DELIVERY.home, fee: +p.home.fee || 0, pays: [p.home.cod && 'cod', p.home.transfer && 'transfer'].filter(Boolean) });
  if (p.meet.on) out.push({ key: 'meet', label: DELIVERY.meet, fee: 0, pays: [p.meet.cash && 'cash', p.meet.transfer && 'transfer'].filter(Boolean), places: p.meet.places.split('\n').map(s => s.trim()).filter(Boolean), note: p.meet.note });
  return { options: out.filter(o => o.pays.length), bank: p.bank, transferDays: p.transferDays };
}
const payLabel = (delivery, payment) => payment === 'cod' ? (delivery === 'home' ? '貨到付款' : '取貨付款') : PAYMENT[payment];

app.get('/api/shop', (req, res) => {
  const u = me(req);
  const cats = db.prepare(`SELECT c.id,c.name FROM categories c WHERE EXISTS(SELECT 1 FROM products p WHERE p.category_id=c.id AND p.active=1) ORDER BY c.sort,c.id`).all();
  const products = db.prepare(`SELECT id,name,category_id,price,stock,specs,image,description,sold FROM products WHERE active=1 ORDER BY sort,id DESC`).all().map(productRow);
  const po = payOptions();
  res.json({
    shop: getSetting('shop'), announcement: getSetting('announcement'), marquee: getSetting('marquee'),
    categories: cats, products,
    user: u && { name: u.display_name, picture: u.picture, saved: { name: u.name || '', phone: u.phone || '', store_id: u.store_id || '', store_name: u.store_name || '', store_addr: u.store_addr || '', address: u.address || '' } },
    loginReady: line.loginEnabled() || DEV_LOGIN(),
    cvsProvider: lg.provider(),
    delivery: po.options, transferDays: po.transferDays,
  });
});

// 選門市：綠界電子地圖；mock 模式由前端顯示清單；manual 模式由買家自己填
app.get('/api/cvs/map', needUser, (req, res) => {
  if (lg.provider() !== 'ecpay') return bad(res, '目前沒有串接綠界');
  res.send(lg.mapForm(String(req.user.id), /Mobi/i.test(req.get('user-agent') || '')));
});
app.post('/api/cvs/callback', (req, res) => {
  // 綠界電子地圖選完門市後，瀏覽器會帶著門市資料 POST 回來
  // 這是跨站 POST，瀏覽器不會帶登入 cookie，所以把門市資料放在網址上交回前台
  const b = req.body || {};
  if (!b.CVSStoreID) return res.redirect('/#checkout');
  const s = Buffer.from(JSON.stringify({ store_id: str(b.CVSStoreID, 20), store_name: str(b.CVSStoreName, 50), store_addr: str(b.CVSAddress, 120) })).toString('base64url');
  res.redirect(`/?cvs=${s}#checkout`);
});
app.get('/api/cvs/mock-stores', (req, res) => res.json([
  { store_id: '950583', store_name: '東崎門市', store_addr: '彰化縣鹿港鎮（測試門市）' },
  { store_id: '123456', store_name: '中正門市', store_addr: '台北市中正區（測試門市）' },
  { store_id: '201734', store_name: '光復門市', store_addr: '新竹市東區（測試門市）' },
]));

app.post('/api/orders', needUser, (req, res) => {
  const b = req.body || {}, shop = getSetting('shop');
  const name = str(b.name, 20), phone = str(b.phone, 10), note = str(b.note, 200);
  const opt = payOptions().options.find(o => o.key === b.delivery);
  if (!opt) return bad(res, '請選擇配送方式');
  if (!opt.pays.includes(b.payment)) return bad(res, '請選擇付款方式');
  const store = b.store || {}; let address = '', meet = '';
  if (!/^[\u4e00-\u9fa5A-Za-z ]{2,}$/.test(name)) return bad(res, '收件人姓名請填中文或英文至少 2 字');
  if (!/^09\d{8}$/.test(phone)) return bad(res, '手機號碼格式不正確');
  if (opt.key === 'cvs') {
    if (!str(store.store_name)) return bad(res, '請填寫取貨門市');
    if (lg.provider() !== 'manual' && !str(store.store_id)) return bad(res, '請選擇取貨門市');
    if (lg.provider() === 'manual' && !/^\d{6}$/.test(str(store.store_id))) return bad(res, '門市店號是 6 位數字');
  }
  if (opt.key === 'home') { address = str(b.address, 120); if (address.length < 8) return bad(res, '請填寫完整的收件地址'); }
  if (opt.key === 'meet') { meet = str(b.meet, 60); if (!opt.places.includes(meet)) return bad(res, '請選擇面交地點'); }
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 50) return bad(res, '購物車是空的');

  try {
    const order = db.transaction(() => {
      const items = []; let subtotal = 0;
      for (const it of b.items) {
        const p = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(int(it.id));
        const qty = int(it.qty);
        if (!p) throw new Error('有商品已下架，請重新整理');
        if (!(qty >= 1 && qty <= 99)) throw new Error('數量不正確');
        const specs = p.specs ? p.specs.split(',') : [];
        const spec = specs.length ? str(it.spec, 40) : '';
        if (specs.length && !specs.includes(spec)) throw new Error(`「${p.name}」請選擇規格`);
        if (p.stock < qty) throw new Error(`「${p.name}」庫存不足，剩 ${p.stock} 件`);
        db.prepare('UPDATE products SET stock=stock-?,sold=sold+? WHERE id=?').run(qty, qty, p.id);
        items.push({ id: p.id, name: p.name, spec, qty, price: p.price, image: p.image });
        subtotal += qty * p.price;
      }
      const fee = shop.freeShipOver > 0 && subtotal >= shop.freeShipOver ? 0 : opt.fee;
      const d = tpe();
      const seq = db.prepare("SELECT COUNT(*) c FROM orders WHERE id LIKE ?").get(`A${d.ymd}%`).c + 1;
      const id = `A${d.ymd}${String(seq).padStart(3, '0')}`;
      const status = FLOWS[opt.key][0];
      const payStatus = b.payment === 'transfer' ? '待付款' : payLabel(opt.key, b.payment);
      const sid = opt.key === 'cvs' ? str(store.store_id, 20) : '', sname = opt.key === 'cvs' ? str(store.store_name, 50).replace(/門市$/, '') : opt.key === 'meet' ? meet : '宅配';
      db.prepare(`INSERT INTO orders(id,user_id,created_at,updated_at,name,phone,store_id,store_name,store_addr,items,subtotal,ship_fee,total,note,status,delivery,payment,pay_status,address,meet)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, req.user.id, now(), now(), name, phone, sid, sname, opt.key === 'cvs' ? str(store.store_addr, 120) : '', JSON.stringify(items), subtotal, fee, subtotal + fee, note, status, opt.key, b.payment, payStatus, address, meet);
      log(id, status, `訂單成立（${DELIVERY[opt.key]}／${payLabel(opt.key, b.payment)}）`);
      if (b.remember) {
        const u = req.user;
        db.prepare('UPDATE users SET name=?,phone=?,store_id=?,store_name=?,store_addr=?,address=? WHERE id=?').run(name, phone,
          opt.key === 'cvs' ? sid : u.store_id, opt.key === 'cvs' ? sname : u.store_name, opt.key === 'cvs' ? str(store.store_addr, 120) : u.store_addr,
          opt.key === 'home' ? address : u.address, u.id);
      }
      return db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    })();
    const items = JSON.parse(order.items);
    const where = order.delivery === 'cvs' ? `7-11 ${order.store_name}門市` : order.delivery === 'home' ? `宅配 ${order.address}` : `面交 ${order.meet}`;
    notify('order', `新訂單 ${order.id}，${money(order.total)}（${DELIVERY[order.delivery]}／${payLabel(order.delivery, order.payment)}）`,
      `【新訂單】${order.id}\n${order.name}｜${money(order.total)}\n${items.map(x => `${x.name}${x.spec ? '（' + x.spec + '）' : ''}×${x.qty}`).join('\n')}\n配送：${where}\n付款：${payLabel(order.delivery, order.payment)}${order.payment === 'transfer' ? '（等待買家匯款）' : ''}${order.note ? '\n備註：' + order.note : ''}`);
    const low = getSetting('line').lowStock;
    for (const x of items) {
      const p = db.prepare('SELECT name,stock FROM products WHERE id=?').get(x.id);
      if (p && p.stock <= low) notify('stock', `「${p.name}」庫存剩 ${p.stock} 件`, `【庫存提醒】${p.name}\n剩餘 ${p.stock} 件，請盡快補貨`);
    }
    res.json({ ok: true, id: order.id });
  } catch (e) { bad(res, e.message || '下單失敗'); }
});

app.get('/api/my/orders', needUser, (req, res) => {
  const rows = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
  const logs = db.prepare('SELECT status,note,at FROM order_logs WHERE order_id=? ORDER BY at');
  const bank = getSetting('pay').bank;
  res.json(rows.map(o => ({
    id: o.id, created_at: o.created_at, status: o.status, store_name: o.store_name, total: o.total, ship_fee: o.ship_fee,
    delivery: o.delivery, delivery_label: DELIVERY[o.delivery], pay_label: payLabel(o.delivery, o.payment), payment: o.payment, pay_status: o.pay_status, pay_ref: o.pay_ref,
    address: o.address, meet: o.meet, flow: FLOWS[o.delivery] || FLOWS.cvs,
    bank: o.payment === 'transfer' && o.pay_status === '待付款' ? bank : null,
    tracking_no: o.tracking_no, items: JSON.parse(o.items), logs: logs.all(o.id),
  })));
});

// 買家回報已匯款（填帳號後五碼）
app.post('/api/my/orders/:id/paid', needUser, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  const ref = str(req.body?.ref, 5);
  if (!o) return bad(res, '找不到訂單', 404);
  if (o.payment !== 'transfer' || !['待付款', '待確認'].includes(o.pay_status) || o.status === '已取消') return bad(res, '這筆訂單不需要回報匯款');
  if (!/^\d{5}$/.test(ref)) return bad(res, '請填匯款帳號後五碼（5 位數字）');
  db.prepare("UPDATE orders SET pay_status='待確認',pay_ref=?,updated_at=? WHERE id=?").run(ref, now(), o.id);
  log(o.id, o.status, `買家回報已匯款，帳號後五碼 ${ref}`);
  notify('pay', `${o.id} 買家回報已匯款 ${money(o.total)}，後五碼 ${ref}`, `【匯款通知】${o.id}\n${o.name} 回報已匯款 ${money(o.total)}\n帳號後五碼：${ref}\n請到後台確認收款`);
  res.json({ ok: true });
});

// 綠界物流狀態主動通知（建立物流單時把 ServerReplyURL 設為 {BASE_URL}/api/logistics/notify）
app.post('/api/logistics/notify', (req, res) => {
  const r = lg.parseNotify(req.body || {});
  if (!r) return res.type('text').send('0|CheckMacValue Error');
  const o = db.prepare('SELECT * FROM orders WHERE logistics_id=? OR id=?').get(r.logisticsId || '', r.merchantTradeNo || '');
  if (o) {
    if (r.status && r.status !== o.status) setStatus(o, r.status, r.note, { logistics_code: r.code });
    else { db.prepare('UPDATE orders SET logistics_code=? WHERE id=?').run(r.code, o.id); log(o.id, o.status, `物流通知 ${r.code} ${r.note}`); }
  }
  res.type('text').send('1|OK');
});

// ======================================================================
// 後台
// ======================================================================
const loginFails = new Map();
app.post('/admin/api/login', (req, res) => {
  const ip = req.ip, f = loginFails.get(ip) || { n: 0, t: 0 };
  if (f.n >= 5 && now() - f.t < 10 * 6e4) return bad(res, '嘗試太多次，請 10 分鐘後再試', 429);
  const pw = String(req.body?.password || ''), real = process.env.ADMIN_PASSWORD || '';
  const a = crypto.createHash('sha256').update(pw).digest(), b = crypto.createHash('sha256').update(real).digest();
  if (!real || !crypto.timingSafeEqual(a, b)) { loginFails.set(ip, { n: f.n + 1, t: now() }); return bad(res, '密碼錯誤', 401); }
  loginFails.delete(ip); req.session.admin = true; res.json({ ok: true });
});
app.post('/admin/api/logout', (req, res) => { req.session.admin = false; res.json({ ok: true }); });
const A = express.Router();
A.use((req, res, next) => req.session.admin ? next() : bad(res, '請先登入後台', 401));
app.use('/admin/api', A);

A.get('/dashboard', (req, res) => {
  const live = "status NOT IN ('已取消')";
  const today = tpe().date;
  const days = [...Array(7)].map((_, i) => { const t = new Date(now() - (6 - i) * 864e5); return tpe(t).date; });
  const rows = db.prepare(`SELECT created_at,total FROM orders WHERE ${live} AND created_at>?`).all(now() - 8 * 864e5);
  const byDay = Object.fromEntries(days.map(d => [d, { rev: 0, n: 0 }]));
  rows.forEach(r => { const d = tpe(new Date(r.created_at)).date; if (byDay[d]) { byDay[d].rev += r.total; byDay[d].n++; } });
  const count = s => db.prepare('SELECT COUNT(*) c FROM orders WHERE status=?').get(s).c;
  res.json({
    pending: count('待出貨'),
    inTransit: db.prepare(`SELECT COUNT(*) c FROM orders WHERE status IN ('已出貨','運送中','已到店')`).get().c,
    meet: count('待面交'),
    payCheck: db.prepare(`SELECT COUNT(*) c FROM orders WHERE pay_status='待確認' AND status<>'已取消'`).get().c,
    payWait: db.prepare(`SELECT COUNT(*) c FROM orders WHERE pay_status='待付款' AND status<>'已取消'`).get().c,
    today: byDay[today],
    week: days.reduce((s, d) => ({ rev: s.rev + byDay[d].rev, n: s.n + byDay[d].n }), { rev: 0, n: 0 }),
    days: days.map(d => ({ d: d.slice(5).replace('-', '/'), ...byDay[d] })),
    lowStock: db.prepare('SELECT id,name,stock FROM products WHERE active=1 AND stock<=? ORDER BY stock').all(getSetting('line').lowStock),
    top: db.prepare('SELECT name,sold FROM products ORDER BY sold DESC LIMIT 5').all(),
    notices: db.prepare('SELECT * FROM notices ORDER BY id DESC LIMIT 30').all(),
    unread: db.prepare('SELECT COUNT(*) c FROM notices WHERE read=0').get().c,
  });
});
A.post('/notices/read', (req, res) => { db.prepare('UPDATE notices SET read=1').run(); res.json({ ok: true }); });

// 商品
A.get('/products', (req, res) => res.json(db.prepare('SELECT * FROM products ORDER BY sort,id DESC').all().map(productRow)));
A.post('/upload', upload.single('image'), (req, res) => req.file ? res.json({ url: '/uploads/' + req.file.filename }) : bad(res, '請上傳 5MB 以內的 JPG / PNG / WebP 圖片'));
function readProduct(b) {
  const p = {
    name: str(b.name, 60), category_id: int(b.category_id), price: int(b.price), stock: int(b.stock),
    specs: (Array.isArray(b.specs) ? b.specs : String(b.specs || '').split(/[,，]/)).map(s => str(s, 30)).filter(Boolean).join(','),
    image: /^\/uploads\/[a-f0-9]+\.(jpg|png|webp|gif)$/.test(b.image || '') ? b.image : '',
    description: str(b.description, 2000), active: b.active ? 1 : 0,
  };
  if (!p.name) throw new Error('請填商品名稱');
  if (!db.prepare('SELECT 1 FROM categories WHERE id=?').get(p.category_id)) throw new Error('請選擇分類');
  if (!(p.price >= 0)) throw new Error('售價不正確');
  if (!(p.stock >= 0)) throw new Error('庫存不正確');
  return p;
}
A.post('/products', (req, res) => {
  try { const p = readProduct(req.body);
    const r = db.prepare('INSERT INTO products(name,category_id,price,stock,specs,image,description,active,sort,created_at) VALUES(@name,@category_id,@price,@stock,@specs,@image,@description,@active,0,@t)').run({ ...p, t: now() });
    res.json({ ok: true, id: r.lastInsertRowid });
  } catch (e) { bad(res, e.message); }
});
A.put('/products/:id', (req, res) => {
  try { const p = readProduct(req.body);
    const r = db.prepare('UPDATE products SET name=@name,category_id=@category_id,price=@price,stock=@stock,specs=@specs,image=@image,description=@description,active=@active WHERE id=@id').run({ ...p, id: int(req.params.id) });
    r.changes ? res.json({ ok: true }) : bad(res, '找不到商品', 404);
  } catch (e) { bad(res, e.message); }
});
A.delete('/products/:id', (req, res) => { db.prepare('DELETE FROM products WHERE id=?').run(int(req.params.id)); res.json({ ok: true }); });

// 分類
A.get('/categories', (req, res) => res.json(db.prepare('SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id) n FROM categories c ORDER BY sort,id').all()));
A.post('/categories', (req, res) => {
  const name = str(req.body?.name, 12); if (!name) return bad(res, '請填分類名稱');
  try { const max = db.prepare('SELECT COALESCE(MAX(sort),0) m FROM categories').get().m;
    db.prepare('INSERT INTO categories(name,sort) VALUES(?,?)').run(name, max + 1); res.json({ ok: true });
  } catch { bad(res, '已經有同名分類'); }
});
A.put('/categories/:id', (req, res) => {
  const name = str(req.body?.name, 12); if (!name) return bad(res, '名稱不能空白');
  try { db.prepare('UPDATE categories SET name=? WHERE id=?').run(name, int(req.params.id)); res.json({ ok: true }); }
  catch { bad(res, '已經有同名分類'); }
});
A.post('/categories/order', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(int) : [];
  db.transaction(() => ids.forEach((id, i) => db.prepare('UPDATE categories SET sort=? WHERE id=?').run(i, id)))();
  res.json({ ok: true });
});
A.delete('/categories/:id', (req, res) => {
  const id = int(req.params.id), n = db.prepare('SELECT COUNT(*) c FROM products WHERE category_id=?').get(id).c;
  if (n) return bad(res, `這個分類還有 ${n} 項商品，請先改到其他分類`);
  db.prepare('DELETE FROM categories WHERE id=?').run(id); res.json({ ok: true });
});

// 設定（商店、公告、跑馬燈、LINE）
const SETTING_KEYS = ['shop', 'announcement', 'marquee', 'line', 'pay'];
A.get('/settings', (req, res) => res.json({
  ...Object.fromEntries(SETTING_KEYS.map(k => [k, getSetting(k)])),
  env: { lineToken: !!process.env.LINE_CHANNEL_ACCESS_TOKEN, pushTo: (process.env.LINE_PUSH_TO || '').split(',').filter(Boolean).length, lineLogin: line.loginEnabled(), logistics: lg.provider() },
}));
A.put('/settings/:key', (req, res) => {
  const k = req.params.key, b = req.body || {}, cur = getSetting(k);
  if (!SETTING_KEYS.includes(k)) return bad(res, '未知設定', 404);
  let v;
  if (k === 'shop') v = { name: str(b.name, 30) || cur.name, tagline: str(b.tagline, 40), sub: str(b.sub, 60), shipFee: Math.max(0, int(b.shipFee) || 0), freeShipOver: Math.max(0, int(b.freeShipOver) || 0), cutoff: /^\d{2}:\d{2}$/.test(b.cutoff) ? b.cutoff : cur.cutoff, banner: /^\/uploads\/[a-f0-9]+\.(jpg|png|webp|gif)$/.test(b.banner || '') ? b.banner : '', bannerText: b.bannerText !== false };
  if (k === 'announcement') v = { on: !!b.on, title: str(b.title, 40), body: str(b.body, 3000) };
  if (k === 'marquee') v = { on: !!b.on, text: str(b.text, 1000), speed: ['慢', '中', '快'].includes(b.speed) ? b.speed : '中' };
  if (k === 'pay') {
    const fee = x => Math.max(0, int(x) || 0);
    v = {
      cvs: { on: !!b.cvs?.on, fee: fee(b.cvs?.fee), cod: !!b.cvs?.cod, transfer: !!b.cvs?.transfer },
      home: { on: !!b.home?.on, fee: fee(b.home?.fee), cod: !!b.home?.cod, transfer: !!b.home?.transfer },
      meet: { on: !!b.meet?.on, cash: !!b.meet?.cash, transfer: !!b.meet?.transfer, places: str(b.meet?.places, 1000), note: str(b.meet?.note, 200) },
      bank: { code: str(b.bank?.code, 3), name: str(b.bank?.name, 30), account: str(b.bank?.account, 20).replace(/[^\d-]/g, ''), holder: str(b.bank?.holder, 30) },
      transferDays: Math.min(30, Math.max(0, int(b.transferDays) || 0)),
    };
    const usesTransfer = v.cvs.on && v.cvs.transfer || v.home.on && v.home.transfer || v.meet.on && v.meet.transfer;
    if (usesTransfer && (!v.bank.code || !v.bank.account || !v.bank.holder)) return bad(res, '開放銀行匯款前，請填好銀行代碼、帳號和戶名');
    if (v.meet.on && !v.meet.places.trim()) return bad(res, '開放面交前，請至少填一個面交地點');
    if (![v.cvs, v.home, v.meet].some(x => x.on)) return bad(res, '至少要開放一種配送方式');
  }
  if (k === 'line') v = { on: !!b.on, events: { order: !!b.events?.order, ship: !!b.events?.ship, stock: !!b.events?.stock, arrive: !!b.events?.arrive, pay: !!b.events?.pay }, lowStock: Math.max(0, int(b.lowStock) || 0), remindAt: /^\d{2}:\d{2}$/.test(b.remindAt) ? b.remindAt : cur.remindAt };
  setSetting(k, v); res.json({ ok: true, value: v });
});
A.get('/line-log', (req, res) => res.json(db.prepare('SELECT * FROM line_log ORDER BY id DESC LIMIT 30').all()));
A.post('/line-test', async (req, res) => { const ok = await line.push('【測試】這是來自商店後台的測試訊息'); res.json({ ok }); });
A.post('/remind', (req, res) => { remindShipping(true); res.json({ ok: true }); });

// 訂單
A.get('/orders', (req, res) => {
  const st = str(req.query.status, 10), q = str(req.query.q, 40);
  let sql = 'SELECT * FROM orders WHERE 1=1'; const args = [];
  if (st && st !== '全部') { sql += ' AND status=?'; args.push(st); }
  if (st === '待確認收款') { sql = "SELECT * FROM orders WHERE pay_status='待確認' AND status<>'已取消'"; args.length = 0; }
  if (q) { sql += ' AND (id LIKE ? OR name LIKE ? OR phone LIKE ? OR tracking_no LIKE ?)'; args.push(...Array(4).fill(`%${q}%`)); }
  sql += ' ORDER BY created_at DESC LIMIT 300';
  const logs = db.prepare('SELECT status,note,at FROM order_logs WHERE order_id=? ORDER BY at');
  res.json(db.prepare(sql).all(...args).map(o => ({ ...o, items: JSON.parse(o.items), logs: logs.all(o.id), flow: FLOWS[o.delivery] || FLOWS.cvs, delivery_label: DELIVERY[o.delivery], pay_label: payLabel(o.delivery, o.payment) })));
});
A.post('/orders/:id/cancel', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return bad(res, '找不到訂單', 404);
  if (!['待出貨', '待面交'].includes(o.status)) return bad(res, '只有還沒出貨／面交的訂單可以取消');
  db.transaction(() => {
    JSON.parse(o.items).forEach(x => db.prepare('UPDATE products SET stock=stock+?,sold=MAX(0,sold-?) WHERE id=?').run(x.qty, x.qty, x.id));
    setStatus(o, '已取消', str(req.body?.reason, 100) || '後台取消');
  })();
  res.json({ ok: true });
});
// 單筆出貨（手機上最方便：在訂單旁直接填單號）
A.post('/orders/:id/ship', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return bad(res, '找不到訂單', 404);
  if (o.status !== '待出貨') return bad(res, `這筆訂單目前是「${o.status}」`);
  const track = str(req.body?.tracking_no, 30), lid = str(req.body?.logistics_id, 30);
  setStatus(o, '已出貨', track ? `物流單號 ${track}` : '已出貨', { tracking_no: track, logistics_id: lid });
  notify('ship', `${o.id} 已出貨${track ? '，單號 ' + track : ''}`);
  res.json({ ok: true });
});
// 手動把訂單推進到下一個狀態（沒有串物流時使用）
A.post('/orders/:id/advance', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return bad(res, '找不到訂單', 404);
  const flow = FLOWS[o.delivery] || FLOWS.cvs, i = flow.indexOf(o.status), to = str(req.body?.to, 10);
  if (to === '未取貨' && o.status === '已到店') { setStatus(o, '未取貨', '後台標記逾期未取'); return res.json({ ok: true }); }
  if (i < 0 || i >= flow.length - 1 || flow[i + 1] !== to) return bad(res, '狀態不正確，請重新整理');
  if (o.status === '待出貨') return bad(res, '出貨請用「出貨」按鈕');
  setStatus(o, to, '後台更新');
  res.json({ ok: true });
});
// 確認收到匯款
A.post('/orders/:id/paid', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return bad(res, '找不到訂單', 404);
  if (o.payment !== 'transfer' || o.pay_status === '已付款') return bad(res, '這筆訂單不需要確認收款');
  db.prepare("UPDATE orders SET pay_status='已付款',updated_at=? WHERE id=?").run(now(), o.id);
  log(o.id, o.status, '已確認收到匯款');
  res.json({ ok: true });
});
A.get('/orders/pending.csv', (req, res) => {
  const rows = db.prepare("SELECT * FROM orders WHERE status='待出貨' ORDER BY created_at").all();
  const PAY = o => o.payment === 'transfer' ? `匯款（${o.pay_status}）` : payLabel(o.delivery, o.payment);
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = '\ufeff訂單編號,收件人,電話,門市代號,門市名稱,商品,代收金額,物流單號,綠界物流編號,配送方式,宅配地址,付款\n' +
    rows.map(o => [o.id, o.name, o.phone, o.store_id, o.store_name, JSON.parse(o.items).map(x => `${x.name}${x.spec ? '(' + x.spec + ')' : ''}x${x.qty}`).join(' / '), o.payment === 'cod' ? o.total : 0, '', '', DELIVERY[o.delivery], o.address, PAY(o)].map(q).join(',')).join('\n');
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="pending-${tpe().date}.csv"`).send(csv);
});

// 上傳出貨單：每行「訂單編號,物流單號[,綠界物流編號]」，可貼上文字或上傳 CSV
function parseCsv(text) {
  // 支援 Excel 存出的 CSV（含雙引號欄位、逗號或 Tab 分隔）
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text || '').replace(/^\ufeff/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',' || c === '\t') { row.push(cell.trim()); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell.trim()); if (row.some(Boolean)) rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell.trim()); if (row.some(Boolean)) rows.push(row);
  return rows;
}
A.post('/shipments', csvUpload.single('file'), (req, res) => {
  const rows = parseCsv(req.file ? req.file.buffer.toString('utf8') : req.body.text);
  let ok = 0; const fail = [];
  for (const r of rows) {
    // 支援兩種格式：簡易三欄，或「匯出待出貨清單」那份填好單號後直接上傳
    let [id, track, lid] = r;
    if (r.length >= 9) { id = r[0]; track = r[7]; lid = r[8]; }
    if (!id || /訂單/.test(id)) continue;
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    if (!o) { fail.push(`${id}：找不到訂單`); continue; }
    if (!track) { fail.push(`${id}：沒有物流單號`); continue; }
    if (o.delivery === 'meet') { fail.push(`${id}：面交訂單不用出貨單`); continue; }
    if (o.status !== '待出貨') { fail.push(`${id}：目前是「${o.status}」`); continue; }
    setStatus(o, '已出貨', `物流單號 ${track}`, { tracking_no: str(track, 30), logistics_id: str(lid, 30) });
    ok++;
  }
  if (ok) notify('ship', `出貨單匯入 ${ok} 筆，已開始追蹤貨態`, `【出貨完成】已出貨 ${ok} 筆，系統會自動追蹤貨態`);
  res.json({ ok, fail });
});
A.post('/tracking/sync', async (req, res) => res.json(await syncTracking()));

// ======================================================================
// 排程：貨態同步、每日出貨提醒
// ======================================================================
let syncing = false;
async function syncTracking() {
  if (syncing) return { updated: 0, busy: true };
  syncing = true; let updated = 0; const errors = [];
  try {
    const rows = db.prepare(`SELECT * FROM orders WHERE delivery='cvs' AND status IN (${lg.TRACKING.map(() => '?').join(',')})`).all(...lg.TRACKING);
    for (const o of rows) {
      try {
        const r = await lg.query(o);
        if (r && r.status && r.status !== o.status) { setStatus(o, r.status, r.note, { logistics_code: r.code }); updated++; }
        else if (r && r.code && r.code !== o.logistics_code) db.prepare('UPDATE orders SET logistics_code=? WHERE id=?').run(r.code, o.id);
      } catch (e) { errors.push(`${o.id}: ${e.message}`); }
      if (lg.provider() === 'ecpay') await new Promise(r => setTimeout(r, 400)); // 避免呼叫過快被擋
    }
  } finally { syncing = false; }
  return { updated, errors };
}
let lastRemind = '';
function remindShipping(force) {
  const t = tpe(), cfg = getSetting('line');
  if (!force && (t.hm !== cfg.remindAt || lastRemind === t.date || ['Sat', 'Sun'].includes(t.wd))) return;
  lastRemind = t.date;
  const rows = db.prepare("SELECT id,store_name,delivery,pay_status FROM orders WHERE status='待出貨' ORDER BY created_at").all();
  if (!rows.length && !force) return;
  notify('ship', `出貨提醒：目前 ${rows.length} 筆待出貨`, `【出貨提醒】目前有 ${rows.length} 筆訂單待出貨\n${rows.slice(0, 15).map(o => `${o.id} ${DELIVERY[o.delivery]} ${o.delivery === 'cvs' ? o.store_name : ''}${o.pay_status === '待付款' ? '（尚未匯款）' : ''}`).join('\n')}${rows.length > 15 ? '\n…' : ''}`);
}
const SYNC_MIN = Math.max(1, +process.env.TRACKING_SYNC_MINUTES || 30);
setInterval(() => syncTracking().catch(e => console.error('貨態同步失敗', e)), SYNC_MIN * 6e4);
setInterval(() => remindShipping(false), 30e3);
// 匯款訂單超過期限未付款：自動取消並退回庫存
function cancelUnpaid() {
  const days = getSetting('pay').transferDays; if (!days) return;
  const rows = db.prepare(`SELECT * FROM orders WHERE payment='transfer' AND pay_status='待付款' AND status IN ('待出貨','待面交') AND created_at<?`).all(now() - days * 864e5);
  for (const o of rows) db.transaction(() => {
    JSON.parse(o.items).forEach(x => db.prepare('UPDATE products SET stock=stock+?,sold=MAX(0,sold-?) WHERE id=?').run(x.qty, x.qty, x.id));
    setStatus(o, '已取消', `超過 ${days} 天未匯款，自動取消`);
    notify('pay', `${o.id} 超過 ${days} 天未匯款，已自動取消並退回庫存`);
  })();
}
setInterval(cancelUnpaid, 10 * 6e4); setTimeout(cancelUnpaid, 5000);

// 前台單頁、後台單頁
// 代理系統：/agent 代理後台、/s/:slug 代理商店頁、/o/:token 訂單查詢
agentSys = require('./lib/agents')(app, { db, line, upload, money, tpe, str, int, bad, now, getSetting, setSetting, loginReady: () => line.loginEnabled() || DEV_LOGIN() });

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

app.listen(PORT, () => {
  console.log(`商店已啟動：代理後台 http://localhost:${PORT}/agent（總部帳號 admin）  網站首頁 http://localhost:${PORT}${process.env.MAIN_STORE === '1' ? '（主商店模式）' : '（顯示總部指定的商店頁）'}`);
  console.log(`物流模式：${lg.provider()}，貨態每 ${SYNC_MIN} 分鐘同步一次；LINE Login：${line.loginEnabled() ? '已設定' : DEV_LOGIN() ? '測試登入' : '未設定'}`);
});
