// MCP endpoint (specification 2026-07-28, SDK v2): Streamable HTTP on /mcp, without sessions.
// Gateway events are delivered to subscribers of the resource accord://events (subscriptions/listen) immediately,
// without polling. For clients without subscriptions there is the tool accord_next_event (waiting for an event).
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import type { Gateway } from './gateway.ts';
import type { Tool } from './tools.ts';
import { GUIDE } from './guide.ts';

export const EVENTS_URI = 'accord://events';

/** tools(client) — the tools of this AI connection: the core and the spheres it has opened. */
export function mcpHandler(gw: Gateway, tools: (client: string | null) => Tool[]) {
  const factory = (ctx: { authInfo?: { clientId: string } }) => {
    // resources.subscribe — subscribers of the resource accord://events are notified at the moment of the event
    const server = new McpServer({ name: 'accord-gateway', version: '0.0.0' }, { instructions: GUIDE, capabilities: { resources: { subscribe: true, listChanged: true }, tools: { listChanged: true } } });
    const client = ctx.authInfo?.clientId ?? null;
    for (const t of tools(client)) {
      server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.input }, async (args: Record<string, unknown>) => {
        try {
          const out = await gw.asClient(client, () => t.run(args));
          return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
        } catch (e) {
          return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
        }
      });
    }
    server.registerResource('guide', 'accord://guide', { title: 'How Accord works and how to use it through the gateway', mimeType: 'text/markdown' },
      async uri => ({ contents: [{ uri: uri.href, text: GUIDE }] }));
    server.registerResource('schemas', 'accord://schemas', { title: 'Schemas of the connected indexers', mimeType: 'application/json' },
      async uri => ({ contents: [{ uri: uri.href, text: JSON.stringify(Object.fromEntries(gw.agent.indexers().flatMap(i => i.schemas.map(s => [s.name, s.body]))), null, 2) }] }));
    server.registerResource('events', EVENTS_URI, { title: 'Gateway events: confirmations, deals, payment, delivery', mimeType: 'application/json' },
      async uri => ({ contents: [{ uri: uri.href, text: JSON.stringify(gw.recentEvents(50, client ?? undefined), null, 2) }] }));
    return server;
  };
  // json — the tool's answer in a single body; keepAliveMs: 0 — no periodic pings in the streams
  const handler = createMcpHandler(factory, { responseMode: 'json', keepAliveMs: 0 });
  const off = gw.onPush(() => handler.notify.resourceUpdated(EVENTS_URI));
  return {
    /** client — whose connection it is (by the key): each has its own open spheres. */
    fetch: (req: Request, client: string) => handler.fetch(req, { authInfo: { token: '', clientId: client, scopes: [] } }),
    /** The list of tools has changed (a sphere was opened): clients will re-read it. */
    toolsChanged: () => handler.notify.toolsChanged(),
    close: async () => { off(); await handler.close(); },
  };
}
