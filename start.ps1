# 啟動網站（由 start.bat 啟動）
Set-Location -LiteralPath $PSScriptRoot
$Host.UI.RawUI.WindowTitle = '生活用品商店 - 執行中（關掉這個視窗，網站就會停止）'
if (-not (Test-Path 'node_modules')) {
  Write-Host '還沒安裝套件，請先執行 install.bat' -ForegroundColor Red
  Read-Host '按 Enter 關閉'; exit 1
}
$port = 3000
if (Test-Path '.env') {
  $m = Select-String -Path '.env' -Pattern '^PORT=(\d+)' | Select-Object -First 1
  if ($m) { $port = $m.Matches[0].Groups[1].Value }
}
Write-Host "網站啟動中 ..." -ForegroundColor Cyan
Write-Host "  前台：      http://localhost:$port" -ForegroundColor Cyan
Write-Host "  主後台：    http://localhost:$port/admin" -ForegroundColor Cyan
Write-Host "  代理後台：  http://localhost:$port/agent   （總部帳號 admin，密碼同後台密碼）" -ForegroundColor Cyan
Write-Host '關掉這個視窗，網站就會停止。' -ForegroundColor Yellow
Start-Process cmd -ArgumentList "/c timeout /t 3 /nobreak >nul & start http://localhost:$port" -WindowStyle Hidden
& node server.js
Read-Host '網站已停止，按 Enter 關閉'
