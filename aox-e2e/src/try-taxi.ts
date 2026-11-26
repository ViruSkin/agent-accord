// Проверка такси в локальной сети (bun run local уже поднята): ИИ по MCP заказывает и выбирает машину,
// человек подтверждает на своей странице, водитель отмечает поездку командной строкой машины (отдельные процессы).
// Запуск: bun src/try-taxi.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const ROOT = new URL('../../', import.meta.url).pathname;
const D = join(ROOT, 'aox-e2e', 'local-data');
const GW = 'http://127.0.0.1:7700';
const key = readFileSync(join(D, 'ai-key'), 'utf8').trim();
const token = readFileSync(join(D, 'gateway', 'owner-token'), 'utf8').trim();
const confirmUrl = `${GW}/confirm?token=${encodeURIComponent(token)}`;

const mcp = new Client({ name: 'try-taxi', version: '0' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${GW}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(`${name}: ${r.content[0]!.text}`);
  return JSON.parse(r.content[0]!.text);
};
let after = (await call('aox_next_event', { after: 0 })).seq ?? 0;
const seen: any[] = [];
const used = new Set<number>();
/** Следующее ещё не разобранное событие, подходящее под условие (уже пришедшие — тоже). */
const next = async (pred: (e: any) => boolean) => {
  const old = seen.find(e => !used.has(e.seq) && pred(e));
  if (old) { used.add(old.seq); return old; }
  for (;;) { const e = await call('aox_next_event', { after }); after = e.seq; seen.push(e); if (pred(e)) { used.add(e.seq); return e; } }
};
const approve = async (id: string) => { const f = new FormData(); f.set('id', id); f.set('decision', 'yes'); await fetch(confirmUrl, { method: 'POST', body: f, redirect: 'manual' }); };
const car = async (...args: string[]) => {
  const p = Bun.spawn(['bun', 'examples/taxi/car-cli.ts', ...args, '--data', join(D, 'car1')], { cwd: join(ROOT, 'aox-node'), stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  if (await p.exited !== 0) throw new Error(out);
  return out.trim();
};
const say = (s: string) => console.log(s);

await call('aox_open_sphere', { name: 'taxi' });            // у такси нет схемы поиска — сферу открывает ИИ сам
const ord = await call('taxi_order', { pickup: { lat_e6: 55_760_000, lon_e6: 37_640_000 }, dropoff: { lat_e6: 55_800_000, lon_e6: 37_700_000 }, mode: 'tariff' });
say(`заказ принят индексатором, машин рядом: ${ord.cars_nearby}, маршрут ${ord.route_m} м`);
const bids: any[] = [];
while (bids.length < ord.cars_nearby) { const e = await next(x => x.kind === 'taxi.bid' && x.data.order === ord.order); bids.push(e.data); say(`  ответ ${e.data.bid}: ${e.data.price.amount / 100} ₽, подача ~${e.data.eta_min} мин`); }
const cheapest = bids.sort((a, b) => a.price.amount - b.price.amount)[0];
const book = await call('taxi_book', { bid: cheapest.bid });
say(`ИИ выбрал ${cheapest.bid}: ${JSON.stringify(book.summary)}`);
await approve(book.confirmation);
const done = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === book.confirmation);
if (done.kind !== 'action.done') throw new Error(JSON.stringify(done.data));
const id = done.data.result.agreement as string;
say(`человек подтвердил, поездка ${id}`);
// водитель подаёт, когда оба залога в сделке: неустойку машина вносит сама по событию оплаты, залог неявки — шлюз при брони
const deposits = () => seen.filter(e => e.kind === 'escrow.deposit' && e.data.agreement === id).length;
while (deposits() < 2) { const e = await call('aox_next_event', { after }); after = e.seq; seen.push(e); }
say(await car('arrived', id));
await next(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'arrived');
say('ИИ узнал: машина подъехала');
const page = await (await fetch(confirmUrl)).text();
const code = /aoxmeet:[A-Za-z0-9_-]+/.exec(page)?.[0];
if (!code) throw new Error('нет кода встречи на странице человека');
say(await car('met', id, code));
say(await car('dropped', id));
const ok = await call('taxi_report', { agreement: id, event: 'ok' });
await approve(ok.confirmation);
await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === ok.confirmation);
await next(e => e.kind === 'escrow.closed' && e.data.agreement === id);
say('поездка закрыта, водитель забрал оплату сам');
await mcp.close();
process.exit(0);
