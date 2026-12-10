import { AuthExpiredError } from '../src/sync/driveClient.js';

export function createTokenProvider({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
  let token = null;
  let expiresAt = 0;
  let inflight = null;
  const fetchToken = async () => {
      const res = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
      });
      if (res.status === 400 || res.status === 401) throw new AuthExpiredError('AUTH_EXPIRED');
      if (!res.ok) throw new Error(`Google token ${res.status}`);
      const body = await res.json();
      token = body.access_token;
      expiresAt = Date.now() + body.expires_in * 1000;
      return token;
  };
  return {
    getAccessToken() {
      if (token && Date.now() < expiresAt - 60_000) return Promise.resolve(token);
      return (inflight ??= fetchToken().finally(() => { inflight = null; }));
    },
    invalidate() { token = null; },
  };
}

const API = 'https://www.googleapis.com/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';

export function createMcpFolders({ getAccessToken, invalidate = () => {}, fetchImpl = fetch }) {
  const call = async (url, init = {}) => {
    const res = await fetchImpl(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${await getAccessToken()}` } });
    if (res.status === 401) { invalidate(); throw new AuthExpiredError('AUTH_EXPIRED'); }
    if (!res.ok) throw new Error(`Drive ${res.status}`);
    return res;
  };
  const folderIds = {};
  const ensureFolder = async (name, parent) => {
    const q = `name='${name}' and mimeType='${FOLDER}' and trashed=false` + (parent ? ` and '${parent}' in parents` : '');
    const found = (await (await call(`${API}?${new URLSearchParams({ q, fields: 'files(id)' })}`)).json()).files?.[0];
    if (found) return found.id;
    const res = await call(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, ...(parent && { parents: [parent] }) }),
    });
    return (await res.json()).id;
  };
  const folder = sub => (folderIds[sub] ??= (async () => {
    folderIds.root ??= ensureFolder('育英MCP');
    return ensureFolder(sub, await folderIds.root);
  })().catch(e => { delete folderIds[sub]; delete folderIds.root; throw e; }));
  return {
    async uploadFile(sub, name, bytes, mimeType) {
      const parent = await folder(sub);
      const boundary = 'mcp' + Math.random().toString(36).slice(2);
      const head = `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name, parents: [parent] })}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`;
      const body = Buffer.concat([Buffer.from(head), Buffer.from(bytes), Buffer.from(`\r\n--${boundary}--`)]);
      const res = await call(`https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink`, {
        method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
      });
      const j = await res.json();
      return { fileId: j.id, webViewLink: j.webViewLink };
    },
    async listFiles(sub) {
      const q = `'${await folder(sub)}' in parents and trashed=false`;
      const res = await call(`${API}?${new URLSearchParams({ q, fields: 'files(id,name,createdTime)', pageSize: '1000' })}`);
      return ((await res.json()).files || []).map(f => ({ fileId: f.id, name: f.name, createdTime: f.createdTime }));
    },
    async downloadJson(fileId) { return (await call(`${API}/${fileId}?alt=media`)).json(); },
    async trash(fileId) {
      await call(`${API}/${fileId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
    },
  };
}
