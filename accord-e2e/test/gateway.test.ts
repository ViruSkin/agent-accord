// Внешний ИИ-агент через MCP: подключается к шлюзу по ссылке, ищет и покупает. Человек подтверждает оплату.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// доказательства с нулевым разглашением строятся секундами: всем сценариям — с запасом
setDefaultTimeout(120_000);
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';
import { handOut } from '../../accord-node/examples/shop/shop-service.ts';
import { proximityPair } from '../../accord-core/src/index.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const policy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>, mcp: Client;

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(r.content[0]!.text);
  return JSON.parse(r.content[0]!.text);
};
/** Как это делает ИИ: ждать события по очереди, пока не придёт нужное. */
let lastSeq = 0;
let key = '';
/** Человек подтверждает у себя в шлюзе (по личной ссылке). */
async function approve(id: string, yes = true) {
  const form = new FormData(); form.set('id', id); form.set('decision', yes ? 'yes' : 'no');
  await fetch(srv.confirmUrl, { method: 'POST', body: form, redirect: 'manual' });
  return yes ? waitFor(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === id) : null;
}
async function waitFor(pred: (e: { kind: string; data: any }) => boolean) {
  for (;;) { const e = await call('accord_next_event', { after: lastSeq }); lastSeq = e.seq; if (pred(e)) return e; }
}

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/gateway/', import.meta.url).pathname, policy });
  gw = await Gateway.init(new URL('../.test-data/gateway/gw/', import.meta.url).pathname, { zone: order.zone, address: order.address });
  srv = await startGateway(gw, { port: 0, chain: w.chain, extraTools: commerceTools({ chain: w.chain, arbiters: w.buyerArbiters, policy }) });
  await w.mint(gw.agent.payTo(), 500_000);
  await gw.agent.party!.wallet.waitBalance(CUR, 500_000);
  key = gw.addClient('тестовый ИИ').token;      // ключ подключения выдаёт человек
  // клиент последней версии протокола (2026-07-28)
  mcp = new Client({ name: 'test-ai', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(srv.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
}, 120_000);
afterAll(async () => { await mcp?.close(); srv?.stop(true); w?.stop(); });

describe('доступ к шлюзу', () => {
  test('без ключа и с отозванным ключом — 401; карточка и инструкция открыты', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    expect((await fetch(srv.mcpUrl, { method: 'POST', headers: h, body })).status).toBe(401);
    expect((await fetch(srv.mcpUrl, { method: 'POST', headers: { ...h, authorization: 'Bearer accord_not-a-key' }, body })).status).toBe(401);
    expect((await fetch(srv.url + '/a2a', { method: 'POST', headers: h, body })).status).toBe(401);
    const tmp = gw.addClient('временный');
    gw.revokeClient(tmp.id);
    expect((await fetch(srv.mcpUrl, { method: 'POST', headers: { ...h, authorization: `Bearer ${tmp.token}` }, body })).status).toBe(401);
    expect((await fetch(srv.agentCardUrl)).status).toBe(200);
    expect(await (await fetch(srv.docUrl)).text()).toContain('Authorization: Bearer');
  });
});

describe('ИИ-агент через MCP', () => {
  test('по ссылке получает инструкцию и инструменты', async () => {
    expect(mcp.getInstructions()).toContain('Accord');
    const names = (await mcp.listTools()).tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['accord_whoami', 'accord_add_indexer', 'accord_schemas', 'accord_search', 'accord_next_event', 'accord_report', 'commerce_prepare_purchase']));
    expect(names.some(n => n.includes('confirm'))).toBe(false);          // подтвердить сам ИИ не может
    const guide = await mcp.readResource({ uri: 'accord://guide' });
    expect((guide.contents[0] as { text: string }).text).toContain('accord_search');
  });

  test('подключает индексатор по ссылке, ищет, готовит покупку; человек подтверждает; дальше всё приходит событиями', async () => {
    expect((await call('accord_whoami')).indexers).toEqual([]);
    const ix = await call('accord_add_indexer', { url: w.indexers[0]!.url });
    expect(ix.schemas[0].name).toBe('goods');
    const schemas = await call('accord_schemas', { name: 'goods' });
    expect(Object.keys(schemas.goods.record_types)).toContain('commerce.listing');

    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant',
      filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }, { path: 'variants.attributes.volume', op: 'range', min: 2000 }] });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    expect(hit).toBeDefined();

    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 1 });
    expect(prep.status).toBe('ждёт подтверждения человека');
    expect(JSON.stringify(prep)).not.toContain(order.address.street);  // адрес ИИ не видит

    // человек: без личной ссылки — нельзя; по ссылке — подтверждает
    expect((await fetch(srv.mcpUrl.replace('/mcp', '/confirm'))).status).toBe(403);
    const form = new FormData(); form.set('id', prep.confirmation); form.set('decision', 'yes');
    await fetch(srv.confirmUrl, { method: 'POST', body: form, redirect: 'manual' });

    const done = await waitFor(e => e.kind === 'action.done' || e.kind === 'action.failed');
    if (done.kind !== 'action.done') throw new Error(`действие не выполнено: ${JSON.stringify(done.data)}`);
    const id = done.data.result.agreementId;
    expect(done.data.result.escrow.height).toBeGreaterThan(0);        // оплата заблокирована в сети

    // магазин и курьер исполняют — ИИ узнаёт событиями
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const delivered = await waitFor(e => e.kind === 'escrow.fact' && e.data.change.event === 'delivered');
    expect(delivered.data.agreement).toBe(id);

    // человек сказал «получил» — ИИ готовит факт; без подтверждения человека деньги не двигаются
    const rep = await call('accord_report', { agreement: id, event: 'received' });
    expect(rep.status).toBe('ждёт подтверждения человека');
    expect(gw.agent.party!.deal(id)!.closed).toBe(false);
    const res = (await approve(rep.confirmation))!;
    expect(res.data.result.accepted_in_block).toBeGreaterThan(0);      // подтверждено — факт в сети
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);   // стороны забрали свои строки, сделка закрыта
    // отзыв через ИИ — и репутация магазина видна в следующем поиске
    const rv = await call('accord_review', { agreement: id, role: 'seller', rating: 5, text: 'хорошая краска' });
    expect((await approve(rv.confirmation))!.data.result.sent_to_indexers).toBe(1);
    const again = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }] });
    const mine = again.hits.find((h: any) => h.author === w.shop.node.did);
    expect(mine.author_reputation.reviewed_deals).toBe(1);
    expect(mine.author_reputation.rating).toBe(5);
  });

  test('самовывоз через ИИ: без адреса, «готово» приходит событием, у прилавка — встреча по ближнему каналу, согласие на странице человека', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', text: 'лампа' });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 1, fulfillment: 'pickup' });
    expect(prep.summary.fulfillment).toBe('pickup');
    expect(prep.summary.pickup_at.code).toBe('store-1');
    const done = (await approve(prep.confirmation))!;
    const id = done.data.result.agreementId;
    const a = gw.agent.deals.agreement(id)!;
    expect(a.offer.roles.carrier).toBeUndefined();
    expect((a.offer.terms as Record<string, unknown>).address).toBeUndefined();  // адрес магазину не нужен и не передан
    await w.shop.node.fact(id, 'ready');
    expect((await waitFor(e => e.kind === 'escrow.fact' && e.data.change.event === 'ready')).data.agreement).toBe(id);
    // у прилавка: терминал магазина вызывает телефон человека; согласие — на его странице, ИИ видит лишь запрос
    const [counter, phone] = proximityPair();
    const answered = gw.answerMeeting(phone);
    const handed = handOut(w.shop.node, id, counter);
    const asked = await waitFor(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Встреча по сделке'));
    expect(asked.data.details.agreement).toBe(id);
    await approve(asked.data.id);
    expect((await handed).ok).toBe(true);
    expect(await answered).not.toBeNull();
    const rep = await call('accord_report', { agreement: id, event: 'received' });
    await approve(rep.confirmation);
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);
  });

  test('события приходят сами по подписке на accord://events (MCP 2026-07-28), без вызова инструментов', async () => {
    const updates: string[] = [];
    let got!: () => void; const arrived = new Promise<void>(r => { got = r; });
    mcp.setNotificationHandler('notifications/resources/updated', (n: { params: { uri: string } }) => { updates.push(n.params.uri); got(); });
    const sub = await mcp.listen({ resourceSubscriptions: ['accord://events'] });
    gw.push('demo.event', { hello: 'world' });                        // любое событие шлюза
    await arrived;
    expect(updates).toContain('accord://events');
    const r = await mcp.readResource({ uri: 'accord://events' });
    expect((r.contents[0] as { text: string }).text).toContain('demo.event');
    await sub.close();
  });

  test('спор через ИИ: commerce_dispute → арбитр решает → ИИ получает решение и выплаты событиями', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', text: 'лампа' });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 2 });
    const arb = w.arbiters.find(x => x.a.did === prep.summary.arbiter)!;
    expect(arb).toBeDefined();
    const fee = prep.summary.arbiter_fee_if_dispute.amount;
    expect(fee).toBeGreaterThan(0);
    const form = new FormData(); form.set('id', prep.confirmation); form.set('decision', 'yes');
    await fetch(srv.confirmUrl, { method: 'POST', body: form, redirect: 'manual' });
    const done = await waitFor(e => e.kind === 'action.done' && e.data.id === prep.confirmation);
    const id = done.data.result.agreementId;
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const ask = await call('commerce_dispute', { agreement: id, reason: 'пришли лампы не той цветовой температуры' });
    expect(ask.summary.deposit).toBe(fee);                             // человек видит размер залога до подтверждения
    const d = (await approve(ask.confirmation))!.data.result;
    expect(d.case).toBe('open');
    expect(d.deposit).toBe(fee);                                       // шлюз внёс залог — плату арбитру
    expect(arb.a.case(id)?.statement).toContain('цветовой');
    await arb.a.rule(id, { amounts: { carrier: 1 }, forfeit: ['seller'], reason: 'товар не тот — магазину ничего, доставке 1 коп.' });
    await waitFor(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'ruling');
    expect(String(gw.agent.party!.deal(id)!.facts.find(f => f.event === 'ruling')!.data && (gw.agent.party!.deal(id)!.facts.find(f => f.event === 'ruling')!.data as { reason: string }).reason)).toContain('не тот');
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);
  });

  test('человек отклонил — сделки нет, деньги не тронуты', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', text: 'шланг', group: 'variant' });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    const before = w.bal(gw.agent.party);
    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 1 });
    const form = new FormData(); form.set('id', prep.confirmation); form.set('decision', 'no');
    await fetch(srv.confirmUrl, { method: 'POST', body: form, redirect: 'manual' });
    const e = await waitFor(x => x.kind === 'confirmation.declined');
    expect(e.data.id).toBe(prep.confirmation);
    expect(w.bal(gw.agent.party)).toBe(before);
  });
});
