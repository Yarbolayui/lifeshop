// 代理系統：樹狀代理（A→B→C→D…）、上線設定下線拿貨價、代理自己的商店頁連結與訂單
const crypto = require('crypto');
const path = require('path');
const express = require('express');

module.exports = function setupAgents(app, { db, line, upload, money, tpe, str, int, bad, now, getSetting, setSetting, loginReady }) {
  // ---------- 資料表 ----------
  db.exec(`
  CREATE TABLE IF NOT EXISTS agents(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER REFERENCES agents(id),
    level INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    pass TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    line_user_id TEXT NOT NULL DEFAULT '',
    bind_code TEXT NOT NULL DEFAULT '',
    settings TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_id);
  CREATE TABLE IF NOT EXISTS agent_costs(
    agent_id INTEGER NOT NULL REFERENCES agents(id),
    product_id INTEGER NOT NULL,
    cost INTEGER NOT NULL,
    PRIMARY KEY(agent_id, product_id)
  );
  CREATE TABLE IF NOT EXISTS agent_links(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL REFERENCES agents(id),
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_link_items(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id INTEGER NOT NULL REFERENCES agent_links(id),
    product_id INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL,
    image TEXT NOT NULL DEFAULT '',
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS agent_orders(
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    link_id INTEGER NOT NULL,
    agent_id INTEGER NOT NULL REFERENCES agents(id),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    name TEXT NOT NULL, phone TEXT NOT NULL,
    delivery TEXT NOT NULL, payment TEXT NOT NULL, pay_status TEXT NOT NULL, pay_ref TEXT NOT NULL DEFAULT '',
    store_id TEXT NOT NULL DEFAULT '', store_name TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', meet TEXT NOT NULL DEFAULT '',
    items TEXT NOT NULL,
    subtotal INTEGER NOT NULL, cost_total INTEGER NOT NULL, ship_fee INTEGER NOT NULL, total INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    tracking_no TEXT NOT NULL DEFAULT '',
    logs TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_aorders_agent ON agent_orders(agent_id);
  `);
  try { db.exec('ALTER TABLE agent_orders ADD COLUMN user_id INTEGER'); } catch { /* 已存在 */ }
  // 客人（LINE 登入）
  const customer = req => req.session.uid ? db.prepare('SELECT * FROM users WHERE id=?').get(req.session.uid) : null;


  // ---------- 工具 ----------
  const hashPw = pw => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(pw, s, 32).toString('hex'); };
  const checkPw = (pw, stored) => {
    const [s, h] = String(stored).split(':'); if (!s || !h) return false;
    const a = crypto.scryptSync(String(pw), s, 32), b = Buffer.from(h, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const code6 = () => String(crypto.randomInt(100000, 1000000));
  const slugGen = () => crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, '').slice(0, 8).toLowerCase() || slugGen();
  const LEVEL = n => String.fromCharCode(65 + Math.min(n, 25)); // 0→A 1→B …
  const DELIVERY = { cvs: '7-11 取貨', home: '宅配到府', meet: '面交' };
  const PAYMENT = { cod: '取貨付款', transfer: '銀行匯款', cash: '面交付現' };
  const payLabel = (d, p) => p === 'cod' ? (d === 'home' ? '貨到付款' : '取貨付款') : PAYMENT[p];
  const FLOWS = { cvs: ['待出貨', '已出貨', '運送中', '已到店', '已取貨'], home: ['待出貨', '已出貨', '已送達'], meet: ['待面交', '已完成'] };
  const DONE = ['已取貨', '已送達', '已完成'];

  const DEFAULT_SETTINGS = {
    shop_name: '',
    cvs: { on: true, fee: 70, cod: true, transfer: false },
    home: { on: false, fee: 120, cod: true, transfer: false },
    meet: { on: false, cash: true, transfer: false, places: '' },
    bank: { code: '', name: '', account: '', holder: '' },
    transferDays: 3,
  };
  const settingsOf = a => { try { return { ...structuredClone(DEFAULT_SETTINGS), ...JSON.parse(a.settings || '{}') }; } catch { return structuredClone(DEFAULT_SETTINGS); } };
  const getAgent = id => db.prepare('SELECT * FROM agents WHERE id=?').get(id);
  const subtree = id => db.prepare(`WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT a.id FROM agents a JOIN sub ON a.parent_id=sub.id) SELECT id FROM sub`).all(id).map(r => r.id);
  const isBelow = (me, target) => target !== me && subtree(me).includes(target);
  // 這個代理某商品的拿貨價：總部（A）沒有拿貨價（回傳 0）；其他人沒被上線設定 → null（不能賣）
  const costOf = (agent, pid) => {
    if (!agent.parent_id) return 0;
    const r = db.prepare('SELECT cost FROM agent_costs WHERE agent_id=? AND product_id=?').get(agent.id, pid);
    return r ? r.cost : null;
  };
  const deliveryOptions = a => {
    const s = settingsOf(a), out = [];
    if (s.cvs.on) out.push({ key: 'cvs', label: DELIVERY.cvs, fee: +s.cvs.fee || 0, pays: [s.cvs.cod && 'cod', s.cvs.transfer && 'transfer'].filter(Boolean) });
    if (s.home.on) out.push({ key: 'home', label: DELIVERY.home, fee: +s.home.fee || 0, pays: [s.home.cod && 'cod', s.home.transfer && 'transfer'].filter(Boolean) });
    if (s.meet.on) out.push({ key: 'meet', label: DELIVERY.meet, fee: 0, pays: [s.meet.cash && 'cash', s.meet.transfer && 'transfer'].filter(Boolean), places: String(s.meet.places || '').split('\n').map(x => x.trim()).filter(Boolean) });
    return out.filter(o => o.pays.length && (o.key !== 'meet' || o.places.length));
  };
  const addLog = (o, status, note) => { const l = JSON.parse(o.logs || '[]'); l.push({ at: now(), status, note }); return JSON.stringify(l); };
  function notifyAgent(agent, text) {
    if (agent && agent.line_user_id) line.push(text, [agent.line_user_id]).catch(() => {});
  }
  function setStatus(o, status, note, extra = {}) {
    const cols = { status, updated_at: now(), logs: addLog(o, status, note), ...extra };
    if (DONE.includes(status) && o.payment !== 'transfer') cols.pay_status = '已付款';
    const sets = Object.keys(cols).map(k => `${k}=@${k}`).join(',');
    db.prepare(`UPDATE agent_orders SET ${sets} WHERE id=@id`).run({ ...cols, id: o.id });
  }

  // ---------- 建立總部帳號（第一次啟動）----------
  if (!db.prepare('SELECT COUNT(*) c FROM agents').get().c) {
    if (process.env.ADMIN_PASSWORD) {
      db.prepare('INSERT INTO agents(parent_id,level,name,username,pass,bind_code,created_at) VALUES(NULL,0,?,?,?,?,?)')
        .run('總部', 'admin', hashPw(process.env.ADMIN_PASSWORD), code6(), now());
      console.log('已建立代理系統總部帳號：帳號 admin，密碼同 ADMIN_PASSWORD');
    } else console.warn('⚠ 尚未設定 ADMIN_PASSWORD，代理系統總部帳號未建立');
  }
  // 總部忘記密碼：在環境變數加上 RESET_ADMIN_PASSWORD=1，啟動時會把總部密碼重設成 ADMIN_PASSWORD
  if (process.env.RESET_ADMIN_PASSWORD === '1' && process.env.ADMIN_PASSWORD) {
    const r = db.prepare('UPDATE agents SET pass=?, active=1 WHERE parent_id IS NULL').run(hashPw(process.env.ADMIN_PASSWORD));
    if (r.changes) console.warn('⚠ 已把總部密碼重設為 ADMIN_PASSWORD。請立刻刪掉 RESET_ADMIN_PASSWORD 這個設定，以免每次重啟都被重設');
  }

  // ---------- LINE 綁定：代理對官方帳號傳「綁定 123456」----------
  function handleLineEvent(ev) {
    if (ev.type !== 'message' || ev.message?.type !== 'text' || !ev.source?.userId) return false;
    const m = String(ev.message.text).trim().match(/^綁定\s*(\d{6})$/);
    if (!m) return false;
    const a = db.prepare("SELECT * FROM agents WHERE bind_code=? AND bind_code<>''").get(m[1]);
    if (!a) { line.reply(ev.replyToken, '綁定碼不正確，請到代理後台「帳號」重新查看綁定碼。'); return true; }
    db.prepare('UPDATE agents SET line_user_id=?, bind_code=? WHERE id=?').run(ev.source.userId, code6(), a.id);
    line.reply(ev.replyToken, `綁定成功！${a.name} 之後有新訂單會在這裡通知你。`);
    return true;
  }

  // ======================================================================
  // 代理後台 API
  // ======================================================================
  app.get('/agent', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'agent.html')));
  const fails = new Map();
  app.post('/agent/api/login', (req, res) => {
    const ip = req.ip, f = fails.get(ip) || { n: 0, t: 0 };
    if (f.n >= 5 && now() - f.t < 10 * 6e4) return bad(res, '嘗試太多次，請 10 分鐘後再試', 429);
    const a = db.prepare('SELECT * FROM agents WHERE username=?').get(str(req.body?.username, 20).toLowerCase());
    if (!a || !checkPw(req.body?.password || '', a.pass)) { fails.set(ip, { n: f.n + 1, t: now() }); return bad(res, '帳號或密碼錯誤', 401); }
    if (!a.active) return bad(res, '這個帳號已被停用，請聯絡你的上線', 403);
    fails.delete(ip);
    req.session.agent = a.id;
    if (!a.parent_id) req.session.admin = true; // 總部同時可以進主後台管理商品
    res.json({ ok: true });
  });
  app.post('/agent/api/logout', (req, res) => { req.session.agent = null; req.session.admin = false; res.json({ ok: true }); });

  const R = express.Router();
  R.use((req, res, next) => {
    const a = req.session.agent && getAgent(req.session.agent);
    if (!a || !a.active) return bad(res, '請先登入', 401);
    req.me = a; next();
  });
  app.use('/agent/api', R);

  R.get('/me', (req, res) => {
    const a = req.me, p = a.parent_id && getAgent(a.parent_id);
    res.json({
      id: a.id, name: a.name, username: a.username, level: LEVEL(a.level), is_root: !a.parent_id,
      parent: p ? { name: p.name, level: LEVEL(p.level) } : null,
      line_bound: !!a.line_user_id, bind_code: a.bind_code, settings: settingsOf(a),
      line_ready: !!process.env.LINE_CHANNEL_ACCESS_TOKEN, home_link: !a.parent_id ? (getSetting('home_link').slug || '') : undefined,
    });
  });
  R.put('/me/password', (req, res) => {
    const { old, password } = req.body || {};
    if (!checkPw(old || '', req.me.pass)) return bad(res, '目前的密碼不正確');
    if (String(password || '').length < 8) return bad(res, '新密碼至少 8 個字');
    db.prepare('UPDATE agents SET pass=? WHERE id=?').run(hashPw(String(password)), req.me.id);
    res.json({ ok: true });
  });
  R.put('/me/settings', (req, res) => {
    const b = req.body || {}, fee = x => Math.max(0, int(x) || 0);
    const v = {
      shop_name: str(b.shop_name, 30),
      banner: /^\/uploads\/[a-f0-9]+\.(jpg|png|webp|gif)$/.test(b.banner || '') ? b.banner : '', bannerText: b.bannerText !== false,
      cvs: { on: !!b.cvs?.on, fee: fee(b.cvs?.fee), cod: !!b.cvs?.cod, transfer: !!b.cvs?.transfer },
      home: { on: !!b.home?.on, fee: fee(b.home?.fee), cod: !!b.home?.cod, transfer: !!b.home?.transfer },
      meet: { on: !!b.meet?.on, cash: !!b.meet?.cash, transfer: !!b.meet?.transfer, places: str(b.meet?.places, 1000) },
      bank: { code: str(b.bank?.code, 3), name: str(b.bank?.name, 30), account: str(b.bank?.account, 20).replace(/[^\d-]/g, ''), holder: str(b.bank?.holder, 30) },
      transferDays: Math.min(30, Math.max(0, int(b.transferDays) || 0)),
    };
    const usesTransfer = v.cvs.on && v.cvs.transfer || v.home.on && v.home.transfer || v.meet.on && v.meet.transfer;
    if (usesTransfer && (!v.bank.code || !v.bank.account || !v.bank.holder)) return bad(res, '開放銀行匯款前，請填好銀行代碼、帳號和戶名');
    if (v.meet.on && !v.meet.places.trim()) return bad(res, '開放面交前，請至少填一個面交地點');
    if (![v.cvs, v.home, v.meet].some(x => x.on)) return bad(res, '至少要開放一種配送方式');
    db.prepare('UPDATE agents SET settings=? WHERE id=?').run(JSON.stringify(v), req.me.id);
    res.json({ ok: true, value: v });
  });
  R.post('/me/line/unbind', (req, res) => { db.prepare("UPDATE agents SET line_user_id='', bind_code=? WHERE id=?").run(code6(), req.me.id); res.json({ ok: true }); });
  R.post('/upload', upload.single('image'), (req, res) => req.file ? res.json({ url: '/uploads/' + req.file.filename }) : bad(res, '請上傳 5MB 以內的圖片'));

  // ---- 總覽 ----
  R.get('/dash', (req, res) => {
    const me = req.me.id, team = subtree(me).filter(id => id !== me);
    const monthStart = (() => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return +d; })();
    const mine = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total),0) rev, COALESCE(SUM(subtotal-cost_total),0) profit FROM agent_orders WHERE agent_id=? AND status<>'已取消' AND created_at>=?`).get(me, monthStart);
    const ph = team.map(() => '?').join(',') || 'NULL';
    const t = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total),0) rev FROM agent_orders WHERE agent_id IN (${ph}) AND status<>'已取消' AND created_at>=?`).get(...team, monthStart);
    // 上線從下線賺到的：下線拿貨價 − 我的拿貨價（只算直屬下線的成交）
    const kids = db.prepare('SELECT id FROM agents WHERE parent_id=?').all(me).map(r => r.id);
    let fromTeam = 0;
    for (const kid of kids) {
      for (const o of db.prepare(`SELECT items FROM agent_orders WHERE agent_id IN (${subtree(kid).map(() => '?').join(',')}) AND status<>'已取消' AND created_at>=?`).all(...subtree(kid), monthStart)) {
        for (const x of JSON.parse(o.items)) {
          const kc = db.prepare('SELECT cost FROM agent_costs WHERE agent_id=? AND product_id=?').get(kid, x.product_id);
          const mc = costOf(req.me, x.product_id);
          if (kc && mc != null) fromTeam += (kc.cost - mc) * x.qty;
        }
      }
    }
    res.json({
      pending: db.prepare(`SELECT COUNT(*) c FROM agent_orders WHERE agent_id=? AND status IN ('待出貨','待面交')`).get(me).c,
      payCheck: db.prepare(`SELECT COUNT(*) c FROM agent_orders WHERE agent_id=? AND pay_status='待確認' AND status<>'已取消'`).get(me).c,
      month: mine, team: { ...t, members: team.length, fromTeam },
      links: db.prepare('SELECT COUNT(*) c FROM agent_links WHERE agent_id=? AND active=1').get(me).c,
    });
  });

  // ---- 團隊 ----
  R.get('/team', (req, res) => {
    const ids = subtree(req.me.id);
    const rows = db.prepare(`SELECT id,parent_id,level,name,username,active,line_user_id<>'' line_bound,created_at FROM agents WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY level,id`).all(...ids);
    const st = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total),0) rev FROM agent_orders WHERE agent_id=? AND status<>'已取消'`);
    res.json(rows.map(r => ({ ...r, level: LEVEL(r.level), line_bound: !!r.line_bound, active: !!r.active, me: r.id === req.me.id, ...st.get(r.id) })));
  });
  R.post('/team', (req, res) => {
    const name = str(req.body?.name, 30), username = str(req.body?.username, 20).toLowerCase(), pw = String(req.body?.password || '');
    if (!name) return bad(res, '請填下線名稱');
    if (!/^[a-z0-9_]{3,20}$/.test(username)) return bad(res, '登入帳號只能用 3～20 個英文、數字或底線');
    if (pw.length < 8) return bad(res, '密碼至少 8 個字');
    if (db.prepare('SELECT 1 FROM agents WHERE username=?').get(username)) return bad(res, '這個登入帳號已經有人用了');
    db.prepare('INSERT INTO agents(parent_id,level,name,username,pass,bind_code,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(req.me.id, req.me.level + 1, name, username, hashPw(pw), code6(), now());
    res.json({ ok: true });
  });
  R.put('/team/:id', (req, res) => {
    const id = int(req.params.id), t = getAgent(id);
    if (!t || !isBelow(req.me.id, id)) return bad(res, '只能管理自己的下線', 403);
    const b = req.body || {};
    if (b.name !== undefined) { const n = str(b.name, 30); if (!n) return bad(res, '名稱不能空白'); db.prepare('UPDATE agents SET name=? WHERE id=?').run(n, id); }
    if (b.active !== undefined) db.prepare('UPDATE agents SET active=? WHERE id=?').run(b.active ? 1 : 0, id);
    if (b.password) { if (String(b.password).length < 8) return bad(res, '密碼至少 8 個字'); db.prepare('UPDATE agents SET pass=? WHERE id=?').run(hashPw(String(b.password)), id); }
    res.json({ ok: true });
  });

  // ---- 價格：自己與整條下線的拿貨價、售價 ----
  R.get('/prices', (req, res) => {
    const ids = subtree(req.me.id), ph = ids.map(() => '?').join(',');
    const agents = db.prepare(`SELECT id,parent_id,level,name FROM agents WHERE id IN (${ph}) ORDER BY level,id`).all(...ids).map(a => ({ ...a, level: LEVEL(a.level) }));
    const products = db.prepare('SELECT id,name,image,price,specs FROM products WHERE active=1 ORDER BY sort,id DESC').all();
    const costs = {}, sale = {};
    for (const r of db.prepare(`SELECT * FROM agent_costs WHERE agent_id IN (${ph})`).all(...ids)) (costs[r.agent_id] ||= {})[r.product_id] = r.cost;
    if (!req.me.parent_id) costs[req.me.id] = Object.fromEntries(products.map(p => [p.id, 0]));
    for (const r of db.prepare(`SELECT l.agent_id, i.product_id, MIN(i.price) lo, MAX(i.price) hi FROM agent_link_items i JOIN agent_links l ON l.id=i.link_id WHERE l.active=1 AND l.agent_id IN (${ph}) GROUP BY l.agent_id, i.product_id`).all(...ids)) (sale[r.agent_id] ||= {})[r.product_id] = [r.lo, r.hi];
    res.json({ me: req.me.id, is_root: !req.me.parent_id, agents, products, costs, sale });
  });
  R.put('/costs/:agentId', (req, res) => {
    const kid = getAgent(int(req.params.agentId));
    if (!kid || kid.parent_id !== req.me.id) return bad(res, '只能設定自己直屬下線的拿貨價', 403);
    const costs = req.body?.costs || {}, errs = [];
    db.transaction(() => {
      for (const [pidS, val] of Object.entries(costs)) {
        const pid = int(pidS), p = db.prepare('SELECT name FROM products WHERE id=?').get(pid);
        if (!p) continue;
        if (val === null || val === '' || val === undefined) { db.prepare('DELETE FROM agent_costs WHERE agent_id=? AND product_id=?').run(kid.id, pid); continue; }
        const c = int(val), mine = costOf(req.me, pid);
        if (mine === null) { errs.push(`「${p.name}」你自己沒有拿貨價，不能給下線`); continue; }
        if (!(c >= mine)) { errs.push(`「${p.name}」不能低於你的拿貨價 ${money(mine)}`); continue; }
        db.prepare('INSERT INTO agent_costs(agent_id,product_id,cost) VALUES(?,?,?) ON CONFLICT(agent_id,product_id) DO UPDATE SET cost=excluded.cost').run(kid.id, pid, c);
      }
    })();
    res.json({ ok: !errs.length, errors: errs });
  });

  // ---- 商店頁連結 ----
  const linkOut = l => ({
    ...l, active: !!l.active,
    items: db.prepare('SELECT i.*, p.name pname, p.image pimage, p.active pactive FROM agent_link_items i LEFT JOIN products p ON p.id=i.product_id WHERE link_id=? ORDER BY sort,id').all(l.id),
    orders: db.prepare(`SELECT COUNT(*) c FROM agent_orders WHERE link_id=? AND status<>'已取消'`).get(l.id).c,
  });
  // 總部指定網站首頁要顯示哪個連結
  R.put('/home', (req, res) => {
    if (req.me.parent_id) return bad(res, '只有總部可以設定網站首頁', 403);
    const slug = str(req.body?.slug, 20);
    if (slug && !db.prepare('SELECT 1 FROM agent_links WHERE slug=? AND agent_id=? AND active=1').get(slug, req.me.id)) return bad(res, '只能用總部自己上架中的連結');
    setSetting('home_link', { slug }); res.json({ ok: true });
  });
  R.get('/links', (req, res) => res.json(db.prepare('SELECT * FROM agent_links WHERE agent_id=? ORDER BY active DESC, id DESC').all(req.me.id).map(linkOut)));
  function readLink(me, b) {
    const title = str(b.title, 40), note = str(b.note, 500);
    if (!title) throw new Error('請填連結標題');
    if (!Array.isArray(b.items) || !b.items.length) throw new Error('至少要放一項商品');
    if (b.items.length > 50) throw new Error('一個連結最多 50 項商品');
    const items = b.items.map((it, i) => {
      const p = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(int(it.product_id));
      if (!p) throw new Error('有商品已下架，請重新選擇');
      const cost = costOf(me, p.id);
      if (cost === null) throw new Error(`「${p.name}」上線還沒給你拿貨價，不能販售`);
      const price = int(it.price);
      if (!(price >= cost)) throw new Error(`「${p.name}」售價不能低於你的拿貨價 ${money(cost)}`);
      const image = /^\/uploads\/[a-f0-9]+\.(jpg|png|webp|gif)$/.test(it.image || '') ? it.image : '';
      return { product_id: p.id, title: str(it.title, 60), price, image, sort: i };
    });
    return { title, note, items };
  }
  const saveItems = (linkId, items) => {
    db.prepare('DELETE FROM agent_link_items WHERE link_id=?').run(linkId);
    const ins = db.prepare('INSERT INTO agent_link_items(link_id,product_id,title,price,image,sort) VALUES(?,?,?,?,?,?)');
    items.forEach(x => ins.run(linkId, x.product_id, x.title, x.price, x.image, x.sort));
  };
  R.post('/links', (req, res) => {
    try {
      const l = readLink(req.me, req.body || {});
      let slug; do { slug = slugGen(); } while (db.prepare('SELECT 1 FROM agent_links WHERE slug=?').get(slug));
      const id = db.transaction(() => {
        const r = db.prepare('INSERT INTO agent_links(agent_id,slug,title,note,created_at) VALUES(?,?,?,?,?)').run(req.me.id, slug, l.title, l.note, now());
        saveItems(r.lastInsertRowid, l.items); return r.lastInsertRowid;
      })();
      res.json({ ok: true, id, slug });
    } catch (e) { bad(res, e.message); }
  });
  R.put('/links/:id', (req, res) => {
    const l = db.prepare('SELECT * FROM agent_links WHERE id=? AND agent_id=?').get(int(req.params.id), req.me.id);
    if (!l) return bad(res, '找不到連結', 404);
    if (req.body?.items === undefined) { // 只切換上下架
      db.prepare('UPDATE agent_links SET active=? WHERE id=?').run(req.body?.active ? 1 : 0, l.id); return res.json({ ok: true });
    }
    try {
      const v = readLink(req.me, req.body);
      db.transaction(() => { db.prepare('UPDATE agent_links SET title=?,note=? WHERE id=?').run(v.title, v.note, l.id); saveItems(l.id, v.items); })();
      res.json({ ok: true });
    } catch (e) { bad(res, e.message); }
  });
  R.delete('/links/:id', (req, res) => {
    const l = db.prepare('SELECT * FROM agent_links WHERE id=? AND agent_id=?').get(int(req.params.id), req.me.id);
    if (!l) return bad(res, '找不到連結', 404);
    if (db.prepare('SELECT 1 FROM agent_orders WHERE link_id=?').get(l.id)) { db.prepare('UPDATE agent_links SET active=0 WHERE id=?').run(l.id); return res.json({ ok: true, archived: true }); }
    db.transaction(() => { db.prepare('DELETE FROM agent_link_items WHERE link_id=?').run(l.id); db.prepare('DELETE FROM agent_links WHERE id=?').run(l.id); })();
    res.json({ ok: true });
  });

  // ---- 訂單 ----
  const orderOut = (o, withCost) => {
    const a = getAgent(o.agent_id), items = JSON.parse(o.items);
    return {
      ...o, logs: JSON.parse(o.logs), seller: a?.name, seller_level: a ? LEVEL(a.level) : '',
      line_name: o.user_id ? db.prepare('SELECT display_name FROM users WHERE id=?').get(o.user_id)?.display_name || '' : '',
      items: withCost ? items : items.map(({ cost, ...x }) => x), cost_total: withCost ? o.cost_total : undefined,
      flow: FLOWS[o.delivery], delivery_label: DELIVERY[o.delivery], pay_label: payLabel(o.delivery, o.payment),
    };
  };
  R.get('/orders', (req, res) => {
    const scope = req.query.scope === 'team' ? 'team' : 'mine', st = str(req.query.status, 10);
    const ids = scope === 'mine' ? [req.me.id] : subtree(req.me.id).filter(id => id !== req.me.id);
    if (!ids.length) return res.json([]);
    let sql = `SELECT * FROM agent_orders WHERE agent_id IN (${ids.map(() => '?').join(',')})`; const args = [...ids];
    if (st === '待確認收款') sql += " AND pay_status='待確認' AND status<>'已取消'";
    else if (st && st !== '全部') { sql += ' AND status=?'; args.push(st); }
    sql += ' ORDER BY created_at DESC LIMIT 300';
    res.json(db.prepare(sql).all(...args).map(o => orderOut(o, true)));
  });
  const myOrder = (req, res) => {
    const o = db.prepare('SELECT * FROM agent_orders WHERE id=? AND agent_id=?').get(req.params.id, req.me.id);
    if (!o) { bad(res, '找不到訂單（只能處理自己的訂單）', 404); return null; }
    return o;
  };
  R.post('/orders/:id/ship', (req, res) => {
    const o = myOrder(req, res); if (!o) return;
    if (o.status !== '待出貨') return bad(res, `這筆訂單目前是「${o.status}」`);
    const tk = str(req.body?.tracking_no, 30);
    setStatus(o, '已出貨', tk ? `物流單號 ${tk}` : '已出貨', { tracking_no: tk });
    res.json({ ok: true });
  });
  R.post('/orders/:id/advance', (req, res) => {
    const o = myOrder(req, res); if (!o) return;
    const flow = FLOWS[o.delivery], i = flow.indexOf(o.status), to = str(req.body?.to, 10);
    if (to === '未取貨' && o.status === '已到店') { setStatus(o, '未取貨', '標記逾期未取'); return res.json({ ok: true }); }
    if (o.status === '待出貨') return bad(res, '出貨請用「出貨」按鈕');
    if (i < 0 || flow[i + 1] !== to) return bad(res, '狀態不正確，請重新整理');
    setStatus(o, to, '更新狀態'); res.json({ ok: true });
  });
  R.post('/orders/:id/paid', (req, res) => {
    const o = myOrder(req, res); if (!o) return;
    if (o.payment !== 'transfer' || o.pay_status === '已付款') return bad(res, '這筆訂單不需要確認收款');
    db.prepare("UPDATE agent_orders SET pay_status='已付款',updated_at=?,logs=? WHERE id=?").run(now(), addLog(o, o.status, '已確認收到匯款'), o.id);
    res.json({ ok: true });
  });
  R.post('/orders/:id/cancel', (req, res) => {
    const o = myOrder(req, res); if (!o) return;
    if (!['待出貨', '待面交'].includes(o.status)) return bad(res, '只有還沒出貨／面交的訂單可以取消');
    setStatus(o, '已取消', str(req.body?.reason, 100) || '代理取消'); res.json({ ok: true });
  });

  // ======================================================================
  // 客人：代理的商店頁、下單、查訂單
  // ======================================================================
  app.get('/s/:slug', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'link.html')));
  app.get('/o/:token', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'order.html')));
  const openLink = slug => {
    const l = db.prepare('SELECT * FROM agent_links WHERE slug=? AND active=1').get(str(slug, 20));
    const a = l && getAgent(l.agent_id);
    return l && a && a.active ? { l, a } : null;
  };
  // 連結上還能賣的商品：商品上架中、賣家仍有拿貨價
  const sellable = (l, a) => db.prepare('SELECT i.*, p.name pname, p.image pimage, p.specs pspecs FROM agent_link_items i JOIN products p ON p.id=i.product_id WHERE i.link_id=? AND p.active=1 ORDER BY i.sort,i.id').all(l.id)
    .filter(i => costOf(a, i.product_id) !== null);

  app.get('/api/link/:slug', (req, res) => {
    const x = openLink(req.params.slug); if (!x) return bad(res, '這個連結不存在或已關閉', 404);
    const s = settingsOf(x.a), u = customer(req);
    const head = { title: x.l.title, note: x.l.note, seller: s.shop_name || x.a.name, banner: s.banner || '', bannerText: s.bannerText !== false };
    // 客人要先用 LINE 登入才看得到商品
    if (!u) return res.json({ ...head, need_login: true, login_ready: loginReady() });
    res.json({
      ...head,
      user: { name: u.display_name, picture: u.picture, saved: { name: u.name || '', phone: u.phone || '', store_id: u.store_id || '', store_name: u.store_name || '', address: u.address || '' } },
      items: sellable(x.l, x.a).map(i => ({ id: i.id, title: i.title || i.pname, price: i.price, image: i.image || i.pimage, specs: i.pspecs ? i.pspecs.split(',') : [] })),
      delivery: deliveryOptions(x.a), transferDays: s.transferDays,
    });
  });

  app.post('/api/link/:slug/orders', (req, res) => {
    const x = openLink(req.params.slug); if (!x) return bad(res, '這個連結不存在或已關閉', 404);
    const u = customer(req); if (!u) return bad(res, '請先用 LINE 登入', 401);
    const b = req.body || {}, opt = deliveryOptions(x.a).find(o => o.key === b.delivery);
    const name = str(b.name, 20), phone = str(b.phone, 10), note = str(b.note, 200);
    if (!opt) return bad(res, '請選擇配送方式');
    if (!opt.pays.includes(b.payment)) return bad(res, '請選擇付款方式');
    if (!/^[\u4e00-\u9fa5A-Za-z ]{2,}$/.test(name)) return bad(res, '收件人姓名請填中文或英文至少 2 字');
    if (!/^09\d{8}$/.test(phone)) return bad(res, '手機號碼格式不正確');
    let store_id = '', store_name = '', address = '', meet = '';
    if (opt.key === 'cvs') {
      store_name = str(b.store?.store_name, 30).replace(/門市$/, ''); store_id = str(b.store?.store_id, 6);
      if (!store_name) return bad(res, '請填取貨門市名稱'); if (!/^\d{6}$/.test(store_id)) return bad(res, '門市店號是 6 位數字');
    }
    if (opt.key === 'home') { address = str(b.address, 120); if (address.length < 8) return bad(res, '請填寫完整的收件地址'); }
    if (opt.key === 'meet') { meet = str(b.meet, 60); if (!opt.places.includes(meet)) return bad(res, '請選擇面交地點'); }
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 50) return bad(res, '購物車是空的');
    const avail = Object.fromEntries(sellable(x.l, x.a).map(i => [i.id, i]));
    const items = []; let subtotal = 0, cost_total = 0;
    for (const it of b.items) {
      const i = avail[int(it.item_id)], qty = int(it.qty);
      if (!i) return bad(res, '有商品已下架，請重新整理');
      if (!(qty >= 1 && qty <= 99)) return bad(res, '數量不正確');
      const specs = i.pspecs ? i.pspecs.split(',') : [], spec = specs.length ? str(it.spec, 40) : '';
      if (specs.length && !specs.includes(spec)) return bad(res, `「${i.title || i.pname}」請選擇規格`);
      const cost = costOf(x.a, i.product_id);
      items.push({ product_id: i.product_id, title: i.title || i.pname, spec, qty, price: i.price, cost, image: i.image || i.pimage });
      subtotal += i.price * qty; cost_total += cost * qty;
    }
    const d = tpe(), seq = db.prepare('SELECT COUNT(*) c FROM agent_orders WHERE id LIKE ?').get(`D${d.ymd}%`).c + 1;
    const id = `D${d.ymd}${String(seq).padStart(3, '0')}`, token = crypto.randomBytes(12).toString('base64url');
    const status = FLOWS[opt.key][0], pay_status = b.payment === 'transfer' ? '待付款' : payLabel(opt.key, b.payment);
    const logs = JSON.stringify([{ at: now(), status, note: '訂單成立' }]);
    db.prepare(`INSERT INTO agent_orders(id,token,link_id,agent_id,user_id,created_at,updated_at,name,phone,delivery,payment,pay_status,store_id,store_name,address,meet,items,subtotal,cost_total,ship_fee,total,note,status,logs)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, token, x.l.id, x.a.id, u.id, now(), now(), name, phone, opt.key, b.payment, pay_status, store_id, store_name, address, meet, JSON.stringify(items), subtotal, cost_total, opt.fee, subtotal + opt.fee, note, status, logs);
    const where = opt.key === 'cvs' ? `7-11 ${store_name}門市（${store_id}）` : opt.key === 'home' ? `宅配 ${address}` : `面交 ${meet}`;
    // 記住客人的收件資料，下次自動帶入
    db.prepare('UPDATE users SET name=?, phone=?, store_id=COALESCE(NULLIF(?,\'\'),store_id), store_name=COALESCE(NULLIF(?,\'\'),store_name), address=COALESCE(NULLIF(?,\'\'),address) WHERE id=?').run(name, phone, store_id, store_name, address, u.id);
    notifyAgent(x.a, `【新訂單】${id}\n${name}｜${money(subtotal + opt.fee)}\n${items.map(i => `${i.title}${i.spec ? '（' + i.spec + '）' : ''}×${i.qty}`).join('\n')}\n配送：${where}\n付款：${payLabel(opt.key, b.payment)}${note ? '\n備註：' + note : ''}`);
    res.json({ ok: true, id, token });
  });

  app.get('/api/link/:slug/my-orders', (req, res) => {
    const x = openLink(req.params.slug), u = customer(req);
    if (!x) return bad(res, '這個連結不存在或已關閉', 404); if (!u) return bad(res, '請先登入', 401);
    res.json(db.prepare('SELECT id,token,created_at,status,total FROM agent_orders WHERE user_id=? AND agent_id=? ORDER BY created_at DESC LIMIT 30').all(u.id, x.a.id));
  });
  const byToken = t => db.prepare('SELECT * FROM agent_orders WHERE token=?').get(str(t, 40));
  app.get('/api/order/:token', (req, res) => {
    const o = byToken(req.params.token); if (!o) return bad(res, '找不到訂單', 404);
    const u = customer(req);
    if (o.user_id && !u) return res.status(401).json({ error: '請先用 LINE 登入查看訂單', need_login: true });
    if (o.user_id && u.id !== o.user_id) return bad(res, '這筆訂單不是這個 LINE 帳號下的，請換回下單時的帳號', 403);
    const a = getAgent(o.agent_id), s = settingsOf(a);
    res.json({
      id: o.id, created_at: o.created_at, status: o.status, flow: FLOWS[o.delivery], delivery_label: DELIVERY[o.delivery], pay_label: payLabel(o.delivery, o.payment),
      payment: o.payment, pay_status: o.pay_status, pay_ref: o.pay_ref, store_name: o.store_name, address: o.address, meet: o.meet, tracking_no: o.tracking_no,
      items: JSON.parse(o.items).map(({ cost, product_id, ...x }) => x), ship_fee: o.ship_fee, total: o.total, seller: s.shop_name || a.name,
      bank: o.payment === 'transfer' && o.pay_status === '待付款' && o.status !== '已取消' ? s.bank : null, transferDays: s.transferDays,
      logs: JSON.parse(o.logs),
    });
  });
  app.post('/api/order/:token/paid', (req, res) => {
    const o = byToken(req.params.token), ref = str(req.body?.ref, 5);
    if (!o) return bad(res, '找不到訂單', 404);
    const u = customer(req); if (o.user_id && (!u || u.id !== o.user_id)) return bad(res, '請用下單時的 LINE 帳號登入', 403);
    if (o.payment !== 'transfer' || !['待付款', '待確認'].includes(o.pay_status) || o.status === '已取消') return bad(res, '這筆訂單不需要回報匯款');
    if (!/^\d{5}$/.test(ref)) return bad(res, '請填匯款帳號後五碼（5 位數字）');
    db.prepare("UPDATE agent_orders SET pay_status='待確認',pay_ref=?,updated_at=?,logs=? WHERE id=?").run(ref, now(), addLog(o, o.status, `買家回報已匯款，後五碼 ${ref}`), o.id);
    notifyAgent(getAgent(o.agent_id), `【匯款通知】${o.id}\n${o.name} 回報已匯款 ${money(o.total)}\n帳號後五碼：${ref}`);
    res.json({ ok: true });
  });

  // 匯款訂單逾期未付：自動取消
  function cancelUnpaid() {
    for (const o of db.prepare(`SELECT * FROM agent_orders WHERE payment='transfer' AND pay_status='待付款' AND status IN ('待出貨','待面交')`).all()) {
      const days = settingsOf(getAgent(o.agent_id)).transferDays;
      if (days && o.created_at < now() - days * 864e5) setStatus(o, '已取消', `超過 ${days} 天未匯款，自動取消`);
    }
  }
  setInterval(cancelUnpaid, 10 * 6e4); setTimeout(cancelUnpaid, 6000);

  return { handleLineEvent };
};
