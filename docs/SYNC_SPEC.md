# 跨平台同步規範

## 目錄所有權

- `muse/`：Muse Space 原版備份（原始碼、素材、schema）。僅由 Muse 端同步流程寫入。
- `shared/`：跨平台共用 JSON 資料層。僅由 Muse 端抽取流程寫入，Roblox 端唯讀使用。
- `docs/`：技術文件與同步規範。
- `roblox/`、`scripts/`、`.github/workflows/`：由外部開發者維護，Muse 同步流程**不得覆蓋、刪除或改寫**其中任何檔案。

## 禁止上傳

真實玩家存檔（app.db 及 -wal/-shm）、個人資料、帳號憑證、API Key、Token、Session、cookie 或其他敏感資訊，一律不得進入 repo。資料庫僅同步 schema 與 migrations。

## 版本與變更紀錄

- `VERSION.json`：目前同步版本、來源 Space 版本、日期、內容 hash（抽取完成後填入）。
- `CHANGELOG.md`：每次同步記錄新增／修改／刪除項目。
- `MANIFEST.json`：檔案清單與素材對照表。

## 固定同步流程

1. Muse 端確認發布新版本後，匯出原始碼快照與 shared JSON。
2. 與上一版 diff，產生變更清單，更新 VERSION.json／CHANGELOG.md／MANIFEST.json。
3. 以 JSON Schema 驗證 shared/ 資料（ID 唯一、關聯完整、數值精度不變）。
4. Commit 至 GitHub（僅 muse/、shared/、docs/ 與根目錄版本檔）。
5. GitHub Actions（外部維護）建置並發布 Roblox 版。

## 已知限制（2026-12-24）

- GitHub connector 的 snapshot push 僅支援 UTF-8 文字檔，不支援二進位素材（WebP）。圖片同步需另行處理（例如 Git LFS／資產上傳流程／外部工具）。
- Muse Space 無一鍵匯出原始碼功能；完整備份需匯出任務產出快照後再同步。
