// Check of subscriptions in the local network (bun run local is already up): the AI subscribes the person to an online cinema over MCP,
// plays a film, rents a new release, subscribes to a channel; the author publishes a post — the AI reads it; unsubscribing.
// Run: bun src/try-media.ts
import { ownerRequest } from '../../accord-gateway/src/owner.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const ROOT = new URL('../../', import.meta.url).pathname;
const D = join(ROOT, 'accord-e2e', 'local-data');
const GW = 'http://127.0.0.1:7700';
const key = readFileSync(join(D, 'ai-key'), 'utf8').trim();
const token = readFileSync(join(D, 'gateway', 'owner-token'), 'utf8').trim();
const mcp = new Client({ name: 'try-media', version: '0' });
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
const search = async (type: string, path: string, value: string) => (await call('accord_search', { schema: 'media', type, filters: [{ path, op: 'eq', value }] })).hits[0];
const video = await search('media.service', 'kind', 'video');
const sub = await call('media_subscribe', { hit: video.id, plan: 'base' });
console.log(`AI: ${sub.title ?? ''} ${JSON.stringify(sub.summary)}`);
console.log(`subscription: ${JSON.stringify(await approve(sub.confirmation))}`);
console.log(`watching: ${JSON.stringify(await call('media_play', { hit: (await search('media.item', 'code', 'f-river')).id }))}`);
const fresh = await search('media.item', 'code', 'f-new');
console.log(`rental: ${JSON.stringify(await approve((await call('media_buy', { hit: fresh.id })).confirmation))}`);
console.log(`watching the new release: ${JSON.stringify(await call('media_play', { hit: fresh.id }))}`);
const channel = await search('media.service', 'kind', 'channel');
await approve((await call('media_subscribe', { hit: channel.id, plan: 'channel' })).confirmation);
const p = Bun.spawn(['bun', 'examples/media/media-cli.ts', 'post', 'Hello to subscribers from the local network', '--data', join(D, 'media-channel')], { cwd: join(ROOT, 'accord-node'), stdout: 'pipe', stderr: 'pipe' });
console.log((await new Response(p.stdout).text()).trim(), (await new Response(p.stderr).text()).trim());
console.log(`channel: ${JSON.stringify(await call('media_posts', { hit: channel.id }))}`);
await approve((await call('media_cancel', { hit: video.id })).confirmation);
await approve((await call('media_cancel', { hit: channel.id })).confirmation);
console.log(`my access: ${JSON.stringify(await call('media_list'))}`);
await mcp.close();
process.exit(0);
