// Проверка аренды в локальной сети (bun run local уже поднята): ИИ по MCP находит скутер и бронирует, человек подтверждает
// оплату и подписывает акты на своей странице, арендодатель-частник выдаёт и принимает своей командной строкой.
// Запуск: bun src/try-rental.ts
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
const owner = async (...args: string[]) => {
  const p = Bun.spawn(['bun', 'examples/rental/owner-cli.ts', ...args, '--data', join(D, 'rent2')], { cwd: join(ROOT, 'aox-node'), stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  if (await p.exited !== 0) throw new Error(out);
  return out.trim();
};
const say = (s: string) => console.log(s);

const found = await call('aox_search', { schema: 'rental', type: 'rental.vehicle', filters: [{ path: 'category', op: 'eq', value: 'A' }], near_me_radius_m: 10_000 });
for (const h of found.hits) say(`  ${h.id}: ${h.record.model} ${h.record.plate} — ${h.record.price_per_day.amount / 100} ₽/сут., залог ${h.record.deposit.amount / 100} ₽`);
const click = found.hits.find((h: any) => h.record.plate === 'ภก 1001');
const prep = await call('rental_prepare', { hit: click.id, days: 2 });
say(`ИИ готовит аренду: ${JSON.stringify(prep.summary)}`);
await approve(prep.confirmation);
const done = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === prep.confirmation);
if (done.kind !== 'action.done') throw new Error(JSON.stringify(done.data));
const id = done.data.result.agreement as string;
say(`человек подтвердил оплату и залог, аренда ${id}`);
const deposits = () => seen.filter(e => e.kind === 'escrow.deposit' && e.data.agreement === id).length;
while (deposits() < 2) { const e = await call('aox_next_event', { after }); after = e.seq; seen.push(e); }   // залог арендатора и гарантия арендодателя арбитру
const sign = async () => {
  const act = await call('rental_act', { agreement: id });
  say(`ИИ показывает акт: ${act.summary ? JSON.stringify({ ...act.summary, photos: act.summary.photos.length }) : ''}`);
  await approve(act.confirmation);
  await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === act.confirmation);
  const page = await (await fetch(confirmUrl)).text();
  return /aoxmeet:[A-Za-z0-9_-]+/.exec(page.slice(page.indexOf('Подписанные акты')))![0];
};
await owner('act-handover', id);
say(await owner('hand', id, await sign()));
await next(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'handed');
say('ИИ узнал: скутер выдан');
await owner('act-return', id, '--odometer', '10080', '--fuel', '60');
say(await owner('take', id, await sign()));
await next(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'returned');
say('скутер принят; плата за фактический день ушла частнику, залог вернётся сам после срока претензий');
await mcp.close();
process.exit(0);
