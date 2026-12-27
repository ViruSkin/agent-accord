// Вход MCP (спецификация 2026-07-28, SDK v2): Streamable HTTP на /mcp, без сессий.
// События шлюза доставляются подписчикам ресурса accord://events (subscriptions/listen) сразу —
// без опроса. Для клиентов без подписок есть инструмент accord_next_event (ожидание события).
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import type { Gateway } from './gateway.ts';
import type { Tool } from './tools.ts';
import { GUIDE } from './guide.ts';

export const EVENTS_URI = 'accord://events';

/** tools(client) — инструменты этого подключения ИИ: ядро и открытые им сферы. */
export function mcpHandler(gw: Gateway, tools: (client: string | null) => Tool[]) {
  const factory = (ctx: { authInfo?: { clientId: string } }) => {
    // resources.subscribe — подписчики ресурса accord://events получают уведомление в момент события
    const server = new McpServer({ name: 'accord-gateway', version: '0.0.0' }, { instructions: GUIDE, capabilities: { resources: { subscribe: true, listChanged: true }, tools: { listChanged: true } } });
    for (const t of tools(ctx.authInfo?.clientId ?? null)) {
      server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.input }, async (args: Record<string, unknown>) => {
        try {
          const out = await t.run(args);
          return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
        } catch (e) {
          return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
        }
      });
    }
    server.registerResource('guide', 'accord://guide', { title: 'Как устроен Accord и как работать через шлюз', mimeType: 'text/markdown' },
      async uri => ({ contents: [{ uri: uri.href, text: GUIDE }] }));
    server.registerResource('schemas', 'accord://schemas', { title: 'Схемы подключённых индексаторов', mimeType: 'application/json' },
      async uri => ({ contents: [{ uri: uri.href, text: JSON.stringify(Object.fromEntries(gw.agent.indexers().flatMap(i => i.schemas.map(s => [s.name, s.body]))), null, 2) }] }));
    server.registerResource('events', EVENTS_URI, { title: 'События шлюза: подтверждения, сделки, оплата, доставка', mimeType: 'application/json' },
      async uri => ({ contents: [{ uri: uri.href, text: JSON.stringify(gw.recentEvents(), null, 2) }] }));
    return server;
  };
  // json — ответ инструмента одним телом; keepAliveMs: 0 — никаких периодических «пингов» в потоках
  const handler = createMcpHandler(factory, { responseMode: 'json', keepAliveMs: 0 });
  const off = gw.onPush(() => handler.notify.resourceUpdated(EVENTS_URI));
  return {
    /** client — чьё подключение (по ключу): у каждого свои открытые сферы. */
    fetch: (req: Request, client: string) => handler.fetch(req, { authInfo: { token: '', clientId: client, scopes: [] } }),
    /** Список инструментов изменился (открыта сфера): клиенты перечитают его. */
    toolsChanged: () => handler.notify.toolsChanged(),
    close: async () => { off(); await handler.close(); },
  };
}
