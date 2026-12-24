# 排除檔案清單及原因

本移植快照自私人專案 `Red228922/taixu-game` 匯出 1.0.0（來源 Space v43）清理而來，不繼承其 Git 歷史。以下內容未包含：

| 排除項目 | 原因 |
|---|---|
| `muse/DATA-PLAN.md` | 含協作者姓名、開發紀錄與已知漏洞／防作弊細節 |
| `muse/AGENTS.md` | 平台內部操作文件 |
| `muse/server/src/validate.ts` | 防作弊實作細節；以 `docs/SERVER_VALIDATION_SPEC.md` 介面規格取代 |
| `muse/bun.lock` | 含本機絕對路徑與內部套件位置 |
| `assets/base64/*.b64`（14 項） | 圖片公開散布權利未確認；僅保留 `assets/manifest.json` 與 `shared/assets-map.json` 對照表 |
| 玩家存檔資料庫（app.db 等） | 真實玩家資料，永不上傳 |
| 素材生成中繼資料（media-generation-*.json） | 含內部識別碼 |
| 建置產物、node_modules、稽核截圖 | 非原始碼 |

另已匿名化協作者姓名與署名、清除本機絕對路徑與私人 SDK 路徑（改為 vendor/ 佔位）。未添加任何開源授權。

## 對 Roblox 移植的影響

- 圖片素材需另行取得授權或重新製作；manifest 保留檔名、尺寸、hash 與引用位置可對照。
- 防作弊門檻與速率需依介面規格自行設計。
- 依賴需自行安裝公開版本；內部 SDK 需以 Roblox 對應機制取代。
