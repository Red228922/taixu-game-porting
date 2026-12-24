# 《太虛問道錄》Roblox 移植與跨平台同步技術分析

- 分析日期：2026-12-24
- 對象 Space：太虛問道錄（slug: `xiu-xian-fang-zhi-you-xi`）
- 目前版本：v43（Space 保留最近 10 個版本，v34 以前已不存在）
- 本次範圍：僅唯讀分析，未修改任何遊戲功能、美術、直式畫面與操作方式。

## 結論先行

1. 這是 Muse Space 專屬的 TypeScript 全端 Web 遊戲，與 Roblox Luau 沒有共用程式碼路徑。Roblox 版的 UI 與遊戲邏輯幾乎全部需要以 Luau 重寫。
2. 可共用的是「內容與數值」：事件文本、道具／裝備／功法／技能目錄、地區／敵人表、價格、境界門檻等，抽離成 JSON 後可作為跨平台單一真相來源；圖片素材可上傳 Roblox 資產庫再用。
3. 目前數值硬編碼在 TypeScript 原始碼中，尚無獨立 JSON 資料層，抽離是移植前唯一需要在 Muse 端做的準備工作。
4. 完整原始碼＋素材打包 ZIP 技術上可行（必須排除玩家存檔資料庫），但 Space 沒有現成的一鍵匯出功能，本次唯讀分析也無法實際打包；需要另開一個匯出任務執行。
5. 專案內沒有 Git、GitHub 串接、Webhook、Custom Connector 或發布觸發設定。Muse 有 GitHub 官方串接（帳號尚未連接），可用來把匯出的快照 commit 到 repo；但「發布新版自動觸發外部程式」不是平台內建功能，長期同步要靠外部流程（匯出快照 → GitHub → CI → Roblox 發布）。
6. 跨平台共用存檔（同一玩家 Muse／Roblox 進度互通）在現架構下不可行：兩邊身分系統不同、Space actions 不是公開 API。務實模式是「內容／數值單向同步、存檔各平台獨立」；若要互通需另建外部後端。

## 1. 遊戲架構分析

### 語言、框架、執行環境

- 語言：TypeScript / TSX，client 約 1.7 萬行、server 約 1.3 萬行，合計約 3 萬行。
- 前端：React 19.2.5、Tailwind CSS 4.1.13、@tanstack/react-query、lucide-react、recharts；直式手機 UI。
- 後端：Bun 1.3.10 執行 server actions；Drizzle ORM 0.45.2、zod 4.4.3；TypeScript 5.6.3。
- 平台：space.json 顯示 runtime=typescript、platformVersion 33、entry=client/dist/index.html。
- 注意：`@hatch/space-sdk` 與 lucide-react 是本機 `file:` 路徑依賴，匯出到外部環境無法直接安裝，需替換或移除；外部建置可行性未驗證。

### 原始檔案結構

```
client/
  build.mjs, index.html, tsconfig.json
  src/
    App.tsx (2041行)        主畫面與流程
    tabs.tsx (5248行)       五分頁主體
    events.ts (3988行)      事件內容
    game.ts (1454行)        遊戲目錄與數值
    ui.tsx (1191行)         共用 UI
    duel.tsx (884行)        切磋／五子棋
    breakthrough.tsx (720行) 突破／渡劫
    audio.ts (656行)        WebAudio 程序合成音樂音效
    market.tsx (399行)      坊市
    icons.tsx (270行)       sprite sheet 切格對應
    api.ts, main.tsx, theme.css, globals.d.ts
    assets/                 13 張 WebP + 9 個生成紀錄 JSON
server/
  tsconfig.json
  src/ (19 個模組)
    actions.ts (6282行)     56 個已發布 action 入口
    validate.ts (2124行)    存檔驗證
    tribulation.ts, market.ts, breakthrough.ts, progression.ts,
    duel.ts, aptitude.ts, equipment.ts, schema.ts (385行),
    aging.ts, codex.ts, cultivation.ts, duel.ts, facilities.ts,
    limited-events.ts, manuals.ts, pricing.ts, reincarnation.ts,
    sect-people.ts, sect-tasks.ts
drizzle/                    0001–0015 共 15 個 SQL migration
DATA-PLAN.md (296行), package.json, bun.lock, bunfig.toml,
space.json, tsconfig.base.json, icon.png
```

`audits/` 與 `.space-build*/` 是稽核截圖與建置產物，不屬原始專案。

### 功能清單（56 個 server action）

- 出生命格擲骰／揭曉／確認（初始免費＋每世免費重骰 3 次）。
- 存檔讀寫與伺服器驗證（savestate / getme）。
- 小境界突破、跨境界渡劫護體小遊戲（伺服器見證按壓結算）。
- 歷練探索 session、戰鬥 session、逃跑、戰敗結算。
- 改資質機緣、機緣秘籍（單次 token，伺服器擲稀有度）。
- 坊市 15 分鐘輪換、全域庫存買賣、願望清單。
- 宗門邀請／加入／開宗（四擇三）／設施建造（原有設施全弟子直接使用）／弟子堂互動／任務堂輪換任務。
- 裝備穿戴與跨境界反噬、鐵匠鍛造、洗髓丹製作與服用。
- 排行榜（只露名稱境界）、英靈榜、圖鑑收集紀錄。
- 非同步問道訊息與信箱；即時切磋與五子棋（WebRTC 信令＋伺服器同步備援）。
- 死亡結算／兵解／輪迴轉世／魂飛魄散／直接新人生。
- 歲末平安夜限定事件呈現與領取。

核心原則：關鍵擲骰與結算全在伺服器（渡劫、坊市庫存、機緣 token、死亡靈玉），前端只送意圖。移植時不可降級為 client 判定。

### 資料與存檔儲存方式

- SQLite `app.db`，共 20 張表（含 migration 表），15 個 migration 檔。
- `players`（目前 4 名玩家）：`state_json` 存整份角色文件，另有 `pending_fate_json`、`jade`、`free_rolls`、`codex_json` 與排行榜欄位（realm/power 等）。
- `player_reincarnation`：輪迴／魂魄／前世積累。
- `jade_ledger`：靈玉帳本（20 筆）。
- 伺服器權威狀態表：breakthrough_sessions、exploration_sessions、duels、challenges、messages、market_listings（272 筆）、market_wishlist、sect_offers、sect_task_claims、disciple_affinity、familiarity、hero_spirits、limited_event_claims、aptitude／fate_manual opportunities、ops（398 筆冪等操作紀錄）。
- 存檔寫入經 validate.ts 對照前一狀態與經過時間驗證，防偽造裝備／資源。

### 素材清單

- `client/src/assets/` 共 13 張 WebP：hero、map、sect、battle、tribulation 五張場景／主視覺；icons-equipment、icons-equipment-v2、icons-items、icons-skills、icons-skills-v2 五張圖示 sprite sheet；pingan-knot、spirit-stone、xisui-pill 三張小圖。另有根目錄 icon.png（空間圖示）。
- 沒有獨立音效檔或動畫檔：音樂音效由 audio.ts 以 WebAudio 即時合成；動畫為 React/CSS。
- 圖示以 sprite sheet 切格座標在 icons.tsx 對應，匯出時須一併保留對應表。

### 數值設定存放

角色／技能／道具／裝備／功法／心法／敵人／地區／事件（日常與歷練合計兩百餘個＋限定事件）／價格與機率，硬編碼於 client/src/game.ts、events.ts 及 server/src 各模組（market、pricing、equipment、manuals、facilities、progression 等），且 client 與 server 各有一份對應邏輯／驗證。沒有可直接共用的 JSON。

## 2. 完整專案匯出

可行範圍（依檔案清單推估，尚未實際打包驗證）：

- 應包含：client/、server/、drizzle/、DATA-PLAN.md、package.json、bun.lock、bunfig.toml、tsconfig、space.json、icon.png。素材約 8MB WebP。
- 必須排除：`app.db` 及 `-wal`／`-shm`（含 4 名玩家真實存檔、靈玉帳本、信箱與對戰紀錄，避免玩家資料外流）；資料庫僅匯出 schema 與 migrations。
- 必須排除：audits/、node_modules/、.space-build*/、client/dist、server/dist 等產物。
- 限制：Space 無一鍵匯出 ZIP 功能；artifact 匯出僅支援靜態頁面，本遊戲為全端 Space 不適用。本次唯讀分析不能產出 ZIP，實際打包需另開匯出任務並由你確認（該任務不應改動遊戲邏輯，但會產生新版本紀錄）。

## 3. 自動同步更新可行性

| 問題 | 結論 |
|---|---|
| GitHub Repository 串接 | Muse 有 GitHub 官方串接（官方 MCP server），可讀寫 repo 檔案、issue、PR；你的帳號目前尚未連接，連接後需在 GitHub App 選定可存取的 repo。 |
| API／Webhook／Custom Connector | 專案內無此設定；Space actions 是內部前後端介面，未顯示可供外部呼叫的公開端點或發布事件通知。Muse 可為外部服務建立 Custom Connector（API key／OAuth），但那是「Muse 呼叫外部」，不是「Space 發布時通知外部」。 |
| 確認發布後自動觸發外部程式 | 無平台內建發布觸發。替代做法：每次你確認發布後，由 agent 執行匯出快照、diff、commit 至 GitHub，再由 GitHub Actions 建置與發布 Roblox 版。觸發點是流程約定，不是即時事件。 |
| 版本號與檔案變更紀錄 | Space 保留最近 10 個版本（目前 v43，v34 以前已不存在），可取得每版的變更需求文字與時間；但沒有正式版本號檔案或逐檔 diff 紀錄。同步管線需自行以日期＋內容 hash 標版並產生變更清單。 |
| 自動同步程式碼與素材至 GitHub | 可行，但屬外部流程：agent 匯出快照 → 與上一版 diff → commit（需 GitHub 串接與寫入核准）→ CI。素材（WebP）可一併 commit；Roblox 資產上傳另走資產流程。 |

建議管線：

1. GitHub repo 採 Rojo 專案結構，存放共用 JSON 資料、Luau 程式、資產對照表。
2. Muse 端每次發布後，agent 匯出資料快照、產生變更清單與版本標記、commit 至 repo。
3. GitHub Actions 以 Rojo 建置 place，經 Roblox Open Cloud 發布（需先查證你的 Roblox 帳號 Open Cloud 權限與資產上傳流程，再承諾自動化程度）。
4. 圖片逐張上傳 Roblox 資產庫並過審，資產 ID 回寫對照表。

## 4. Roblox 移植準備

### 可共用 JSON 同步（抽離後）

- 事件文本與選項、結果分支參數。
- 道具／丹藥／裝備／法寶／功法／心法／技能目錄、價格、需求境界。
- 地區／敵人表、境界門檻與基礎數值表。
- 坊市商品池與上架機率、宗門／設施定義。
- 存檔 schema 欄位定義（供 DataStore 對照）。

做法：把 game.ts、events.ts 與 server 各模組的靜態目錄抽成共用 JSON，Muse 端 client 與 server 改讀同一份，並以既有 validate 行為做回歸驗證，確保 4 名玩家存檔不受影響。此 JSON 即跨平台單一真相來源；Roblox 端以 Luau ModuleScript 載入（或 HttpService 拉取，需評估快取與可用性）。

### 必須重寫 Luau

- 全部 UI：React/Tailwind → Roblox GUI；直式版面以 Scale／AnchorPoint 重排，保留五分頁（修／宗／緣／榜／包）與操作方式。
- 伺服器權威結算：擲骰／驗證／防作弊 → Roblox server script＋DataStore；坊市全域庫存與輪換需 MemoryStore／DataStore 或外部後端。
- 即時切磋／五子棋：WebRTC → RemoteEvent 同步。
- 渡劫護體小遊戲計時判定、歷練／戰鬥回合邏輯。
- 音效：WebAudio 合成 → Roblox Sound 資產，需重新製作／上傳。
- Sprite sheet：切格座標可匯出，但圖片需逐張上傳資產庫並過審；WebP 需轉檔（不覆蓋原圖）。

### 建議執行順序（每步需你確認）

1. 匯出任務：打包原始專案 ZIP（排除存檔與產物）＋本技術文件，交付下載。
2. 資料層抽離：功能凍結後把靜態目錄與數值抽成共用 JSON，Muse 端改讀同一份並回歸驗證。
3. 同步管線：連接 GitHub、建立 Rojo repo、約定發布後快照 commit 與 CI 發布流程；先查證 Roblox Open Cloud 權限。
4. Roblox 重寫：Luau 重建直式 GUI 與 server 結算，圖片上傳資產庫、音效重製；存檔兩平台獨立，內容／數值單向同步。

## 未驗證事項

- 匯出 ZIP 後能否在外部環境建置（`@hatch/space-sdk` 為本機 file: 依賴，外部可得性未驗證）。
- Muse 平台層級是否有未出現在專案中的發布通知功能；只能確認專案內無此設定。
- Roblox Open Cloud 發布 place／資產、HttpService、資產審核與轉檔要求，未在本次查證。
- 玩家 state_json 實際欄位未逐筆盤點；跨平台存檔遷移對照需另行進行。
