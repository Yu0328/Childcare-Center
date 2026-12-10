import { describe, it, expect } from 'vitest';
import { createTokenProvider, createMcpFolders } from '../../mcp/google.mjs';
import { AuthExpiredError } from '../../src/sync/driveClient.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

describe('createTokenProvider', () => {
  const opts = { clientId: 'id', clientSecret: 's', refreshToken: 'r' };

  it('token 在過期前重用', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, body: String(init.body) }); return json({ access_token: 'a', expires_in: 3600 }); };
    const p = createTokenProvider({ ...opts, fetchImpl });
    expect(await p.getAccessToken()).toBe('a');
    await p.getAccessToken();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://oauth2.googleapis.com/token');
    expect(calls[0].body).toContain('grant_type=refresh_token');
  });

  it('token 快過期時重拿', async () => {
    let n = 0;
    const fetchImpl = async () => json({ access_token: 't' + ++n, expires_in: 30 });
    const p = createTokenProvider({ ...opts, fetchImpl });
    await p.getAccessToken();
    expect(await p.getAccessToken()).toBe('t2');
  });

  it('Google 拒絕 refresh token 時丟 AuthExpiredError', async () => {
    const p = createTokenProvider({ ...opts, fetchImpl: async () => json({ error: 'invalid_grant' }, 400) });
    await expect(p.getAccessToken()).rejects.toBeInstanceOf(AuthExpiredError);
  });
});

describe('createMcpFolders', () => {
  it('資料夾只建立一次', async () => {
    const creates = [];
    let id = 0;
    const fetchImpl = async (url, init = {}) => {
      url = String(url);
      if (init.method === 'POST' && url.includes('uploadType=multipart')) return json({ id: 'f', webViewLink: 'w' });
      if (init.method === 'POST') { creates.push(JSON.parse(init.body).name); return json({ id: 'd' + ++id }); }
      return json({ files: [] });
    };
    const f = createMcpFolders({ getAccessToken: async () => 'a', fetchImpl });
    const r = await f.uploadFile('匯出', 'a.docx', new Uint8Array([1]), 'application/x');
    expect(r).toEqual({ fileId: 'f', webViewLink: 'w' });
    expect(creates).toEqual(['育英MCP', '匯出']);
    await f.uploadFile('匯出', 'b.docx', new Uint8Array([2]), 'application/x');
    expect(creates).toHaveLength(2);
  });
});
