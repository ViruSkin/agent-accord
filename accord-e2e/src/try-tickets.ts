// Check of tickets in the local network (bun run local is already up): the AI finds a session over MCP and buys 2 tickets,
// the person confirms; their page has the entry codes; the cinema admits by code with its own command line,
// but not a second time on the same ticket. Run: bun src/try-tickets.ts
import { ownerRequest } from '../../accord-gateway/src/owner.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const ROOT = new URL('../../', import.meta.url).pathname;
const D = join(ROOT, 'accord-e2e', 'local-data');
const GW = 'http://127.0.0.1:7700';
const key = readFileSync(join(D, 'ai-key'), 'utf8').trim();
const token = readFileSync(join(D, 'gateway', 'owner-token'), 'utf8').trim();
const mcp = new Client({ name: 'try-tickets', version: '0' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${GW}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(`${name}: ${r.content[0]!.text}`);
  return JSON.parse(r.content[0]!.text);
};
let after = (await call('accord_next_event', { after: 0 })).seq ?? 0;
const approve = async (id: string) => {
  const f = new FormData(); f.set('id', id); f.set('decision', 'yes'); await ownerRequest(GW, token, { method: 'POST', body: f, redirect: 'manual' });
  for (;;) { const e = await call('accord_next_event', { after }); after = e.seq; if ((e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === id) { if (e.kind !== 'action.done') throw new Error(JSON.stringify(e.data)); return e.data.result; } }
};
const cinema = async (...args: string[]) => {
  const p = Bun.spawn(['bun', 'examples/cinema/cinema-cli.ts', ...args, '--data', join(D, 'cinema')], { cwd: join(ROOT, 'accord-node'), stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  await p.exited;
  return out.trim();
};
const found = await call('accord_search', { schema: 'events', type: 'event.session', filters: [{ path: 'kind', op: 'eq', value: 'cinema' }] });
for (const h of found.hits) console.log(`  ${h.id}: ${h.record.title} — ${h.record.starts_at}, ${h.record.price.amount / 100} ₽, ${h.record.ticket}`);
const comedy = found.hits.find((h: any) => h.record.ticket === 'transferable');
const prep = await call('tickets_prepare', { hit: comedy.id, count: 2 });
console.log(`the AI prepares the purchase: ${JSON.stringify(prep.summary)}`);
console.log(`bought: ${JSON.stringify(await approve(prep.confirmation))}`);
console.log(`tickets: ${JSON.stringify((await call('tickets_list')).tickets)}`);
const page = await (await ownerRequest(GW, token)).text();
const code = /accordhold:[A-Za-z0-9_-]+/.exec(page)![0];
console.log(await cinema('admit', code));
console.log(await cinema('admit', code));
await mcp.close();
process.exit(0);
