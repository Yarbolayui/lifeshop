# 生活用品商店 一鍵安裝（由 install.bat 啟動）
$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot
try { Start-Transcript -Path (Join-Path $PSScriptRoot 'install-log.txt') -Force | Out-Null } catch {}

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Fail($msg) {
  Say ''
  Say $msg 'Red'
  Say ''
  Say '安裝沒有完成。完整紀錄存在 install-log.txt，可以把它傳給協助你的人。' 'Yellow'
  try { Stop-Transcript | Out-Null } catch {}
  Read-Host '按 Enter 關閉'
  exit 1
}
function Node-Version {
  $v = (& node -v 2>$null)
  if (-not $v) { return $null }
  return [version]($v.Trim().TrimStart('v'))
}
$need = [version]'22.13.0'

Say '=================================================='
Say '  生活用品商店 一鍵安裝' 'Cyan'
Say '  會安裝：Node.js LTS、網站需要的全部套件'
Say '=================================================='
Say ''

if (-not (Test-Path 'package.json')) { Fail '找不到 package.json。請把整個網站資料夾解壓縮後，在資料夾裡執行 install.bat。' }

# ---------- 1. Node.js ----------
Say '[1/4] 檢查 Node.js ...' 'Cyan'
$ver = Node-Version
if (-not $ver -or $ver -lt $need) {
  if ($ver) { Say "目前的 Node.js 是 v$ver，網站需要 v$need 以上，準備升級 ..." 'Yellow' }
  else { Say '這台電腦還沒有 Node.js，準備自動安裝 Node.js LTS ...' 'Yellow' }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Start-Process 'https://nodejs.org/'
    Fail '這台電腦沒有 winget，無法自動安裝。請在剛打開的 nodejs.org 下載「LTS」版本安裝，裝好後再執行一次 install.bat。'
  }
  & winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  if ($ver) { & winget upgrade -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements }
  Refresh-Path
  $ver = Node-Version
  if (-not $ver) { Fail 'Node.js 已安裝，但這個視窗還讀不到。請關掉視窗，再執行一次 install.bat。' }
  if ($ver -lt $need) { Fail "Node.js 目前仍是 v$ver。請到 https://nodejs.org 下載 LTS 版本手動安裝後，再執行一次 install.bat。" }
}
Say "Node.js v$ver OK" 'Green'
Say ''

# ---------- 2. 套件 ----------
Say '[2/4] 安裝網站套件，大約需要 1 分鐘 ...' 'Cyan'
& npm.cmd install --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) {
  Fail @'
套件安裝失敗，常見原因：
  1. 網路不穩：確認網路正常後，再執行一次 install.bat
  2. 公司或學校網路擋住下載：請換個網路（例如手機熱點），或請 IT 開放 registry.npmjs.org
  3. 防毒軟體攔截：暫時關閉後再試一次
'@
}
& node -e "require('express');require('multer');require('cookie-session');require('dotenv');require('node:sqlite');console.log('ok')" 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail '套件裝好了，但載入時出錯。請把 install-log.txt 傳給協助你的人。' }
Say '全部套件 OK' 'Green'
Say ''

# ---------- 3. 資料夾 ----------
Say '[3/4] 建立資料夾 ...' 'Cyan'
New-Item -ItemType Directory -Force -Path 'data', 'uploads' | Out-Null
Say 'data、uploads 資料夾 OK' 'Green'
Say ''

# ---------- 4. 設定檔 ----------
Say '[4/4] 建立設定檔 .env ...' 'Cyan'
$local = Read-Host '這台電腦是用來「本機測試」的嗎？前台可以用測試帳號登入 (Y/N)'
if ($local -match '^[Yy]') { & node scripts/setup-env.js --local } else { & node scripts/setup-env.js }
Say ''

Say '=================================================='
Say '  安裝完成！' 'Green'
Say '  之後雙擊 start.bat 就能啟動網站'
Say '  前台：http://localhost:3000'
Say '  主後台：http://localhost:3000/admin'
Say '  代理後台：http://localhost:3000/agent（總部帳號 admin，密碼同後台密碼）'
Say '  LINE、綠界等設定：用記事本編輯 .env，說明見 README.md'
Say '=================================================='
try { Stop-Transcript | Out-Null } catch {}
Say ''
$go = Read-Host '要現在啟動網站嗎？(Y/N)'
if ($go -match '^[Yy]') { & (Join-Path $PSScriptRoot 'start.ps1') }
