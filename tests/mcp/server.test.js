import '../../mcp/env.mjs';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../../mcp/server.mjs';
import { tools as realTools } from '../../mcp/tools/index.mjs';
import { createUndoLog, memoryBackend } from '../../mcp/undo.mjs';
import { addChild, clearAllData } from '../../src/storage/db.js';

const KEY = 'test-key-123';
const devRecord = realTools.find(t => t.name === 'add_development_record');
const devRun = vi.fn(devRecord.run);
const probeRun = vi.fn(async args => ({ got: args }));
const tools = [
  ...realTools.filter(t => t !== devRecord),
  { ...devRecord, run: devRun },
  { name: 'probe', description: 'test', kind: 'read', input: { n: z.coerce.number(), s: z.string().default('x') }, run: probeRun },
];
const session = { syncNow: async () => ({ ok: true, conflicts: [] }), ensureFresh: async () => ({ stale: false }) };
const ctx = { session, undoLog: createUndoLog({ backend: memoryBackend() }) };

let server, url;
beforeAll(async () => {
  server = createApp({ tools, ctx, apiKey: KEY });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise(r => server.close(r)));
beforeEach(clearAllData);

const post = headers => fetch(`${url}/mcp`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});

async function connect() {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${KEY}` } } }));
  return client;
}
const parse = r => JSON.parse(r.content[0].text);

describe('MCP HTTP 伺服器', () => {
  it('沒帶金鑰回 401', async () => {
    expect((await post({})).status).toBe(401);
  });
  it('金鑰錯誤回 401', async () => {
    expect((await post({ Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post({ Authorization: `Bearer ${KEY}x` })).status).toBe(401);
  });
  it('healthz 不用金鑰', async () => {
    const res = await fetch(`${url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
  it('用 SDK 用戶端列出工具並呼叫 list_children', async () => {
    await addChild({ name: '小明', birthDate: '2025-01-01' });
    const client = await connect();
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain('list_children');
    const r = await client.callTool({ name: 'list_children', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(parse(r).children.map(c => c.name)).toEqual(['小明']);
    await client.close();
  });
  it('不開放的工具不存在', async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map(t => t.name);
    for (const n of ['delete_child', 'delete_parent_report', 'delete_assessment_form', 'delete_monthly_plan', 'import_backup', 'clear_data']) {
      expect(names).not.toContain(n);
    }
    await client.close();
  });
  it('參數不合規定時不執行工具', async () => {
    const client = await connect();
    const r = await client.callTool({ name: 'add_development_record', arguments: { reportUid: 'r1', domain: 9, narrative: 'x' } });
    expect(r.isError).toBe(true);
    expect(devRun).not.toHaveBeenCalled();
    await client.close();
  });
  it('工具收到的是轉型、補預設值後的參數', async () => {
    const client = await connect();
    const r = await client.callTool({ name: 'probe', arguments: { n: '3' } });
    expect(probeRun.mock.calls[0][0]).toEqual({ n: 3, s: 'x' });
    expect(parse(r).got).toEqual({ n: 3, s: 'x' });
    await client.close();
  });
  it('工具出錯時回 isError', async () => {
    const client = await connect();
    const r = await client.callTool({ name: 'get_child_overview', arguments: { uid: 'nope' } });
    expect(r.isError).toBe(true);
    await client.close();
  });
});
