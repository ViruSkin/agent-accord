// Check of rentals in the local network (bun run local is already up): the AI finds and books a scooter over MCP, the person confirms
// the payment and signs the handover act on their page, the private owner draws up the act with their own command line.
// The handover itself (a meeting of devices over the near channel, ADR 0026) can't be done from the command line — the scenario ends there.
// Run: bun src/try-rental.ts
import { ownerRequest } from '../../accord-gateway/src/owner.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const ROOT = new URL('../../', import.meta.url).pathname;
const D = join(ROOT, 'accord-e2e', 'local-data');
const GW = 'http://127.0.0.1:7700';
const key = readFileSync(join(D, 'ai-key'), 'utf8').trim();
const token = readFileSync(join(D, 'gateway', 'owner-token'), 'utf8').trim();

const mcp = new Client({ name: 'try-taxi', version: '0' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${GW}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(`${name}: ${r.content[0]!.text}`);
  return JSON.parse(r.content[0]!.text);
};
let after = (await call('accord_next_event', { after: 0 })).seq ?? 0;
const seen: any[] = [];
const used = new Set<number>();
/** The next event not yet handled that matches the condition (including those already received). */
const next = async (pred: (e: any) => boolean) => {
  const old = seen.find(e => !used.has(e.seq) && pred(e));
  if (old) { used.add(old.seq); return old; }
  for (;;) { const e = await call('accord_next_event', { after }); after = e.seq; seen.push(e); if (pred(e)) { used.add(e.seq); return e; } }
};
const approve = async (id: string) => { const f = new FormData(); f.set('id', id); f.set('decision', 'yes'); await ownerRequest(GW, token, { method: 'POST', body: f, redirect: 'manual' }); };
const owner = async (...args: string[]) => {
  const p = Bun.spawn(['bun', 'examples/rental/owner-cli.ts', ...args, '--data', join(D, 'rent2')], { cwd: join(ROOT, 'accord-node'), stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  if (await p.exited !== 0) throw new Error(out);
  return out.trim();
};
const say = (s: string) => console.log(s);

const found = await call('accord_search', { schema: 'rental', type: 'rental.vehicle', filters: [{ path: 'category', op: 'eq', value: 'A' }], near_me_radius_m: 10_000 });
for (const h of found.hits) say(`  ${h.id}: ${h.record.model} ${h.record.plate} — ${h.record.price_per_day.amount / 100} ₽/day, deposit ${h.record.deposit.amount / 100} ₽`);
const click = found.hits.find((h: any) => h.record.plate === 'ภก 1001');
const prep = await call('rental_prepare', { hit: click.id, days: 2 });
say(`the AI prepares the rental: ${JSON.stringify(prep.summary)}`);
await approve(prep.confirmation);
const done = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === prep.confirmation);
if (done.kind !== 'action.done') throw new Error(JSON.stringify(done.data));
const id = done.data.result.agreement as string;
say(`the person confirmed the payment and the deposit, rental ${id}`);
const deposits = () => seen.filter(e => e.kind === 'escrow.deposit' && e.data.agreement === id).length;
while (deposits() < 2) { const e = await call('accord_next_event', { after }); after = e.seq; seen.push(e); }   // the renter's deposit and the owner's guarantee to the arbiter
const sign = async () => {
  const act = await call('rental_act', { agreement: id });
  say(`the AI shows the act: ${act.summary ? JSON.stringify({ ...act.summary, photos: act.summary.photos.length }) : ''}`);
  await approve(act.confirmation);
  await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === act.confirmation);
};
await owner('act-handover', id);
await sign();
say('the handover act is signed by the person; handover at the scooter: the meeting goes over the near channel (Bluetooth LE, NFC) between devices side by side (ADR 0026); not available from the command line — step skipped');
await mcp.close();
process.exit(0);
