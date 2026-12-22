# 生活用品商店（正式版）

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Yarbolayui/lifeshop)

手機版購物前台，加上老闆用的後台。

- **前台**：LINE 登入、商品分類、規格選擇、購物車，結帳可選配送和付款方式，「我的訂單」可以看到貨態和匯款資訊。
- **配送／付款**：7-11 取貨（取貨付款或匯款）、宅配到府（貨到付款或匯款）、面交（付現或匯款），每種都能在後台開關、設定運費。**不申請綠界也能用。**
- **後台**：儀表板（營收、待出貨、熱銷排行、庫存不足、通知欄）、訂單管理、出貨單上傳、商品管理（含圖片上傳）、分類、公告彈窗、頂部跑馬燈、商店設定（運費、免運門檻、出貨截止時間）、LINE 通知設定與推播紀錄。
- **LINE 通知**：新訂單、每日出貨提醒、出貨完成、庫存不足、到店／取貨／逾期未取，用 LINE 官方帳號的 Messaging API 推播給老闆或出貨群組。
- **貨態追蹤**：上傳出貨單後，系統定時向綠界查詢貨態（也接收綠界的主動通知），自動更新訂單和買家頁面。

技術：Node.js 22.13 以上、Express、Node.js 內建的 SQLite（資料存在 `data/shop.db`，不用另外裝資料庫，也不需要編譯任何套件）。

---

## 1. 在自己電腦先跑起來（測試模式）

### Windows：一鍵安裝
1. 解壓縮整個資料夾。
2. 雙擊 **install.bat**。它會自動安裝 Node.js（還沒裝的話）和網站需要的全部套件，建立 `.env`、產生加密金鑰，並請你設定後台密碼。
3. 如果安裝失敗，資料夾裡會產生 **install-log.txt**，裡面是完整的安裝紀錄，方便查原因。
4. 之後每次要開網站，雙擊 **start.bat** 就好。瀏覽器會自動打開網站，關掉黑色視窗，網站就會停止。

### 手動安裝（Mac／Linux 或想自己來）
需要 Node.js 22.13 以上。

```bash
npm install
cp .env.example .env
```

編輯 `.env`，先改這幾項：

```
SESSION_SECRET=隨便打一長串英數字
ADMIN_PASSWORD=你的後台密碼
DEV_LOGIN=1            # 還沒有 LINE Login 時，用測試帳號登入
LOGISTICS_PROVIDER=manual
```

```bash
npm start
```

- 前台：http://localhost:3000
- 後台：http://localhost:3000/admin

第一次進後台，先到「付款與配送」：
1. 決定要開放哪些配送方式，並設定各自的運費。
2. 有開放匯款的話，填好銀行代碼、帳號、戶名。

---

## 付款與配送（不用綠界）

| 配送 | 可選付款 | 老闆怎麼出貨 | 貨態 |
|---|---|---|---|
| 7-11 取貨 | 取貨付款、匯款 | 買家自己填門市名稱和 6 碼店號，你用 7-11 交貨便（ibon／賣貨便）寄出 | 後台手動按「已到店」「已取貨」 |
| 宅配到府 | 貨到付款、匯款 | 用你配合的宅配公司寄 | 後台手動按「已送達」 |
| 面交 | 面交付現、匯款 | 地點由後台設定，買家在備註寫方便的時間 | 後台按「已完成」 |

**匯款流程**
1. 買家下單後，訂單頁會顯示你的匯款帳戶和金額，可以一鍵複製帳號。
2. 買家匯款後填寫帳號後五碼，你會收到 LINE 通知。
3. 到網銀確認入帳後，在後台訂單按「確認收到匯款」，再出貨。
4. 超過設定天數（預設 3 天）沒匯款的訂單，系統會自動取消並退回庫存。

**手機出貨**：在後台「訂單」，每筆待出貨訂單旁邊都有單號欄位，貼上單號按「出貨」就完成了，買家頁面會同步更新。一次要出很多筆時，再用「批次出貨」上傳 CSV。

> 宅配的貨到付款，要先跟宅配公司確認有沒有提供代收貨款服務。

---

## 2. 申請 LINE（兩個 channel）

到 [LINE Developers Console](https://developers.line.biz/console/) 建立一個 Provider，底下建兩個 channel。

### (a) LINE Login：給買家登入
1. 建立 **LINE Login** channel。
2. 「LINE Login」分頁的 Callback URL 填 `https://你的網址/auth/line/callback`。
3. 把 Channel ID、Channel secret 填進 `.env`：
   ```
   LINE_LOGIN_CHANNEL_ID=...
   LINE_LOGIN_CHANNEL_SECRET=...
   DEV_LOGIN=0
   ```
4. channel 要切成 **Published**，一般使用者才能登入。

### (b) Messaging API：通知老闆
1. 建立 LINE 官方帳號，並啟用 **Messaging API**。
2. 在 Messaging API 分頁發行 **Channel access token (long-lived)**，再到 Basic settings 複製 **Channel secret**：
   ```
   LINE_CHANNEL_ACCESS_TOKEN=...
   LINE_CHANNEL_SECRET=...
   ```
3. 取得推播對象的 ID：
   - **推給老闆本人**：Basic settings 最下方的 **Your user ID**（`U` 開頭）就是。老闆要先加這個官方帳號為好友。
   - **推給出貨群組**：Webhook URL 設成 `https://你的網址/webhook/line` 並開啟「Use webhook」。把官方帳號拉進群組，在群組裡隨便說一句話，伺服器的 log 就會印出 `groupId`（`C` 開頭）。
   ```
   LINE_PUSH_TO=Uxxxxxxxx,Cxxxxxxxx
   ```
4. 到後台「LINE 通知」按「發送測試訊息」，確認收得到。

> 推播會用到官方帳號的訊息額度。免費方案每月有一定的免費則數，超過要升級方案，請以 LINE 官方帳號目前公布的方案為準。

---

## 3. （選用）申請綠界物流：7-11 電子地圖選門市＋自動追蹤貨態

不申請也可以營業，貨態改成在後台手動更新。

1. 到 [綠界](https://www.ecpay.com.tw/) 申請會員並開通「物流整合」，取得 MerchantID、HashKey、HashIV。
2. `.env`：
   ```
   LOGISTICS_PROVIDER=ecpay
   ECPAY_MERCHANT_ID=...
   ECPAY_HASH_KEY=...
   ECPAY_HASH_IV=...
   ECPAY_STAGE=1                 # 先用測試環境，確定沒問題再改 0
   ECPAY_CVS_SUBTYPE=UNIMARTC2C  # 7-11 交貨便
   ```
3. 啟用後，結帳頁的「選擇取貨門市」會打開 7-11 電子地圖，選完自動帶回。

### 出貨流程
1. 後台「訂單」→ **下載待出貨清單 (CSV)**。
2. 在綠界建立物流訂單（交貨便）後，把**物流單號**和**綠界物流編號**（AllPayLogisticsID）填進 CSV 最後兩欄。
3. 後台「出貨單上傳」上傳這份 CSV。訂單會變成「已出貨」。
4. 系統每 `TRACKING_SYNC_MINUTES` 分鐘查一次貨態。如果建立物流單時把 ServerReplyURL 設成 `https://你的網址/api/logistics/notify`，綠界也會主動通知，更新會更即時。

貨態代碼對照放在 `lib/logistics.js` 的 `CODE_MAP`，內容依綠界文件的 7-ELEVEN 常見代碼（2030 到物流中心、2063/2073 到店、2067 已取件、2074 逾期未取）。其他代碼會記錄在訂單紀錄裡，需要的話可以自行增補。

> 查詢貨態一定要有「綠界物流編號」。只填物流單號的訂單，會顯示已出貨，但不會自動往下更新。

**上線前請在綠界測試環境走過一次完整流程**：選門市 → 建立物流單 → 上傳出貨單 → 收到貨態。

---

## 4. 部署上線

需要一台能長時間執行 Node.js 的主機，加上 HTTPS 網址。LINE 和綠界的回呼都必須是 https。

**選項 A：VPS（例如 GCP、Linode、台灣的雲端主機）**
```bash
git clone ... && cd lifeshop && npm install --omit=dev
cp .env.example .env   # 填好正式設定，BASE_URL 用正式網址
npm i -g pm2 && pm2 start server.js --name shop && pm2 save && pm2 startup
```
前面再架 Nginx 或 Caddy 做 HTTPS 反向代理（Caddy 會自動申請憑證）。

**選項 B：Render / Railway / Fly.io 這類平台**
- Start command 設 `npm start`，環境變數照 `.env.example` 在平台上設定。
- **一定要掛永久磁碟（Persistent Disk / Volume）**到專案的 `data/` 和 `uploads/`，不然每次重新部署，訂單和圖片都會消失。

### 備份
所有資料都在 `data/shop.db` 和 `uploads/` 資料夾。請定期備份這兩個地方，例如每天用 cron 複製一份到雲端硬碟。

---

---

## 代理系統（多層級經銷）

> **預設模式：只用代理系統。** 總部登入 `/agent` 後，「商品」「分類」分頁就能管理商品庫。網站首頁 `/` 會顯示總部在「我的連結」裡設為「網站首頁」的那個商店頁；還沒設定時，首頁會導向代理後台。
> 想恢復原本的主商店首頁（LINE 登入購物、主後台訂單），在環境變數加上 `MAIN_STORE=1` 即可。主後台 `/admin` 兩種模式都可以使用。

網址：`你的網址/agent`。總部帳號是 `admin`，密碼和 `ADMIN_PASSWORD` 相同；第一次啟動時自動建立，之後改密碼請在代理後台的「帳號」修改。

**總部忘記密碼**：把 `ADMIN_PASSWORD` 改成新密碼，再加上 `RESET_ADMIN_PASSWORD=1`，重新部署後就能用新密碼登入。**登入成功後請立刻刪掉 `RESET_ADMIN_PASSWORD`**，否則每次重啟都會把密碼重設回去。

- **樹狀層級**：A（總部）→ B → C → D…，每個人都可以新增自己的下線，每層人數不限。
- **看得到誰**：每個人只看得到自己和整條下線的拿貨價、售價、訂單，看不到上線。
- **拿貨價**：由上線替「直屬下線」逐項設定，不能低於上線自己的拿貨價。沒被設定拿貨價的商品，下線不能賣。
- **商店頁連結**：每個代理可以建立多個連結（`/s/xxxx`），一個連結放多項商品，可以自訂售價、顯示名稱和圖片；售價不能低於自己的拿貨價。
- **客人下單**：要先**用 LINE 登入**才看得到商品、才能下單（需設定 LINE Login；本機測試可用 `DEV_LOGIN=1`）。收件資料會自動記住；商店頁右上角的「我的訂單」可以查看自己在這家下過的單。訂單查詢網址（`/o/xxxx`）也必須用下單的 LINE 帳號登入才看得到。代理後台的訂單會顯示客人的 LINE 名稱。
- **出貨**：各代理處理自己的訂單，配送方式、運費和匯款帳戶在「收款設定」各自設定。上線只能查看下線的訂單，不能操作。
- **LINE 通知**：代理加官方帳號為好友，傳送「綁定 123456」（綁定碼在後台「帳號」頁），之後有新訂單和匯款回報就會通知他本人。前提是 LINE Developers 的 Webhook URL 已設成 `你的網址/webhook/line`，並開啟 Use webhook。
- **商品來源**：商品統一由總部在主後台（`/admin`）建立。總部登入代理後台時，右上角有「商品管理」按鈕可以直接進去。

---

## 交給老闆自己架站（Render 一鍵部署）

專案裡附了 `render.yaml`，老闆用手機點一個連結，Render 就會照設定建立網站：Node.js、付費 Starter 方案、1GB 永久磁碟（`/var/data`），並自動產生 `SESSION_SECRET`。部署時只會請他輸入後台密碼。網站網址會自動使用 Render 提供的 `RENDER_EXTERNAL_URL`，所以不用另外設定 `BASE_URL`。

**開發者要做的事（只需要一次）：**
1. 把整個專案上傳到 GitHub 的**公開** repo，例如 `你的帳號/lifeshop`。`.env`、`data/`、`uploads/` 已經被 `.gitignore` 排除，不會上傳密碼和資料。
2. 組出一鍵部署連結，傳給老闆：
   ```
   https://render.com/deploy?repo=https://github.com/Yarbolayui/lifeshop
   ```
3. 把《網路商店架站說明（老闆手機版）》一起給他。

**之後更新程式：** 推到 GitHub 後，請老闆在 Render 按 Manual Deploy → Deploy latest commit。資料存在永久磁碟上，重新部署不會遺失。

## 5. 上線前檢查

- [ ] `SESSION_SECRET` 改成長隨機字串，`ADMIN_PASSWORD` 改成強密碼
- [ ] `DEV_LOGIN=0`
- [ ] `BASE_URL` 是 https 正式網址
- [ ] LINE Login 的 channel 已 Published，Callback URL 正確
- [ ] 後台「發送測試訊息」收得到
- [ ] 綠界在測試環境走完一次完整流程後，才把 `ECPAY_STAGE` 改成 0
- [ ] 主機的 `data/`、`uploads/` 有永久保存和備份
- [ ] 網站有隱私權政策與退換貨說明（買家用 LINE 登入，並留下姓名、電話給物流）

## 檔案結構

```
server.js            伺服器與所有 API、排程（貨態同步、每日出貨提醒）
lib/db.js            資料表與預設設定
lib/line.js          LINE 推播、LINE Login
lib/logistics.js     綠界物流（電子地圖、貨態查詢、主動通知、檢查碼）與測試模式
public/index.html    買家前台
public/admin.html    老闆後台
public/style.css     共用樣式
```
