# 每個 Google 帳號（和訪客）各一份資料 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 同一台裝置上，每個 Google 帳號和訪客各用自己的 IndexedDB 資料庫，換人登入不再把上一位的資料傳進新帳號的雲端。

**Architecture:** `dbCore.js` 改成「這個分頁目前用哪個資料庫」（`activeDbName`），預設仍是 `CENTER.dbName`，所以離線版和現有測試不受影響。新的 `src/storage/accounts.js` 在 localStorage 記「身分 → 資料庫」對照表、處理舊資料歸屬、訪客加入、清除。`wireSyncControls.js` 在登入／登出／打開網頁時呼叫它；app 已經畫出畫面後要換資料庫，就用現有的 `stashForReload` 帶著登入重新整理頁面，避免殘留畫面。

**Tech Stack:** 原生 JS、IndexedDB、Google Identity Services token flow、Drive v3 REST、vitest＋jsdom＋fake-indexeddb、Playwright（`npm install --no-save playwright`）。

**Spec:** `docs/superpowers/specs/2026-12-06-per-account-local-data-design.md`

## Global Constraints

- 育英的 `c-form-db`、`c-form-*` localStorage key、Drive 資料夾名稱**永不改名**。新 key 一律帶 `CENTER.storagePrefix`。
- 舊資料「從不搬內容，只改對照」；新帳號資料庫 `${CENTER.dbName}-u-${sub}`；新訪客資料庫 `${CENTER.dbName}-guest-${newUid()}`。
- 離線版（沒有 `gate`）不呼叫任何 accounts 函式，`activeDbName()` 恆為 `CENTER.dbName`。
- 身分用 userinfo 的 `sub`，不用雲端資料夾編號。
- 介面文字照 spec 原文（可微調標點，意思不變）；說明用白話，不用「dialog」等開發用語。
- 一個帳號的資料永遠不能傳進另一個帳號的雲端；任何流程都不能刪掉沒同步的資料。

## Review Focus

1. 已在用的裝置更新後第一次打開（Google 模式＋有 `SYNC_FOLDER_KEY`、離線）——應照舊顯示原本的資料，不可顯示空白。→ Task 2 測試 `migrate: google 模式且同步過 → 待認領，先照舊開舊資料庫`。
2. 同一位老師刪掉雲端資料夾後重新登入——不可被當成換人、不可清資料。→ Task 2 測試 `同一個 sub 再登入一律用原本的資料庫`（身分只看 sub）。
3. 第二個分頁換了身分——這個分頁不能開始寫進別人的資料庫。→ Task 1 測試 `activeDbName 是分頁自己的，不讀 localStorage`。
4. 一次儲存寫很多筆時，失效提醒只跳一次。→ Task 6 測試 `失效時連續寫入只跳一個提醒`。
5. 訪客加入時帳號舊資料還沒同步——不可刪掉帳號舊資料。→ Task 2 測試 `adoptGuest：帳號舊資料庫有沒同步的資料時拒絕`。

---

### Task 1: dbCore 依分頁決定資料庫；同步資料夾 key 依資料庫分開

**Files:**
- Modify: `src/storage/dbCore.js`（`openDatabase`、新增匯出）
- Modify: `src/storage/db.js:47-54`（`clearAllData`）
- Modify: `src/storage/syncStateDb.js:48-63`
- Test: `tests/dbCore.test.js`、`tests/syncStateDb.test.js`

**Interfaces:**
- Produces:
  - `activeDbName(): string`：預設 `CENTER.dbName`。
  - `setActiveDbName(name: string): void`
  - `withDatabase(name: string, fn: () => Promise<T>): Promise<T>`：執行 `fn` 期間 `activeDbName()` 回傳 `name`，結束後（含丟錯）還原。用來讀別份資料（未同步數、訪客指紋）。shortcut 註解：同時有別的寫入會寫錯庫，只在首頁、不同步時呼叫。
  - `deleteDatabase(name: string): Promise<void>`（`clearAllData` 改為 `deleteDatabase(activeDbName())`）。
  - `syncFolderKey(dbName = activeDbName()): string`：`dbName === CENTER.dbName` 回傳原本的 `SYNC_FOLDER_KEY`（育英 `c-form-sync-folder-id` 不變），否則 `${SYNC_FOLDER_KEY}:${dbName}`。`bindSyncStateToFolder` 改用它。
  - `readSyncFolderId(dbName?): string|null`、`clearSyncFolderId(dbName): void`。

- [ ] **Step 1: 寫失敗測試**
  - `activeDbName 預設是 CENTER.dbName`
  - `setActiveDbName 後讀寫進另一個資料庫`：在 `x-db` 加一位幼兒 → 切回預設 `listChildren()` 長度 0 → 切到 `x-db` 長度 1。
  - `withDatabase 結束（含丟錯）後還原`
  - `activeDbName 是分頁自己的，不讀 localStorage`：改 localStorage 任意 key 不影響 `activeDbName()`。
  - `syncFolderKey：舊資料庫沿用原 key，其他加後綴`；`bindSyncStateToFolder 只清目前資料庫的同步紀錄`。
- [ ] **Step 2:** `npx vitest run tests/dbCore.test.js tests/syncStateDb.test.js` → FAIL
- [ ] **Step 3:** 實作上述介面。
- [ ] **Step 4:** `npx vitest run tests/` → 全部 PASS（現有測試不應受影響）。
- [ ] **Step 5:** commit `feat(storage): 資料庫依分頁決定，同步資料夾 key 依資料庫分開`

### Task 2: accounts.js——對照表、舊資料歸屬、訪客加入、清除

**Files:**
- Create: `src/storage/accounts.js`
- Test: `tests/accounts.test.js`

**Interfaces:**
- Consumes: Task 1 全部；`readSyncMode` from `src/sync/googleAuth.js`；`newUid`。
- 儲存：localStorage `${CENTER.storagePrefix}-accounts` = JSON `{ identity, guestDb, pendingDb, users: { [sub]: { dbName, name, declinedGuest } } }`。`identity` 為 `'guest'`、`'pending'`（待認領舊資料）或某個 sub。
- Produces:
  - `initAccounts(): void`：第一次（沒有對照表）時遷移，然後 `setActiveDbName(dbForIdentity())`。遷移：`readSyncMode() === 'google'` 且 `readSyncFolderId(CENTER.dbName)` 有值 → `{ identity: 'pending', pendingDb: CENTER.dbName, guestDb: 新訪客名 }`；否則 → `{ identity: 'guest', guestDb: CENTER.dbName, pendingDb: null }`。之後每次只讀表。
  - `currentIdentity(): string`、`dbForIdentity(identity = currentIdentity()): string`
  - `useGuest(): string`：identity 改 `'guest'`，回傳訪客資料庫名（**不**呼叫 setActiveDbName，由呼叫者決定要不要重新整理）。
  - `claimAccount({ sub, name, ownsFolder }): Promise<{ dbName: string, isNew: boolean }>`：已有 → 更新 name；否則若有 `pendingDb` 且 `await ownsFolder(readSyncFolderId(pendingDb))` → 接手 pendingDb、`pendingDb = null`；否則新開 `${CENTER.dbName}-u-${sub}`（`isNew: true`）。identity 設為 sub。`ownsFolder` 丟錯（離線等）時視為不歸他。
  - `guestDecision(sub, fingerprint): 'ask' | 'skip'`、`declineGuest(sub, fingerprint)`：指紋相同且被拒絕過 → `'skip'`。
  - `adoptGuest(sub, { accountUnsynced: number }): Promise<'adopted' | 'blocked'>`：`accountUnsynced > 0` → `'blocked'`，什麼都不動。否則：帳號原本的資料庫（若有、且不是 guestDb）`deleteDatabase` 並清它的資料夾 key；`users[sub].dbName = guestDb`；`guestDb = 新訪客名`。（之後的同步：資料夾不同 → `bindSyncStateToFolder` 清紀錄、走第一次同步，依自然鍵跟雲端合併，衝突照現有畫面——這就是 spec 的「同第一次同步」。代價是重新從雲端下載該帳號資料。）
  - `clearAccount(sub): Promise<void>`：`deleteDatabase(users[sub].dbName)`、清資料夾 key、刪除 `users[sub]`、identity 改 `'guest'`。
  - `otherAccounts(sub): Array<{ sub, name, dbName }>`

- [ ] **Step 1: 寫失敗測試**（每個用 fake-indexeddb，`beforeEach` 清 localStorage）
  - `migrate: 沒同步過 → 舊資料庫當訪客`
  - `migrate: 訪客模式但同步過 → 舊資料庫當訪客`
  - `migrate: google 模式且同步過 → 待認領，先照舊開舊資料庫`（`activeDbName() === CENTER.dbName`，`useGuest()` 回傳的名字 ≠ `CENTER.dbName`）
  - `claimAccount：擁有資料夾的帳號接手舊資料庫`、`claimAccount：資料夾不符 → 新資料庫，舊的繼續待認領`、`claimAccount：ownsFolder 丟錯當作不符`
  - `同一個 sub 再登入一律用原本的資料庫`（即使 `readSyncFolderId` 已變）
  - `guestDecision：拒絕過且指紋相同不再問，指紋變了再問`
  - `adoptGuest：帳號舊資料庫有沒同步的資料時拒絕`（回 `'blocked'`，兩個資料庫內容都還在）
  - `adoptGuest：訪客資料庫歸帳號，帳號舊資料庫被刪，訪客換新空資料庫`
  - `clearAccount：刪資料庫、移出對照表、回到訪客`
- [ ] **Step 2:** `npx vitest run tests/accounts.test.js` → FAIL
- [ ] **Step 3:** 實作。
- [ ] **Step 4:** `npx vitest run tests/accounts.test.js` → PASS
- [ ] **Step 5:** commit `feat(storage): 每個帳號和訪客各一份資料庫的對照表`

### Task 3: 未同步筆數與訪客指紋

**Files:**
- Create: `src/sync/unsynced.js`
- Test: `tests/unsynced.test.js`

**Interfaces:**
- Consumes: `withDatabase`、`readLocalSnapshot`、`readSyncState`、`listTombstones`、`planSync`。
- Produces:
  - `countUnsynced(dbName: string): Promise<number>`：在 `withDatabase(dbName)` 裡，把同步紀錄當成雲端（`cloud = state 中非 photo 的 { hash, fileId }`）跑 `planSync`，筆數 = `creates + uploads + merges + trashes`，再加上本機有 `photoUid` 但同步紀錄沒有它的照片數。不需要網路。
  - `guestSummary(dbName): Promise<{ childCount: number, recordCount: number, fingerprint: string }>`：fingerprint = 所有 `uid:hash` 排序後串接再 `hashPayload`。

- [ ] **Step 1: 寫失敗測試**：`剛同步完是 0`（用 `writeSyncState` 寫入跟目前 hash 相同的紀錄）、`改過一筆是 1`、`新增一筆是 1`、`刪除留下墓碑算 1`、`有沒上傳的照片會算進去`、`guestSummary 內容不變指紋不變，改一筆指紋就變`、`不影響目前分頁的 activeDbName`。
- [ ] **Step 2:** 跑 → FAIL
- [ ] **Step 3:** 實作。
- [ ] **Step 4:** 跑 → PASS
- [ ] **Step 5:** commit `feat(sync): 計算某份資料還沒同步的筆數`

### Task 4: 登入回傳 sub、確認資料夾擁有者、自動續期

**Files:**
- Modify: `src/sync/googleAuth.js`（`signIn`、新增 `renewIfExpiringSoon`）
- Modify: `src/sync/driveClient.js`（新增 `ownsFolder`）
- Test: `tests/googleAuth.test.js`、新增 `tests/driveClient.test.js` 的對應案例（若無此檔就建立）

**Interfaces:**
- Produces:
  - `auth.signIn(): Promise<{ name: string, sub: string }>`
  - `auth.renewIfExpiringSoon(expectedSub: string): boolean`：**必須同步**呼叫 `tokenClient.requestAccessToken({ prompt: '', login_hint: expectedSub })`（才算在點按當下）；條件：有 token、剩 < `RENEW_BEFORE_MS = 10 * 60000`、沒有進行中的請求、tokenClient 已就緒。回傳是否發出。回來的 token 先存在暫存，`fetchUserInfo` 的 sub === expectedSub 才換上新 token 與到期時間；不同或失敗就丟掉、保留舊的，不丟錯。
  - `drive.ownsFolder(folderId: string|null): Promise<boolean>`：`GET files/{id}?fields=id,ownedByMe`，200 且 `ownedByMe` → true；404 → false；`folderId` 空 → false。垃圾桶裡的檔案 `files.get` 照樣回得到，不用額外處理。

- [ ] **Step 1: 寫失敗測試**：`signIn 回傳 sub`；`renewIfExpiringSoon：還很久才到期不發`；`剩 9 分鐘時發出 prompt 空字串的請求`；`回來的是別的帳號就不換 token`；`ownsFolder：ownedByMe true / 404 false / 空值 false`。
- [ ] **Step 2:** 跑 → FAIL
- [ ] **Step 3:** 實作。
- [ ] **Step 4:** 跑 → PASS
- [ ] **Step 5:** commit `feat(sync): 登入記帳號編號、確認資料夾擁有者、快到期時續期`

### Task 5: 提示視窗與登入畫面文字

**Files:**
- Create: `src/ui/accountPrompts.js`
- Modify: `src/ui/signInChoiceView.js`（Google 按鈕標題）
- Test: `tests/accountPrompts.test.js`、`tests/signInChoiceView.test.js`

**Interfaces:**
- Produces:
  - `askChoice({ title?: string, message: string, buttons: Array<{ label: string, value: string, primary?: boolean, danger?: boolean }> }): Promise<string>`：沿用 `monthlyPlanNotice.js` 的 `<dialog class="form-popup ...">`、`lockBodyScroll`/`unlockBodyScroll`；關閉（× 或背景）回傳 `'cancel'`。全部提示都用它，文字由 Task 6 帶入。
  - 登入畫面：上次登入過（`readSyncMode() === 'google'` 且 `readDisplayName()` 非空）時，Google 按鈕標題為 `使用 Google 登入（${name}）`，否則維持 `使用 Google 登入`。

- [ ] **Step 1: 寫失敗測試**：`按哪個按鈕就回傳它的 value`、`按 × 回傳 cancel`、`關閉後 dialog 從頁面移除`、`登入畫面顯示上次登入的名字`。
- [ ] **Step 2:** 跑 → FAIL
- [ ] **Step 3:** 實作。
- [ ] **Step 4:** 跑 → PASS
- [ ] **Step 5:** commit `feat(ui): 帳號相關提示視窗，登入按鈕顯示上次的名字`

### Task 6: 把流程接進 wireSyncControls

**Files:**
- Modify: `src/sync/wireSyncControls.js`
- Modify: `scripts/build-web.mjs`（若需傳入 `reload`；預設 `() => location.reload()`）
- Test: `tests/wireSyncControls.test.js`

**Interfaces:**
- Consumes: Task 1–5 全部；`isAtHome` from `src/app.js`。
- `wireSyncControls` 新增可注入參數 `reload = () => location.reload()`、`ask = askChoice`（測試用）。`createDrive` 的回傳要有 `ownsFolder`。
- 內部狀態 `entered`（`onDone` 呼叫後為 true）。`switchTo(dbName)`：`dbName === activeDbName()` → 不動；`!entered` → `setActiveDbName(dbName)`；否則 `auth.stashForReload(); reload()`。

行為（文字照 spec）：
- **gate 開頭** `initAccounts()`。選擇畫面按訪客 → `switchTo(useGuest())`（`!entered`，直接換）。
- **登入（選擇畫面、訪客標頭的登入、登入已失效的重新登入、提示裡的「重新登入並同步」都走同一個 `signInFlow()`）**：
  1. 已進入 app 且不在首頁 → `ask` 「請先儲存或放棄目前的修改，回到首頁後再登入。」〔我知道了〕，結束（在跳 Google 視窗之前檢查）。
  2. `{ sub, name } = await auth.signIn()`；`{ dbName } = await claimAccount({ sub, name, ownsFolder: drive.ownsFolder })`。
  3. 訪客資料庫 ≠ dbName 且 `guestSummary` 有資料且 `guestDecision === 'ask'` → `ask` 「這台裝置上有未登入時建立的資料（N 位幼兒），要加入你的帳號嗎？」〔加入我的帳號〕〔不加入〕。加入 → `adoptGuest(sub, { accountUnsynced: isNew ? 0 : await countUnsynced(dbName) })`；`'blocked'` → `ask` 「你在這台裝置上的資料還沒同步完成，暫時無法加入，下次登入會再詢問。」；成功後 dbName 改為 `dbForIdentity()`。不加入 → `declineGuest`。
  4. 對 `otherAccounts(sub)` 逐一 `countUnsynced`，有 > 0 的 → `ask` 「王老師有 3 筆資料還沒同步，存在這台電腦上，請轉告王老師回這台電腦登入一次。」（多人就各一行）〔我知道了〕。
  5. `switchTo(dbName)`；沒有重新整理的話 `startSyncing()`。
- **登出**：不在首頁 → 同步驟 1 的提示（「…回到首頁後再登出。」）。`n = await countUnsynced(activeDbName())`：
  - `n > 0` → 「還有 N 筆資料沒同步，要先重新登入同步嗎？」〔重新登入並同步〕〔仍要登出〕〔取消〕。重新登入並同步：登入有效就 `engine.runSync()`，否則 `signInFlow()`。
  - `n === 0` → 「要登出嗎？」〔登出〕〔登出並清除這台裝置上我的資料〕〔取消〕。清除 → 二次確認「確定要清除王老師在這台裝置上的資料嗎？雲端上的資料不受影響，下次在這台裝置登入會重新下載。」〔清除〕〔取消〕→ `clearAccount(sub)` → 「已清除這台裝置上王老師的資料。雲端上的資料都還在，下次在這台裝置登入會重新下載。」〔確定〕。
  - 登出（含清除）最後：`auth.signOut()`、停止同步、`switchTo(useGuest())`；沒重新整理的話 `paintHeader('guest')`。
- **自動續期**：`document` capture 階段的 `click` 監聽（跟 `wireListenersOnce` 一起註冊一次），`syncing` 時呼叫 `auth.renewIfExpiringSoon(currentIdentity())`。
- **失效提醒**：寫入監聽裡，若 `!auth.isSignedIn()` 或狀態是 `AUTH_EXPIRED`，且目前沒有這個提醒開著 → `ask` 「登入已失效，這筆資料已存在這台裝置上，但還沒同步到雲端。」〔重新登入並同步〕〔稍後再說〕。

- [ ] **Step 1: 寫失敗測試**（沿用此檔的 fake auth/engine；fake auth 的 `signIn` 回傳 `{ name, sub }`，fake drive 給 `ownsFolder`；`ask` 注入成依序回傳預設答案的假函式並記錄訊息）
  - `A 登入登出後 B 登入，B 看不到 A 的幼兒`
  - `登出回到訪客資料庫，A 的資料還在 A 那份`
  - `選擇畫面按訪客改用訪客資料庫`
  - `訪客有資料時登入會問，加入後帳號看得到訪客的幼兒`、`選不加入後再登入不再問`
  - `B 登入時 A 有沒同步的資料會提醒，B 照常進入`
  - `重新登入選到別的帳號 = 換人`（已進入 app → 呼叫注入的 reload）
  - `不在首頁時按登出只提醒、不登出`
  - `有沒同步的資料時登出提示不提供清除`
  - `登出並清除要二次確認，取消就什麼都不刪`、`確認清除後資料庫被刪並告知`
  - `失效時連續寫入只跳一個提醒`
  - `已同步的帳號 click 時會呼叫 renewIfExpiringSoon`
  - 更新既有測試中 fake auth/drive 的回傳形狀，其餘既有測試維持通過。
- [ ] **Step 2:** `npx vitest run tests/wireSyncControls.test.js` → FAIL
- [ ] **Step 3:** 實作。
- [ ] **Step 4:** `npx vitest run tests/` → 全部 PASS
- [ ] **Step 5:** commit `feat(sync): 登入、登出、換人時各用自己的資料`

### Task 7: 操作說明

**Files:**
- Modify: `src/ui/helpContent.js`（約 797 行「登出」的 note 與示範圖；`HELP_VIDEO_OUTDATED` 加入登入／登出章節的 id）
- Test: `tests/helpContent.test.js`（若有既有檢查就跟著改）

- [ ] **Step 1:** 把 note 改成：「登入 Google 後，上方就不會有「備份」按鈕，資料會自動同步。按「登出」會停止同步，這台裝置上你的資料不會刪除；也可以選「登出並清除這台裝置上我的資料」（雲端上的資料不受影響）。換其他帳號登入時，會顯示該帳號自己的資料；登出後看到的是未登入時的資料。」示範圖若畫到登出按鈕的後續畫面，加上新的選項。
- [ ] **Step 2:** 找出影片中講登入／登出的章節 id，加進 `HELP_VIDEO_OUTDATED`。
- [ ] **Step 3:** `npx vitest run tests/` → PASS
- [ ] **Step 4:** commit `docs(操作說明): 換帳號與登出並清除`

### Task 8: 真瀏覽器整體驗證

**Files:**
- Create（不 commit 進 src）：scratchpad 下的 Playwright 腳本，參考 `video/lib/` 的假 Google／假 Drive 注入方式。

- [ ] **Step 1:** `npm run build:web`，起靜態伺服器，`npm install --no-save playwright`。
- [ ] **Step 2:** 腳本跑：先用「更新前」狀態（只有 `c-form-db`、Google 模式、有資料夾 key）打開 → 確認看到舊資料；A 登入（ownsFolder true）→ 新增幼兒 → 登出 → 訪客看不到 A 的幼兒 → 訪客新增一位 → B 登入 → 被問加入、選不加入 → B 看不到 A、也看不到訪客的幼兒 → B 登出 → A 登入 → 看到 A 自己的。全程比對畫面上的幼兒名單。
- [ ] **Step 3:** 再跑「登出並清除」：二次確認、清除後的告知、重新登入從假 Drive 下載回來。
- [ ] **Step 4:** 記錄結果；自動續期的小視窗行為無法用假 Google 驗證，回報使用者需在 iPhone Safari／Android Chrome 真機確認。
