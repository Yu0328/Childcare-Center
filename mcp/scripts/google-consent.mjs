// One-time: get a refresh token for the MCP server (run on the laptop, not the server).
// Reads ~/.yuying-mcp/google-client.json (Desktop OAuth client), writes ~/.yuying-mcp/google-token.json,
// then checks the token can see the web app's sync folder — drive.file only shows files this
// Cloud project's apps created, which is the whole premise of the MCP design.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { exec } from 'node:child_process';

const DIR = join(homedir(), '.yuying-mcp');
const { client_id, client_secret } = JSON.parse(readFileSync(join(DIR, 'google-client.json'), 'utf8')).installed;
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = process.argv[2] || '育英公托填表系統';

const code = await new Promise(resolve => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const got = url.searchParams.get('code');
    if (!got) return res.end();
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('完成，可以關掉這個分頁。');
    server.close();
    resolve(got);
  }).listen(0, '127.0.0.1', () => {
    const redirect = `http://localhost:${server.address().port}`;
    globalThis.redirectUri = redirect;
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.search = new URLSearchParams({
      client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
      access_type: 'offline', prompt: 'consent',
    });
    console.log('請在瀏覽器同意：\n' + auth);
    const open = process.platform === 'win32' ? `start "" "${auth}"` : process.platform === 'darwin' ? `open "${auth}"` : `xdg-open "${auth}"`;
    exec(open);
  });
});

const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  body: new URLSearchParams({ code, client_id, client_secret, redirect_uri: globalThis.redirectUri, grant_type: 'authorization_code' }),
});
const token = await tokenRes.json();
if (!token.refresh_token) throw new Error(`沒拿到 refresh token：${JSON.stringify(token)}`);
writeFileSync(join(DIR, 'google-token.json'), JSON.stringify({ refresh_token: token.refresh_token }), { mode: 0o600 });
console.log('已存 refresh token 到', join(DIR, 'google-token.json'));

const drive = async query => (await fetch(`https://www.googleapis.com/drive/v3/files?${new URLSearchParams(query)}`, {
  headers: { Authorization: `Bearer ${token.access_token}` },
})).json();
const folders = await drive({ q: `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, fields: 'files(id,name)' });
console.log(`看得到的「${FOLDER_NAME}」資料夾：${folders.files?.length ?? 0} 個`);
for (const folder of folders.files || []) {
  const files = await drive({ q: `'${folder.id}' in parents and trashed=false`, fields: 'files(name)', pageSize: '1000' });
  const names = (files.files || []).map(f => f.name);
  console.log(`  資料夾裡看得到 ${names.length} 個檔案（紀錄 ${names.filter(n => n.startsWith('rec-')).length}、照片 ${names.filter(n => n.startsWith('photo-')).length}）`);
}
