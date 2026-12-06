import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AgentTool } from '../tools.js';

/** ACP gives Grok an MCP endpoint for the team's tools for this turn only. */
export async function serveTools(tools: AgentTool[], signal: AbortSignal) {
  const route = `/mcp/${randomUUID()}`;
  const server = createServer(async (req, res) => {
    if (req.url !== route || req.headers.host !== address || req.headers.origin || signal.aborted) {
      res.writeHead(404).end();
      return;
    }
    const mcp = new McpServer({ name: 'agentcraft', version: '1.0.0' });
    for (const tool of tools) {
      mcp.registerTool(tool.name, { description: tool.description, inputSchema: tool.shape }, async (args) => {
        if (signal.aborted) return { isError: true, content: [{ type: 'text', text: 'This turn has ended.' }] };
        return tool.handler(args);
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => void mcp.close().catch(() => undefined));
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  let address: string;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const bound = server.address();
  if (!bound || typeof bound === 'string') {
    server.close();
    throw new Error('Could not bind the AgentCraft tool server.');
  }
  address = `127.0.0.1:${bound.port}`;
  return {
    server: { type: 'http', name: 'agentcraft', url: `http://${address}${route}`, headers: [] },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
