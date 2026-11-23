// Вход MCP: Streamable HTTP на /mcp. Без сессий: каждый запрос обслуживается отдельно.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Gateway } from './gateway.ts';
import type { Tool } from './tools.ts';
import { GUIDE } from './guide.ts';

export function mcpHandler(gw: Gateway, tools: () => Tool[]) {
  return async (req: Request): Promise<Response> => {
    const server = new McpServer({ name: 'aox-gateway', version: '0.0.0' }, { instructions: GUIDE });
    for (const t of tools()) {
      server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.input }, async (args: Record<string, unknown>) => {
        try {
          const out = await t.run(args);
          return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
        } catch (e) {
          return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
        }
      });
    }
    server.registerResource('guide', 'aox://guide', { title: 'Как устроен AOX и как работать через шлюз', mimeType: 'text/markdown' },
      async uri => ({ contents: [{ uri: uri.href, text: GUIDE }] }));
    server.registerResource('schemas', 'aox://schemas', { title: 'Схемы подключённых индексаторов', mimeType: 'application/json' },
      async uri => ({ contents: [{ uri: uri.href, text: JSON.stringify(Object.fromEntries(gw.agent.indexers().flatMap(i => i.schemas.map(s => [s.name, s.body]))), null, 2) }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(req);
  };
}
