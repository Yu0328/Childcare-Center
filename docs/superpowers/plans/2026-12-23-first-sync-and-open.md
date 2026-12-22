# 第一次同步可續傳、開 App 先用快取 — 實作計畫

規格：`docs/superpowers/specs/2026-12-23-first-sync-and-open-design.md`。每步先寫會失敗的測試。

1. `tests/driveClient.test.js`、`src/sync/driveClient.js`：請求太多時等待後重試；重試用完才失敗；權限問題不重試。
2. `tests/syncEngine.test.js`、`src/sync/syncEngine.js`：分批下載並寫入；中斷後只抓剩下的；月計畫不切開；登入失效就停。
3. `tests/buildWeb.test.js`、`scripts/build-web.mjs`：先用自己的快取；預先下載清單拿掉兩個圖示。
4. `.github/workflows/mcp-image.yml`、`mcp/README.md`、`CLAUDE.md`：映像檔改手動，文件跟著改。
5. 全部測試、`npm run build:web`，用真的瀏覽器跑：慢網路打開、發布新版後會換新、填表中不換。
6. 合併到 `main`、推上去、確認部署。
