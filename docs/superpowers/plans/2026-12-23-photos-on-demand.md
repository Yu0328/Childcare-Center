# 照片打開才抓 — 實作計畫

規格：`docs/superpowers/specs/2026-12-23-photos-on-demand-design.md`。每步先寫測試。

1. `localSnapshot.js`：照片改用游標讀；修復舊資料的步驟抽成共用函式。
2. `photoSync.js`：近期判斷、記下檔案編號、單一交易寫入照片、`fetchReportPhotos`。
3. `storage/photoFetcher.js`：畫面用的入口（等待上限、剛失敗過不再等）；`wireSyncControls` 登入時接上、登出時拿掉。
4. 點滴分享分頁、匯出 Word。
5. `syncStateDb`／`syncEngine`：沒寫過就不重讀。
6. 全部測試、真的瀏覽器量記憶體與時間。
