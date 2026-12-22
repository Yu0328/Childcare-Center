# 育英 MCP 伺服器

讓 Muse、Claude 這類 AI 直接讀寫育英的紀錄（總表、適性紀錄、月計畫）。它放在 Azure 的雲端主機上，跟網頁版透過同一個 Google 雲端硬碟資料夾同步，所以你的電腦沒開也能用。

- AI 每次連進來都要帶一組長金鑰，沒帶或帶錯一律拒絕。
- 刪除幼兒、刪除整份紀錄、匯入備份、清空資料這些動作**沒有開放**給 AI。
- AI 寫入的每一筆都可以用 `undo_write` 復原，復原紀錄存在雲端硬碟的「育英MCP/復原紀錄」。
- 超過 30 天的復原紀錄會被移到雲端硬碟的垃圾桶，在那裡再放約 30 天才真的刪掉；裡面有幼兒資料，想馬上清掉就到 drive.google.com 左側「垃圾桶」按「清空垃圾桶」（或只刪 `undo-*.json`）。
- 照片不會給 AI 看。

下面的指令在你自己的電腦上執行（PowerShell 或 Git Bash 都可以）。`<...>` 的地方換成你自己的值。

## 一、第一次設定

### 1. 建一個 Google OAuth 用戶端

1. 到 Google Cloud Console，選**網頁版用的同一個專案**（一定要同一個，不然看不到網頁版存的資料）。
2. 「API 和服務 → 憑證 → 建立憑證 → OAuth 用戶端 ID」，類型選「電腦版應用程式」。
3. 下載 JSON，改名成 `google-client.json`，放到 `~/.yuying-mcp/`（Windows 是 `C:\Users\<你>\.yuying-mcp\`）。

### 2. 取得 Google 通行證（refresh token）

在專案資料夾執行：

```bash
node mcp/scripts/google-consent.mjs
```

瀏覽器會打開 Google 同意畫面，用**平常登入網頁版的那個 Google 帳號**同意。完成後會產生 `~/.yuying-mcp/google-token.json`，裡面的 `refresh_token` 就是下面要用的 `GOOGLE_REFRESH_TOKEN`。終端機會顯示「看得到的資料夾：1 個」，代表它看得到網頁版的資料。

這個檔案等於你的雲端硬碟鑰匙：不要傳給別人、不要放進 git。

### 3. 產生 AI 連線用的金鑰

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

把印出來的那串存好（密碼管理器），這就是 `MCP_API_KEY`。

### 4. 讓 Azure 能下載映像檔

映像檔由 GitHub Actions 做好（手動觸發，見「二、更新」），放在 `ghcr.io/yu0328/yuying-mcp`。到 GitHub「Settings → Developer settings → Personal access tokens (classic)」建一個 token，**只勾 `read:packages`**，這就是下面的 `<GHCR_PAT>`。

### 5. 在 Azure 建立主機

先裝好 Azure CLI 並登入（`az login`），然後：

```bash
az extension add --name containerapp --upgrade
az provider register --namespace Microsoft.App

az group create --name yuying-mcp-rg --location japaneast

# 不開 Log Analytics：紀錄內容有孩子的資料，也省錢
az containerapp env create \
  --name yuying-mcp-env \
  --resource-group yuying-mcp-rg \
  --location japaneast \
  --logs-destination none

az containerapp create \
  --name yuying-mcp \
  --resource-group yuying-mcp-rg \
  --environment yuying-mcp-env \
  --image ghcr.io/yu0328/yuying-mcp:latest \
  --registry-server ghcr.io \
  --registry-username yu0328 \
  --registry-password <GHCR_PAT> \
  --min-replicas 0 --max-replicas 1 \
  --ingress external --target-port 3000 \
  --secrets mcp-api-key=<MCP_API_KEY> google-client-id=<GOOGLE_CLIENT_ID> google-client-secret=<GOOGLE_CLIENT_SECRET> google-refresh-token=<GOOGLE_REFRESH_TOKEN> \
  --env-vars MCP_API_KEY=secretref:mcp-api-key GOOGLE_CLIENT_ID=secretref:google-client-id GOOGLE_CLIENT_SECRET=secretref:google-client-secret GOOGLE_REFRESH_TOKEN=secretref:google-refresh-token
```

- `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 在第 1 步的 `google-client.json` 裡（`client_id`、`client_secret`）。
- `--min-replicas 0`：沒人用時主機會停下來不收費，下次有人連進來時再開，第一次回應會慢幾秒。
- `--max-replicas 1`：最多只開一台，資料不會兩邊打架。
- 上面的指令把金鑰和 Google 通行證打在指令裡，會留在終端機的指令紀錄。做完後清掉：PowerShell 執行 `Remove-Item (Get-PSReadLineOption).HistorySavePath`，Git Bash 執行 `history -c; rm ~/.bash_history`。

建好後查網址：

```bash
az containerapp show --name yuying-mcp --resource-group yuying-mcp-rg --query properties.configuration.ingress.fqdn -o tsv
```

印出來的就是 `<fqdn>`（像 `yuying-mcp.xxxx.japaneast.azurecontainerapps.io`）。打開 `https://<fqdn>/healthz` 看到 `ok` 就成功了。

## 二、更新

程式改了、合併到 `main` 並推上 GitHub 後，到 GitHub 的 Actions 頁面選「MCP image」按「Run workflow」（或執行 `gh workflow run mcp-image.yml`）。它會測試並做好新的映像檔，標籤是那次 commit 的編號（sha）。確認跑成功，然後：

```bash
az containerapp update --name yuying-mcp --resource-group yuying-mcp-rg --image ghcr.io/yu0328/yuying-mcp:<sha>
```

用 sha 而不是 `latest`，Azure 才知道映像檔換了；之後要退回舊版，換回舊的 sha 就好。

換金鑰或 Google 通行證（例如 Google 授權失效、AI 回「請重新執行 google-consent」）：

```bash
az containerapp secret set --name yuying-mcp --resource-group yuying-mcp-rg --secrets google-refresh-token=<新的值>
az containerapp revision restart --name yuying-mcp --resource-group yuying-mcp-rg --revision $(az containerapp show --name yuying-mcp --resource-group yuying-mcp-rg --query properties.latestRevisionName -o tsv)
```

## 三、讓 AI 連進來

網址都是 `https://<fqdn>/mcp`，金鑰用 `Authorization: Bearer <MCP_API_KEY>` 帶上。

**金鑰只放在 AI 工具的設定裡，絕對不要貼在對話裡。** 貼在對話裡的東西會被存進對話紀錄，等於公開。

### Muse

在 Muse 新增 MCP 連線（自訂工具／連接器），網址填 `https://<fqdn>/mcp`，金鑰填在它的安全憑證欄位（API key／Bearer token）。

### Claude Code

```bash
claude mcp add --transport http yuying https://<fqdn>/mcp --header "Authorization: Bearer <MCP_API_KEY>"
```

### Claude Desktop

「設定 → 連接器 → 新增自訂連接器」填 `https://<fqdn>/mcp`。如果它不能直接帶金鑰，就改編輯 `claude_desktop_config.json`，透過 `mcp-remote` 連：

```json
{
  "mcpServers": {
    "yuying": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<fqdn>/mcp", "--header", "Authorization: Bearer <MCP_API_KEY>"]
    }
  }
}
```

## 在自己電腦上試跑

```bash
MCP_API_KEY=<任意值> GOOGLE_CLIENT_ID=<...> GOOGLE_CLIENT_SECRET=<...> GOOGLE_REFRESH_TOKEN=<...> node mcp/server.mjs
```

預設聽 3000 埠（可用 `PORT` 改）。少任何一個環境變數會直接結束並說缺哪一個。
