# 新紀錄一次寫完 — 實作計畫

規格：`docs/superpowers/specs/2026-12-23-batch-adds-design.md`。每步先寫測試。

1. `addEntries`、`addCoursePlanRows`、`addPlanItems`：欄位和逐筆新增相同、順序固定、開資料庫的次數不隨筆數增加。
2. 接上 `copyCoursePlan`、`copyMonthlyPlan`、`aggregateCoursePlan` 與三個匯入預覽畫面。
3. 全部測試、真的檔案來回比對、真的瀏覽器量測，提交。
