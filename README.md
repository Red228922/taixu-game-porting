# taixu-game-porting

《太虛問道錄》Roblox 移植用快照（清理版）。來源：Muse Space v43 匯出 1.0.0。

- `muse/`：經安全清理的 Muse 原始碼（React/Tailwind/TypeScript 前端、Bun server actions、SQLite schema 與 migrations）。
- `shared/`：跨平台共用 JSON 資料與 Schema。
- `assets/manifest.json`：素材對照表（圖片本體未包含，見 EXCLUDED.md）。
- `docs/`：Roblox 移植技術分析、同步規範、伺服器驗證介面規格。
- `VERSION.json` / `CHANGELOG.md` / `MANIFEST.json`：版本與清單。

本 repo 未附開源授權；內容僅供專案移植開發使用。
