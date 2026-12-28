// Check of the taxi in the local network (bun run local is already up): the AI orders and chooses a car over MCP,
// the person confirms on their page, the driver marks the ride with the car's command line (separate processes).
// Run: bun src/try-taxi.ts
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
const car = async (...args: string[]) => {
  const p = Bun.spawn(['bun', 'examples/taxi/car-cli.ts', ...args, '--data', join(D, 'car1')], { cwd: join(ROOT, 'accord-node'), stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  if (await p.exited !== 0) throw new Error(out);
  return out.trim();
};
const say = (s: string) => console.log(s);

await call('accord_open_sphere', { name: 'taxi' });            // the taxi has no search schema — the AI opens the sphere itself
const ord = await call('taxi_order', { pickup: { lat_e6: 55_760_000, lon_e6: 37_640_000 }, dropoff: { lat_e6: 55_800_000, lon_e6: 37_700_000 }, mode: 'tariff' });
say(`order accepted by the indexer, cars nearby: ${ord.cars_nearby}, route ${ord.route_m} m`);
const bids: any[] = [];
while (bids.length < ord.cars_nearby) { const e = await next(x => x.kind === 'taxi.bid' && x.data.order === ord.order); bids.push(e.data); say(`  bid ${e.data.bid}: ${e.data.price.amount / 100} ₽, arrives in ~${e.data.eta_min} min`); }
const cheapest = bids.sort((a, b) => a.price.amount - b.price.amount)[0];
const book = await call('taxi_book', { bid: cheapest.bid });
say(`the AI chose ${cheapest.bid}: ${JSON.stringify(book.summary)}`);
await approve(book.confirmation);
const done = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === book.confirmation);
if (done.kind !== 'action.done') throw new Error(JSON.stringify(done.data));
const id = done.data.result.agreement as string;
say(`the person confirmed, ride ${id}`);
// the driver sets off once both deposits are in the deal: the car pays in its penalty itself on the payment event, the gateway pays in the no-show deposit when booking
const deposits = () => seen.filter(e => e.kind === 'escrow.deposit' && e.data.agreement === id).length;
while (deposits() < 2) { const e = await call('accord_next_event', { after }); after = e.seq; seen.push(e); }
say(await car('arrived', id));
await next(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'arrived');
say('the AI learned: the car has arrived');
say('boarding: the meeting goes over the near channel (Bluetooth LE, NFC) between devices side by side (ADR 0026); not available from the command line — step skipped');
say(await car('dropped', id));
const ok = await call('taxi_report', { agreement: id, event: 'ok' });
await approve(ok.confirmation);
await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === ok.confirmation);
await next(e => e.kind === 'escrow.closed' && e.data.agreement === id);
say('the ride is closed, the driver claimed the payment himself');
await mcp.close();
process.exit(0);
