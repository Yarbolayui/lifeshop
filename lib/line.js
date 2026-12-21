// LINE：Messaging API 推播（給老闆／出貨群組）＋ LINE Login（買家登入）
// LINE Notify 已停止服務，這裡改用 LINE 官方帳號的 Messaging API。
const crypto = require('crypto');
const { db } = require('./db');

const MSG_TOKEN = () => process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
const PUSH_TO = () => (process.env.LINE_PUSH_TO || '').split(',').map(s => s.trim()).filter(Boolean);

// 推播文字訊息給 .env 的 LINE_PUSH_TO（可放多個 userId / groupId，用逗號分開）
// targets 省略時推播給 LINE_PUSH_TO；代理通知會傳入該代理綁定的 userId
async function push(text, targets = PUSH_TO()) {
  targets = targets.filter(Boolean);
  if (!MSG_TOKEN() || !targets.length) {
    db.prepare('INSERT INTO line_log(at,text,ok,error) VALUES(?,?,0,?)').run(Date.now(), text, '未設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_PUSH_TO（僅記錄，未送出）');
    return false;
  }
  let ok = true, err = '';
  for (const to of targets) {
    try {
      const r = await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MSG_TOKEN()}` },
        body: JSON.stringify({ to, messages: [{ type: 'text', text: text.slice(0, 4900) }] }),
      });
      if (!r.ok) { ok = false; err = `${r.status} ${await r.text()}`.slice(0, 300); }
    } catch (e) { ok = false; err = String(e.message || e).slice(0, 300); }
  }
  db.prepare('INSERT INTO line_log(at,text,ok,error) VALUES(?,?,?,?)').run(Date.now(), text, ok ? 1 : 0, err);
  return ok;
}

// Webhook：把官方帳號加入群組後，在群組裡說話，就能從這裡的紀錄找到 groupId
function verifyWebhook(rawBody, signature) {
  const secret = process.env.LINE_CHANNEL_SECRET;
  if (!secret || !signature) return false;
  const mac = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const a = Buffer.from(mac), b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- LINE Login ----
const LOGIN_ID = () => process.env.LINE_LOGIN_CHANNEL_ID || '';
const LOGIN_SECRET = () => process.env.LINE_LOGIN_CHANNEL_SECRET || '';
// 沒有自訂網址時，使用 Render 自動提供的網址
const BASE = () => (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const loginEnabled = () => !!(LOGIN_ID() && LOGIN_SECRET() && BASE());

function loginUrl(state) {
  const q = new URLSearchParams({
    response_type: 'code', client_id: LOGIN_ID(), redirect_uri: `${BASE()}/auth/line/callback`,
    state, scope: 'profile openid',
  });
  return `https://access.line.me/oauth2/v2.1/authorize?${q}`;
}

async function exchangeCode(code) {
  const r = await fetch('https://api.line.me/oauth2/v2.1/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: `${BASE()}/auth/line/callback`,
      client_id: LOGIN_ID(), client_secret: LOGIN_SECRET(),
    }),
  });
  if (!r.ok) throw new Error('LINE token 交換失敗：' + r.status);
  const tok = await r.json();
  const p = await fetch('https://api.line.me/v2/profile', { headers: { Authorization: `Bearer ${tok.access_token}` } });
  if (!p.ok) throw new Error('讀取 LINE 個人資料失敗：' + p.status);
  return p.json(); // { userId, displayName, pictureUrl }
}

// 回覆使用者剛傳來的訊息（回覆訊息不算推播額度）
async function reply(replyToken, text) {
  if (!MSG_TOKEN() || !replyToken) return false;
  try {
    const r = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MSG_TOKEN()}` },
      body: JSON.stringify({ replyToken, messages: [{ type: 'text', text: text.slice(0, 4900) }] }),
    });
    return r.ok;
  } catch { return false; }
}

module.exports = { push, reply, verifyWebhook, loginEnabled, loginUrl, exchangeCode };
