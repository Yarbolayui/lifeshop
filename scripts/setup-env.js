// 由 install.bat 呼叫：建立 .env、產生加密金鑰、設定後台密碼
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const root = path.join(__dirname, '..');
const envFile = path.join(root, '.env');
const example = path.join(root, '.env.example');
const local = process.argv.includes('--local');

if (!fs.existsSync(envFile)) {
  fs.copyFileSync(example, envFile);
  console.log('已建立 .env 設定檔');
} else {
  console.log('.env 已存在，只補上還沒設定的項目');
}
let env = fs.readFileSync(envFile, 'utf8');
const set = (key, val) => {
  const re = new RegExp(`^${key}=.*$`, 'm');
  env = re.test(env) ? env.replace(re, `${key}=${val}`) : env + `\n${key}=${val}\n`;
};
const get = key => (env.match(new RegExp(`^${key}=(.*)$`, 'm')) || [])[1] || '';

if (!get('SESSION_SECRET') || /請換成/.test(get('SESSION_SECRET'))) {
  set('SESSION_SECRET', crypto.randomBytes(32).toString('hex'));
  console.log('已自動產生 SESSION_SECRET');
}
if (local) {
  set('BASE_URL', '');
  set('DEV_LOGIN', '1');
  console.log('本機測試模式：買家可以用測試帳號登入（DEV_LOGIN=1）。正式上線前記得改回 0。');
}

const done = () => { fs.writeFileSync(envFile, env.replace(/\r?\n/g, '\r\n')); };
if (!get('ADMIN_PASSWORD') || /請換成/.test(get('ADMIN_PASSWORD'))) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('請設定後台登入密碼（至少 8 個字，直接按 Enter 可稍後再設定）：', ans => {
    rl.close();
    const pw = ans.trim();
    if (pw.length >= 8) { set('ADMIN_PASSWORD', pw); console.log('後台密碼已設定'); }
    else console.log('⚠ 沒有設定後台密碼（或少於 8 個字），之後請用記事本打開 .env 修改 ADMIN_PASSWORD');
    done();
  });
} else done();
