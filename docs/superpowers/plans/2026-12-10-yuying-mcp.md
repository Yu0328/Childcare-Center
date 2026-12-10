# 育英 MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A remote MCP server (Streamable HTTP, bearer-key auth) that lets an AI read and write the 育英 app's data by running the app's own `src/` storage/domain/export/sync code in Node against an in-memory IndexedDB that syncs with the user's Google Drive.

**Architecture:** `mcp/server.mjs` hosts the MCP endpoint. A *session* (`mcp/session.mjs`) owns the in-memory database (fake-indexeddb), the app's real sync engine (`src/sync/syncEngine.js`) driven by the app's real Drive client with a refresh-token auth and a photo-hiding wrapper, a one-at-a-time queue, and the undo log. Tools are plain objects `{ name, description, input, kind, run }` that call existing `src/` functions; the server wraps every write with recording, undo-log saving, an awaited sync, conflict and 今天／今日 reporting.

**Tech Stack:** Node 24, `@modelcontextprotocol/sdk` + `zod` (devDependencies), `fake-indexeddb` (already a devDependency), vitest, Docker → ghcr.io → Azure Container Apps.

**Spec:** `docs/superpowers/specs/2026-12-10-yuying-mcp-design.md`

## Global Constraints

- Nothing under `site/`, `dist/`, `scripts/build*.mjs`, `.github/workflows/deploy.yml` changes behaviour. The only `src/` change is `setWriteRecorder` in `src/storage/dbCore.js` (no-op unless set).
- Tool inputs refer to records by **`uid`** only (local `id`s change on every restart). Outputs include `uid`.
- Not exposed as tools: delete child, delete whole 總表／適性紀錄／月計畫, import backup, clear data, add/delete/reorder 點滴分享 photos.
- Photos never reach the AI and are never uploaded or trashed by the server.
- Every write awaits a completed sync before returning. If sync fails, a write tool returns an error and does nothing further; a read returns data with `stale: true` and the reason.
- Conflicts resolve to the cloud (teacher's) side: `resolveConflicts` returns `choice: 'cloud'` for every conflict.
- Freshness: reads trigger a sync unless the last successful sync finished < 60 000 ms ago.
- Undo log lives in Drive folder `育英MCP/復原紀錄`, one JSON file per write, pruned after 30 days. Exports go to `育英MCP/匯出`.
- 今天／今日: use `TODAY_WORDS` from `src/domain/findTodayWords.js`; warn, never block.
- Env vars: `MCP_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `PORT` (default `3000`).
- Never read `references/` or backup JSONs; tests use fictional names only.
- Run tests with `npx vitest run tests/` (worktree copies double the count otherwise).

## Review Focus

1. **Restart between AI turns** — Muse remembers a uid from yesterday; the container restarted overnight. Expected: the tool finds the record by uid after the fresh initial sync. Test in Task 4 (`uid 在重開後仍找得到`).
2. **Undo after a restart** — undo record written by a previous process holds refs as uids, not local ids. Expected: undo still restores correctly. Test in Task 3 (`復原紀錄用 uid 存參照`).
3. **Highlight entry edit with photos never downloaded** — caption edit on an entry whose photos have no bytes locally. Expected: caption saves, the uploaded payload still lists every photo descriptor, nothing is trashed. Test in Task 6.
4. **Two tool calls arriving at once** (Muse sometimes calls in parallel). Expected: they run one after another; neither sees a half-written state. Test in Task 2 (`同時兩個呼叫依序執行`).
5. **Sync fails mid-write** (Drive 5xx / token revoked). Expected: write tool reports failure plainly; the undo record is still saved so the local change can be found. Test in Task 2.

---

## File Structure

```
mcp/
  env.mjs            Node shims: localStorage, FileReader, fake-indexeddb. Imported first by everything.
  google.mjs         Refresh-token access-token provider; MCP-folder helpers (育英MCP/匯出, 復原紀錄).
  session.mjs        createSession(): drive client + photo-hiding wrapper + sync engine + queue + freshness.
  records.mjs        uid<->id lookups; toPortable/fromPortable (serializeRecord/deserializeRecord).
  undo.mjs           Recorder + undo log store (Drive / memory) + undo algorithm.
  tools/read.mjs     Read tools.
  tools/forms.mjs    幼兒 + 總表 write tools.
  tools/reports.mjs  適性紀錄 write tools.
  tools/plans.mjs    月計畫 write tools.
  tools/compound.mjs 彙整、套用課程計畫、套用月計畫、匯入 Word、匯出 Word.
  tools/index.mjs    ALL_TOOLS array.
  runTool.mjs        The read/write wrapper (freshness, recording, undo save, sync, warnings).
  server.mjs         HTTP + MCP SDK + bearer auth.
  寫作規則.md         Empty template.
  scripts/google-consent.mjs   (exists)
  Dockerfile, README.md
.github/workflows/mcp-image.yml
tests/mcp/*.test.js
```

---

### Task 1: Node runtime and Google access

**Files:**
- Create: `mcp/env.mjs`, `mcp/google.mjs`
- Modify: `package.json` (devDependencies `@modelcontextprotocol/sdk`, `zod`)
- Test: `tests/mcp/google.test.js`

**Interfaces:**
- Produces: `import './env.mjs'` (side effects only — sets `globalThis.localStorage` if absent, `globalThis.FileReader` if absent supporting `readAsArrayBuffer` via `blob.arrayBuffer()`, and loads `fake-indexeddb/auto` if `indexedDB` is absent).
- Produces: `createTokenProvider({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) -> { getAccessToken(): Promise<string> }` — caches the token until 60 s before `expires_in`; a 400/401 from Google throws `AuthExpiredError` (from `src/sync/driveClient.js`).
- Produces: `createMcpFolders({ getAccessToken, fetchImpl = fetch }) -> { uploadFile(sub: '匯出'|'復原紀錄', name, bytes: Uint8Array, mimeType) -> Promise<{ fileId, webViewLink }>, listFiles(sub) -> Promise<{ fileId, name, createdTime }[]>, downloadJson(fileId) -> Promise<any>, trash(fileId) -> Promise<void> }`. Root folder name `育英MCP`; the root and both subfolders are found-or-created once and cached.

- [ ] **Step 1: Install deps** — `npm install --save-dev @modelcontextprotocol/sdk zod`. Verify `npm run build` still produces `dist/TableC.html` (bundle unaffected).
- [ ] **Step 2: Failing tests** in `tests/mcp/google.test.js` with a fake `fetchImpl`:
  - `token 在過期前重用` — two `getAccessToken()` calls → one POST to `https://oauth2.googleapis.com/token` with `grant_type=refresh_token`.
  - `token 快過期時重拿` — `expires_in: 30` → second call fetches again.
  - `Google 拒絕 refresh token 時丟 AuthExpiredError` — 400 `invalid_grant`.
  - `資料夾只建立一次` — two `uploadFile('匯出', …)` → one folder-create request per missing folder; second upload creates none.
- [ ] **Step 3: Implement** both files. Drive folder queries: `name='<n>' and mimeType='application/vnd.google-apps.folder' and trashed=false` (plus `'<parent>' in parents` for subfolders); upload with `uploadType=multipart`, `fields=id,webViewLink`.
- [ ] **Step 4: Run** `npx vitest run tests/mcp/` → PASS.
- [ ] **Step 5: Commit** `feat(mcp): Node 執行環境與 Google 存取`.

### Task 2: Session — sync, freshness, queue

**Files:**
- Create: `mcp/session.mjs`
- Test: `tests/mcp/session.test.js`

**Interfaces:**
- Consumes: Task 1 `createTokenProvider`; `createDriveClient` and `AuthExpiredError` from `src/sync/driveClient.js`; `createSyncEngine` from `src/sync/syncEngine.js`.
- Produces: `createSession({ drive, now = Date.now }) -> { ensureFresh(): Promise<{ stale: boolean, reason?: string }>, syncNow(): Promise<{ ok: boolean, reason?: string, conflicts: Conflict[] }>, enqueue<T>(fn: () => Promise<T>): Promise<T>, photoFileIds: Map<photoUid, fileId>, drive }`.
  - `drive` passed in is the real (or fake) Drive client; the session wraps it so `listCloud` returns `photos: new Map()` to the engine (no photo download/upload/trash) while saving the real map into `photoFileIds`.
  - `resolveConflicts` passed to the engine records each conflict object into the result of the current `syncNow()` and returns `{ uid, choice: 'cloud' }`.
  - `syncNow()` maps engine status: `phase === 'done'` → ok; `'auth'` → reason `Google 授權失效，請重新執行 google-consent`; `'format'` → reason `雲端資料格式不符`; `'error'` → reason `無法連到 Google Drive`.
  - `ensureFresh()` skips when the last ok sync ended < 60 000 ms ago (`now()`).
  - `enqueue` runs functions strictly one at a time (promise chain); a rejected fn doesn't block the next.
- Also produces `createRealSession(env)` that builds token provider + `createDriveClient({ auth: tokenProvider })` + `createSession`.

- [ ] **Step 1: Failing tests** (reuse the `fakeDrive` shape from `tests/syncEngine.test.js`; clear stores between tests like its `reset()`):
  - `第一次 ensureFresh 把雲端資料下載下來` — cloud holds a child → `listChildren()` returns it.
  - `一分鐘內不重複同步` — two `ensureFresh` with `now` +30 000 → one `listCloud`; +61 000 → two.
  - `照片不下載、不上傳、不刪除` — cloud has a highlightEntries record with one photo descriptor and `photos` map containing it → after sync `downloadPhoto`, `uploadPhoto`, `trashFile` never called; `photoFileIds.get(photoUid)` is the fileId.
  - `衝突以雲端為準並回報` — local edit and cloud edit of the same child `name` → after `syncNow()` local name equals cloud's, `conflicts.length === 1`.
  - `同時兩個呼叫依序執行` — two `enqueue` fns that each await a timer and push start/end markers → `['a-start','a-end','b-start','b-end']`.
  - `同步失敗回報原因` — `listCloud` throws a network error → `{ ok: false, reason: '無法連到 Google Drive' }`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(mcp): 同步工作階段`.

### Task 3: Write recorder and undo log

**Files:**
- Modify: `src/storage/dbCore.js` (add `setWriteRecorder`; call it in `addRecord`, `putRecord`, `deleteRecord`)
- Create: `mcp/records.mjs`, `mcp/undo.mjs`
- Test: `tests/dbCoreRecorder.test.js`, `tests/mcp/undo.test.js`

**Interfaces:**
- Produces (dbCore): `setWriteRecorder(fn | null)`; `fn({ store, before, after })` — `before` is the stored record before the write (null for add), `after` the stamped record (null for delete). `putRecord` must read the existing row first only when a recorder is set (keep teacher builds' cost unchanged).
- Produces (records.mjs): `findByUid(store, uid) -> Promise<record|null>`; `toPortable(store, record) -> payload` (uses `serializeRecord` from `src/sync/syncStores.js`, keeps `uid`, strips `bytes`/`blob` from photos); `fromPortable(store, payload) -> record|null` (uses `deserializeRecord`); `sameContent(a, b)` ignoring `id`, `updatedAt`.
- Produces (undo.mjs):
  - `startRecording() -> { stop(): Change[] }` where `Change = { store, uid, before, after }` in portable form.
  - `createUndoLog({ backend }) -> { save(entry) , list({ limit }) , undo(entryId) , prune(nowMs) }`. `entry = { id, time, tool, args, changes, conflicts? }`. Backends: `memoryBackend()` (tests) and `driveBackend(mcpFolders)` (file name `undo-<ISO time>-<id>.json` in `復原紀錄`).
  - `undo(entryId)` → `{ ok: true, restored: n }` or `{ ok: false, reason: '後來被改過', versions: [{ store, uid, before, ai: after, now }] }`. Restores in reverse order: add→`deleteRecord`; modify→`putRecord` with `before` (mapped back via `fromPortable`, current local `id`); delete→`addRecord` with `before` and a fresh uid. All-or-nothing check first.
  - `prune(nowMs)` trashes entries older than 30 × 24 × 3600 × 1000 ms.

- [ ] **Step 1: Failing tests**
  - `tests/dbCoreRecorder.test.js`: `新增、修改、刪除都交給 recorder` (three writes → three calls with correct before/after nullness); `沒設定 recorder 時 putRecord 不多讀一次` (spy `runRequest` count unchanged vs today).
  - `tests/mcp/undo.test.js`: `復原新增會刪掉該筆`; `復原修改寫回舊內容`; `復原刪除用新 uid 加回`; `被改過就不復原並列出三個版本`; `複合寫入一次復原全部`; `復原紀錄用 uid 存參照` (entry's `changes[].after.childId` is a uid string; undo still works after `clearAllData()` + re-adding the child with the same uid but a different local id); `超過 30 天的會被清掉`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npx vitest run tests/` → all PASS (whole suite: dbCore change must not break existing tests).
- [ ] **Step 5: Commit** `feat(mcp): 寫入紀錄與復原`.

### Task 4: Tool wrapper and read tools

**Files:**
- Create: `mcp/runTool.mjs`, `mcp/tools/read.mjs`, `mcp/tools/index.mjs`, `mcp/寫作規則.md`
- Test: `tests/mcp/readTools.test.js`, `tests/mcp/runTool.test.js`

**Interfaces:**
- Tool shape: `{ name: string, description: string (繁體中文, tells the AI when to use it), input: zodShape, kind: 'read'|'write', run(args, ctx) -> Promise<object> }`. `ctx = { session, undoLog, mcpFolders }`.
- Produces: `runTool(tool, args, ctx) -> Promise<object>` (always inside `session.enqueue`):
  - read: `ensureFresh()` → `run` → result plus `stale`/`reason` when stale.
  - write: `syncNow()` first (refuse with its reason if not ok) → `startRecording()` → `run` → `stop()` → `undoLog.save({ tool, args, changes })` → `syncNow()` → if not ok, return `{ error: reason, undoId }`; if conflicts, add `conflicts` to the saved entry and a `notice` (`老師同時改了這些欄位，已保留老師的版本；你寫的內容在復原紀錄 <id>`) → scan string fields of every `change.after` for `TODAY_WORDS`, add `todayWarning` listing hits → return `{ ...result, undoId }`.
- Read tools (names fixed): `list_children`, `get_child_overview` (uid), `get_assessment_form` (uid), `get_parent_report` (uid; highlights give `caption`, `captionGroups`, `photoCount`, no photo data), `get_monthly_plan` (uid), `list_indicators` (tier?, domain?), `get_indicator_progress` (childUid), `find_writing_examples` (indicatorCode?, childUid?, limit default 10), `get_writing_guide`, `list_recent_writes` (limit default 20), `undo_write` (undoId — kind `write`-free special: runs `undoLog.undo` inside `enqueue` then `syncNow`).
- `寫作規則.md`: a heading and the line `（尚未訂定，之後與使用者一起補上）`; `get_writing_guide` returns its text.

- [ ] **Step 1: Failing tests** — one per read tool with fictional data; plus `uid 在重開後仍找得到` (add child, `clearAllData`, re-add same uid → `get_child_overview` by uid works); `runTool`: `寫入後有同步並回傳 undoId`, `寫入前同步失敗就不寫`, `寫入後同步失敗仍存復原紀錄`, `有今天時提醒但照寫`, `衝突時附上說明`.
- [ ] **Step 2–4:** Run FAIL → implement (read tools call existing list/get functions; `get_indicator_progress` uses `loadIndicatorProgress`; indicators from `src/data/indicators.js`) → `npx vitest run tests/` PASS.
- [ ] **Step 5: Commit** `feat(mcp): 讀取工具與寫入包裝`.

### Task 5: 幼兒 and 總表 write tools

**Files:** Create `mcp/tools/forms.mjs`; Test `tests/mcp/formTools.test.js`

**Interfaces:** Tools `add_child`, `update_child`, `add_assessment_form`, `update_assessment_form`, `add_observation`, `update_observation`, `delete_observation`. Each mirrors the save path of the matching screen — read `src/ui/childListView.js`, `src/ui/formListView.js`, `src/ui/formEditorView.js` and reuse what they call (e.g. `findExistingChild` before adding a child → return the existing one with `alreadyExisted: true`; `normalizeIndicatorCode` on codes; `status` ∈ `developed|developing|absent|courseChanged`; tier override allowed; `period` `{ year, month }`).

- [ ] **Step 1: Failing tests** — each tool round-trips (write → matching read tool shows it); `add_child` with an existing name+birthDate doesn't duplicate; invalid status rejected by zod; `delete_observation` leaves a tombstone (via `listTombstones`).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(mcp): 幼兒與總表寫入工具`.

### Task 6: 適性紀錄 write tools

**Files:** Create `mcp/tools/reports.mjs`; Test `tests/mcp/reportTools.test.js`

**Interfaces:** `add_parent_report`, `update_parent_report`, `add_course_plan_entry`, `update_course_plan_entry`, `delete_course_plan_entry`, `set_course_occurrences` (replace an entry's dated occurrences; `absent`/`courseChanged` mutually exclusive — reject both true), `add_development_record`, `update_development_record`, `delete_development_record`, `add_behavior_observation`, `update_behavior_observation`, `delete_behavior_observation`, `update_highlight_text` (`uid`, either `caption` or `captionGroups` texts matching the existing group sizes; uses `updateHighlightEntry`/`updateHighlightCaptionPart` and the rules in `src/domain/highlightCaptions.js`). Mirror `src/ui/parentReportEditorView.js`, `courseplanTabView.js`, `developmentRecordTabView.js`, `behaviorObservationTabView.js`, `highlightCaptionEditor.js`.

- [ ] **Step 1: Failing tests** — round-trips; `請假和更換課程不能同時勾`; `點滴分享改文字時照片描述不變、不需要照片內容` (entry seeded with photo descriptors without bytes; after `update_highlight_text` + `syncNow` the uploaded payload's `photos` equals the original descriptors and `trashFile` was not called); `captionGroups 數量不符時拒絕`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(mcp): 適性紀錄寫入工具`.

### Task 7: 月計畫 write tools

**Files:** Create `mcp/tools/plans.mjs`; Test `tests/mcp/planTools.test.js`

**Interfaces:** `add_monthly_plan` (period, childUids ordered; seeds slots via `seedDefaultPlanSlots` like `monthlyPlanListView.js`), `update_monthly_plan` (child order / child list per `src/domain/childOrder.js` rules), `add_plan_item` (planUid, childUid, weekIndex, weekday, indicatorCode?, activity text — item must carry `childId`; slot via `getOrCreatePlanSlot` filed under the child's tier), `update_plan_item`, `delete_plan_item`, `set_plan_item_status` (notAchieved / leave via `setChildItemOverride`). Before any read or write of a plan, run `splitSharedItems` exactly as `monthlyPlanEditorView.js` does on open.

- [ ] **Step 1: Failing tests** — round-trips; `新增的項目一定有 childId`; `舊的共用項目在讀取時被分開` (seed an item without `childId` → `get_monthly_plan` shows per-child copies with uid `${shared}~${child}`).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(mcp): 月計畫寫入工具`.

### Task 8: Compound operations, import, export

**Files:** Create `mcp/tools/compound.mjs`; Test `tests/mcp/compoundTools.test.js`

**Interfaces:**
- `aggregate_to_assessment_form` → `planCoursePlanAggregation` + `applyCoursePlanAggregation` (return the plan summary too).
- `copy_course_plan` (targetReportUid, sourceReportUid; source must come from `findCopySources`) → `copyCoursePlan`.
- `copy_monthly_plan` (planUid, targetChildUid, sourceChildUid) → `copyMonthlyPlan`.
- `import_word` (`base64` of a .docx, or `driveFileId`) → `parseUnifiedDocxImport` (wrap bytes in a `File`/`Blob` with a name) then save the way `importPreviewView.js` / `parentReportImportPreviewView.js` / `monthlyPlanImportPreviewView.js` do after confirmation, including `findExistingChild`.
- `export_word` (kind `assessment_form|parent_report|monthly_plan`, uid) → the matching `generate*DocxBlob` with the same inputs and filename the screen's export uses (find them in the list/editor views); highlight photos fetched by `session.drive.downloadPhoto(session.photoFileIds.get(photoUid))`; upload via `mcpFolders.uploadFile('匯出', filename, bytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')`; return `{ filename, webViewLink }`. `kind: 'read'` for the wrapper (no data change), but it needs `ctx.mcpFolders`.

- [ ] **Step 1: Failing tests** — `彙整後總表有對應的觀察紀錄`; `套用課程計畫後○△重設`; `套用月計畫只換目標幼兒`; `匯入自己匯出的 Word 能還原` (generate a 總表 docx with the exporter from fictional data → `import_word` into an empty DB → same entries by multiset); `匯出的 Word 用畫面上的檔名並上傳`; `匯出含點滴分享時會抓照片` (fake `downloadPhoto` returns a tiny valid JPEG).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(mcp): 彙整、套用、匯入與匯出`.

### Task 9: HTTP server, auth, container, docs

**Files:** Create `mcp/server.mjs`, `mcp/Dockerfile`, `.github/workflows/mcp-image.yml`, `mcp/README.md`; Modify `.gitignore` if needed; Test `tests/mcp/server.test.js`

**Interfaces:**
- `createApp({ tools, ctx, apiKey }) -> http.Server` (not listening); `POST/GET/DELETE /mcp` via `StreamableHTTPServerTransport` (stateless mode: `sessionIdGenerator: undefined`, a new `McpServer` + transport per request), each tool registered with `server.registerTool(name, { description, inputSchema: input }, args => runTool(...))` returning `{ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }`, errors as `isError: true`.
- Auth: header `Authorization: Bearer <MCP_API_KEY>`, compared with `crypto.timingSafeEqual` on equal-length buffers; missing/wrong → 401 before any MCP handling. `GET /healthz` → 200 `ok` without auth.
- Startup (`node mcp/server.mjs`): require all env vars (exit 1 naming the missing one), `createRealSession`, `driveBackend`, `undoLog.prune(Date.now())` (failure only logged), listen on `PORT`. The first sync happens lazily on the first tool call (Container Apps probes must not wait on Drive).
- Dockerfile: `node:24-slim`, copy `package*.json`, `npm ci --include=dev`, copy `src/ mcp/`, `CMD ["node","mcp/server.mjs"]`, `EXPOSE 3000`.
- Workflow `mcp-image.yml`: on push to `main` touching `mcp/**`, `src/**`, `package*.json`; runs `npx vitest run tests/` then builds and pushes `ghcr.io/<owner lowercase>/yuying-mcp:latest` and `:<sha>` with `GITHUB_TOKEN` (`packages: write`). Separate from `deploy.yml`.
- README (繁體中文): one-time setup (OAuth client → `google-consent.mjs` → `az containerapp env create` + `az containerapp create` in `japaneast` with `--min-replicas 0 --max-replicas 1 --ingress external --target-port 3000`, secrets for the four env vars, registry credentials for ghcr with a read-only PAT, no Log Analytics `--logs-destination none`), updating (`az containerapp update --image …:<sha>`), connecting Muse / Claude Code / Claude Desktop.

- [ ] **Step 1: Failing tests** — `沒帶金鑰回 401`; `金鑰錯誤回 401`; `healthz 不用金鑰`; `用 SDK 用戶端列出工具並呼叫 list_children` (use `Client` + `StreamableHTTPClientTransport` from the SDK against the server on an ephemeral port, fake session); `不開放的工具不存在` (tool list contains none of `delete_child`, `delete_parent_report`, `delete_assessment_form`, `delete_monthly_plan`, `import_backup`, `clear_data`).
- [ ] **Step 2–4:** FAIL → implement → `npx vitest run tests/` PASS; `docker` not required locally (CI builds the image).
- [ ] **Step 5: Commit** `feat(mcp): HTTP 伺服器、容器與說明`.

### Task 10: Deploy and live check (with the user)

- [ ] **Step 1:** Merge `feat/mcp` into `main` per CLAUDE.md, push; confirm `deploy.yml` still green and `mcp-image.yml` pushed the image (`gh run list`).
- [ ] **Step 2:** Generate `MCP_API_KEY` (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`), stored only in `~/.yuying-mcp/api-key` and the Container Apps secret.
- [ ] **Step 3:** User creates a read-only GitHub PAT (`read:packages`) — needed for ghcr pull.
- [ ] **Step 4:** Create the Container Apps environment + app per README; `curl https://<fqdn>/healthz` → `ok`.
- [ ] **Step 5:** Live check from Claude Code with the real Drive: `list_children`; write one 行為觀察 to a test record the user picks; confirm on the web app it synced; `undo_write`; confirm gone; `export_word` → file appears in Drive `育英MCP/匯出`.
- [ ] **Step 6:** Connect Muse; user runs one real request end to end.
