import './env.mjs';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { tools as allTools } from './tools/index.mjs';
import { runTool } from './runTool.mjs';
import { createRealSession } from './session.mjs';
import { createMcpFolders } from './google.mjs';
import { createUndoLog, driveBackend } from './undo.mjs';

const text = (value, isError) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], ...(isError && { isError: true }) });

function buildMcp(tools, ctx) {
  const server = new McpServer({ name: 'yuying-mcp', version: '1.0.0' });
  for (const tool of tools) {
    // The SDK zod-parses args against inputSchema before this callback, so run gets coerced, defaulted values.
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input }, async args => {
      try {
        const result = await runTool(tool, args, ctx);
        return text(result, result && 'error' in result);
      } catch (e) {
        return text({ error: e.message }, true);
      }
    });
  }
  return server;
}

const authorized = (header, apiKey) => {
  const got = Buffer.from(header || '');
  const want = Buffer.from(`Bearer ${apiKey}`);
  return got.length === want.length && timingSafeEqual(got, want);
};

export function createApp({ tools, ctx, apiKey }) {
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/healthz' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    if (path !== '/mcp') return res.writeHead(404).end();
    if (!authorized(req.headers.authorization, apiKey)) return res.writeHead(401).end();
    // Stateless: a fresh server + transport per request, nothing kept between requests.
    const mcp = buildMcp(tools, ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error('MCP 請求失敗', e);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
}

const REQUIRED = ['MCP_API_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const missing = REQUIRED.find(k => !process.env[k]);
  if (missing) {
    console.error(`缺少環境變數 ${missing}`);
    process.exit(1);
  }
  const session = createRealSession(process.env);
  const { getAccessToken, invalidate } = session.tokenProvider;
  const mcpFolders = createMcpFolders({ getAccessToken, invalidate });
  const undoLog = createUndoLog({ backend: driveBackend(mcpFolders) });
  // The first Drive sync happens on the first tool call; startup must not wait on Drive.
  undoLog.prune(Date.now()).catch(e => console.error('清理舊復原紀錄失敗', e.message));
  const port = Number(process.env.PORT) || 3000;
  createApp({ tools: allTools, ctx: { session, undoLog, mcpFolders }, apiKey: process.env.MCP_API_KEY })
    .listen(port, () => console.log(`yuying-mcp listening on ${port}`));
}
