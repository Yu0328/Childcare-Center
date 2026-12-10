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

  it('同時多個請求在過期時只 POST 一次', async () => {
    let n = 0;
    const fetchImpl = async () => { n++; await new Promise(r => setTimeout(r, 5)); return json({ access_token: 'a', expires_in: 3600 }); };
    const p = createTokenProvider({ ...opts, fetchImpl });
    await Promise.all([p.getAccessToken(), p.getAccessToken(), p.getAccessToken()]);
    expect(n).toBe(1);
  });

  it('invalidate 後重拿 token', async () => {
    let n = 0;
    const p = createTokenProvider({ ...opts, fetchImpl: async () => json({ access_token: 't' + ++n, expires_in: 3600 }) });
    await p.getAccessToken();
    p.invalidate();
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

  it('第一次失敗後資料夾快取不會卡死', async () => {
    let fail = true;
    const fetchImpl = async (url, init = {}) => {
      url = String(url);
      if (fail) { fail = false; return json({}, 500); }
      if (init.method === 'POST' && url.includes('uploadType=multipart')) return json({ id: 'f', webViewLink: 'w' });
      if (init.method === 'POST') return json({ id: 'd' });
      return json({ files: [] });
    };
    const f = createMcpFolders({ getAccessToken: async () => 'a', fetchImpl });
    await expect(f.listFiles('匯出')).rejects.toThrow();
    await expect(f.uploadFile('匯出', 'a', new Uint8Array([1]), 'x')).resolves.toMatchObject({ fileId: 'f' });
  });

  it('Drive 回 401 時呼叫 invalidate', async () => {
    let invalidated = 0;
    const f = createMcpFolders({ getAccessToken: async () => 'a', invalidate: () => invalidated++, fetchImpl: async () => json({}, 401) });
    await expect(f.trash('x')).rejects.toBeInstanceOf(AuthExpiredError);
    expect(invalidated).toBe(1);
  });
});
