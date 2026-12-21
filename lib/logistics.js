// 物流：7-11 選門市＋貨態追蹤
// LOGISTICS_PROVIDER=manual → 不串物流商：買家自己填 7-11 門市，貨態由後台手動更新（預設）
// LOGISTICS_PROVIDER=mock  → 不連外，選門市用清單、每次同步貨態往下一步（測試用）
// LOGISTICS_PROVIDER=ecpay → 綠界物流（電子地圖選門市、查詢貨態、接收貨態通知）
const crypto = require('crypto');

const FLOW = ['待出貨', '已出貨', '運送中', '已到店', '已取貨'];
const TRACKING = ['已出貨', '運送中', '已到店'];

const provider = () => (process.env.LOGISTICS_PROVIDER || 'manual').toLowerCase();
const stage = () => process.env.ECPAY_STAGE !== '0';
const host = () => stage() ? 'https://logistics-stage.ecpay.com.tw' : 'https://logistics.ecpay.com.tw';
const MID = () => process.env.ECPAY_MERCHANT_ID || '';
const KEY = () => process.env.ECPAY_HASH_KEY || '';
const IV = () => process.env.ECPAY_HASH_IV || '';
const SUBTYPE = () => process.env.ECPAY_CVS_SUBTYPE || 'UNIMARTC2C'; // 7-11 交貨便；B2C 大宗寄倉用 UNIMART
const BASE = () => (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');

// 綠界物流貨態代碼 → 本系統狀態（來源：綠界開發者文件「物流狀態通知」常見代碼表，7-ELEVEN）
// 其他代碼不會改變訂單狀態，但會記錄在訂單紀錄中。可依需要增補。
const CODE_MAP = {
  '2030': '運送中',  // 商品已送達物流中心
  '2063': '已到店',  // 已送達門市（B2C）
  '2073': '已到店',  // 已送達門市（C2C）
  '2067': '已取貨',  // 消費者成功取件
  '2074': '未取貨',  // 消費者七天未取件
};

// 綠界物流 CheckMacValue（MD5）
function ecpayMac(params) {
  const keys = Object.keys(params).filter(k => k !== 'CheckMacValue').sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  let raw = `HashKey=${KEY()}&` + keys.map(k => `${k}=${params[k]}`).join('&') + `&HashIV=${IV()}`;
  raw = encodeURIComponent(raw).toLowerCase()
    .replace(/%20/g, '+').replace(/%2d/g, '-').replace(/%5f/g, '_').replace(/%2e/g, '.')
    .replace(/%21/g, '!').replace(/%2a/g, '*').replace(/%28/g, '(').replace(/%29/g, ')');
  // encodeURIComponent 不會編碼 ~ ' ，與 .NET UrlEncode 一致處理
  raw = raw.replace(/'/g, '%27').replace(/~/g, '%7e');
  return crypto.createHash('md5').update(raw).digest('hex').toUpperCase();
}
function verifyMac(params) {
  if (!params || !params.CheckMacValue) return false;
  const a = Buffer.from(ecpayMac(params)), b = Buffer.from(String(params.CheckMacValue).toUpperCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 產生「跳轉到 7-11 電子地圖」的自動送出表單
function mapForm(extra, isMobile) {
  const fields = {
    MerchantID: MID(), LogisticsType: 'CVS', LogisticsSubType: SUBTYPE(), IsCollection: 'Y',
    ServerReplyURL: `${BASE()}/api/cvs/callback`, ExtraData: extra, Device: isMobile ? '1' : '0',
  };
  const inputs = Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${String(v).replace(/"/g, '&quot;')}">`).join('');
  return `<!DOCTYPE html><meta charset="utf-8"><title>前往選擇門市</title><p style="font-family:sans-serif;padding:20px">正在前往 7-11 門市地圖…</p><form id="f" method="post" action="${host()}/Express/map">${inputs}</form><script>document.getElementById('f').submit()</script>`;
}

// 查詢單筆貨態。回傳 { status, code, note } 或 null（無變化／無法查）
async function query(order) {
  if (provider() === 'manual') return null; // 手動模式：由後台逐筆更新
  if (provider() === 'mock') {
    const i = FLOW.indexOf(order.status);
    if (i >= 1 && i < 4) return { status: FLOW[i + 1], code: 'MOCK', note: '模擬貨態' };
    return null;
  }
  if (!order.logistics_id) return null; // 綠界查詢需要綠界物流交易編號 AllPayLogisticsID
  const p = { MerchantID: MID(), AllPayLogisticsID: order.logistics_id, TimeStamp: String(Math.floor(Date.now() / 1000)) };
  p.CheckMacValue = ecpayMac(p);
  const r = await fetch(`${host()}/Helper/QueryLogisticsTradeInfo/V5`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(p),
  });
  const res = Object.fromEntries(new URLSearchParams(await r.text()));
  if (!res.LogisticsStatus) return null;
  if (res.CheckMacValue && !verifyMac(res)) throw new Error('綠界回應檢查碼不符');
  return { status: CODE_MAP[res.LogisticsStatus] || null, code: res.LogisticsStatus, note: `綠界貨態 ${res.LogisticsStatus}` };
}

// 綠界主動通知（ServerReplyURL）→ { orderKey, status, code, note }
function parseNotify(body) {
  if (!verifyMac(body)) return null;
  return {
    logisticsId: body.AllPayLogisticsID, merchantTradeNo: body.MerchantTradeNo,
    status: CODE_MAP[String(body.RtnCode)] || null, code: String(body.RtnCode), note: body.RtnMsg || '',
  };
}

module.exports = { FLOW, TRACKING, provider, mapForm, query, parseNotify, verifyMac, ecpayMac, CODE_MAP };
