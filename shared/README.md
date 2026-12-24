# shared/ 跨平台共用資料層

本目錄存放自 Muse 版《太虛問道錄》抽取的標準 JSON，作為 Muse 與 Roblox 的單一真相來源。抽取原則：保留原始 ID、資料關聯與數值精度，不擅自修改遊戲平衡；不修改現有 Muse 遊戲。

規劃檔案：
- `realms.json`：修仙境界及突破條件
- `characters-enemies.json`：角色及敵人資料
- `techniques-skills.json`：功法、心法及技能
- `items-equipment.json`：道具、丹藥及裝備
- `shop-prices.json`：商店及價格
- `events.json`：事件及奇遇
- `tasks-rewards.json`：任務及獎勵
- `combat-formulas.json`：戰鬥公式與數值設定
- `balance.json`：遊戲平衡參數
- `assets-map.json`：素材對照表（原始檔名、sprite 切格、Roblox 資產 ID 待填）

狀態：已於 2026-12-24 自 Muse v43 抽取填入實際資料（每份含 _meta 版本與來源）。驗證規格見 `schema/catalog.schema.json`，詳見根目錄 EXPORT_REPORT.md。
