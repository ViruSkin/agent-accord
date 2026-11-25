// Проверка клиники и аптеки в локальной сети (bun run local уже поднята): ИИ по MCP записывает человека к терапевту
// по страховке, клиника отмечает приход по коду, приём и выписывает рецепт; ИИ забирает документы и покупает
// лекарство по рецепту с самовывозом; аптека выдаёт по коду, гася рецепт в сети. Запуск: bun src/try-clinic.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const ROOT = new URL('../../', import.meta.url).pathname;
const D = join(ROOT, 'aox-e2e', 'local-data');
const GW = 'http://127.0.0.1:7700';
const key = readFileSync(join(D, 'ai-key'), 'utf8').trim();
const token = readFileSync(join(D, 'gateway', 'owner-token'), 'utf8').trim();
const confirmUrl = `${GW}/confirm?token=${encodeURIComponent(token)}`;

const mcp = new Client({ name: 'try-clinic', version: '0' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${GW}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(`${name}: ${r.content[0]!.text}`);
  return JSON.parse(r.content[0]!.text);
};
let after = (await call('aox_next_event', { after: 0 })).seq ?? 0;
const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await call('aox_next_event', { after }); after = e.seq; if (pred(e)) return e; } };
const approve = async (id: string) => {
  const f = new FormData(); f.set('id', id); f.set('decision', 'yes'); await fetch(confirmUrl, { method: 'POST', body: f, redirect: 'manual' });
  const d = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === id);
  if (d.kind !== 'action.done') throw new Error(JSON.stringify(d.data));
  return d.data.result;
};
const cli = async (script: string, data: string, ...args: string[]) => {
  const p = Bun.spawn(['bun', script, ...args, '--data', join(D, data)], { cwd: join(ROOT, 'aox-node'), stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  if (await p.exited !== 0) throw new Error(out);
  return out.trim();
};
const codes = async () => [...(await (await fetch(confirmUrl)).text()).matchAll(/aoxmeet:[A-Za-z0-9_-]+/g)].map(m => m[0]);
const say = (s: string) => console.log(s);

say(`полисы человека: ${JSON.stringify((await call('docs_fetch')))}`);
const found = await call('aox_search', { schema: 'clinic', type: 'clinic.service', filters: [{ path: 'category', op: 'eq', value: 'therapy' }] });
const h = found.hits[0];
const prep = await call('clinic_prepare', { hit: h.id, at: new Date(Date.now() + 3 * 60_000).toISOString() });
say(`ИИ готовит запись: ${JSON.stringify(prep.summary)}`);
const id = (await approve(prep.confirmation)).agreement as string;
say(`записан: ${id}`);
const before = new Set(await codes());
say(await cli('examples/clinic/clinic-cli.ts', 'clinic', 'checkin', id, (await codes()).at(-1)!));
say(await cli('examples/clinic/clinic-cli.ts', 'clinic', 'serve', id, '--doctor', 'd-ivanova', '--summary', 'ОРВИ; покой, питьё', '--diagnosis', 'J06.9'));
say(await cli('examples/clinic/clinic-cli.ts', 'clinic', 'rx', id, '--doctor', 'd-ivanova', '--inn', 'amoxicillin', '--form', 'capsules', '--dose', '500 mg', '--quantity', '1', '--diagnosis', 'J06.9'));
await approve((await call('clinic_report', { agreement: id, event: 'received' })).confirmation);
say('приём подтверждён: клинике — доля страховой и доплата человека');
say(`новые документы: ${JSON.stringify(await call('docs_fetch'))}`);
const rx = (await call('docs_list', { type: 'health.rx' })).documents.at(-1).id;
const drugs = await call('aox_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', filters: [{ path: 'variants.attributes.inn', op: 'eq', value: 'amoxicillin' }] });
const buy = await call('commerce_prepare_purchase', { hit: drugs.hits[0].id, quantity: 1, fulfillment: 'pickup', document: rx });
say(`ИИ готовит покупку по рецепту: ${JSON.stringify(buy.summary)}`);
const pid = (await approve(buy.confirmation)).agreementId as string;
say(await cli('examples/pharmacy/pharmacy-cli.ts', 'pharmacy', 'ready', pid));
const code = (await codes()).filter(c => !before.has(c)).at(-1)!;
say(await cli('examples/pharmacy/pharmacy-cli.ts', 'pharmacy', 'hand-out', pid, code));
say('лекарство выдано, рецепт погашен в сети');
await mcp.close();
process.exit(0);
