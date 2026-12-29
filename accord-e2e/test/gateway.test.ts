// An external AI agent over MCP: connects to the gateway by a link, searches and buys. The person confirms the payment.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// zero-knowledge proofs take seconds to build: all scenarios get a margin
setDefaultTimeout(120_000);
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Gateway, startGateway, ownerRequest } from '../../accord-gateway/src/index.ts';
import { bringBack, commerceTools, returnsSection } from '../../accord-gateway/examples/commerce/purchase.ts';
import { acceptReturnAtCounter, handOut } from '../../accord-node/examples/shop/shop-service.ts';
import { createEnvelope, generateKeyPair, HttpChannel, MT_ARBITER_WHERE, proximityPair, request, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const policy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>, mcp: Client;

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  if (r.isError) throw new Error(r.content[0]!.text);
  return JSON.parse(r.content[0]!.text);
};
/** How an AI does it: wait for events one by one until the needed one arrives. */
let lastSeq = 0;
let key = '';
/** The person confirms in their gateway (by the personal link). */
async function approve(id: string, yes = true) {
  const form = new FormData(); form.set('id', id); form.set('decision', yes ? 'yes' : 'no');
  await ownerRequest(srv.url, gw.ownerToken, { method: 'POST', body: form, redirect: 'manual' });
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
  key = gw.addClient('test AI').token;      // the connection key is issued by the person
  // client of the latest protocol version (2026-07-28)
  mcp = new Client({ name: 'test-ai', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(srv.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
}, 120_000);
afterAll(async () => { await mcp?.close(); srv?.stop(true); w?.stop(); });

describe('access to the gateway', () => {
  test('without a key and with a revoked key — 401; the card and the instructions are public', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    expect((await fetch(srv.mcpUrl, { method: 'POST', headers: h, body })).status).toBe(401);
    expect((await fetch(srv.mcpUrl, { method: 'POST', headers: { ...h, authorization: 'Bearer accord_not-a-key' }, body })).status).toBe(401);
    expect((await fetch(srv.url + '/a2a', { method: 'POST', headers: h, body })).status).toBe(401);
    const tmp = gw.addClient('temporary');
    gw.revokeClient(tmp.id);
    expect((await fetch(srv.mcpUrl, { method: 'POST', headers: { ...h, authorization: `Bearer ${tmp.token}` }, body })).status).toBe(401);
    expect((await fetch(srv.agentCardUrl)).status).toBe(200);
    expect(await (await fetch(srv.docUrl)).text()).toContain('Authorization: Bearer');
  });
});

describe('AI agent over MCP', () => {
  test('gets the instructions and tools by the link', async () => {
    expect(mcp.getInstructions()).toContain('Accord');
    const names = (await mcp.listTools()).tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['accord_whoami', 'accord_add_indexer', 'accord_schemas', 'accord_search', 'accord_next_event', 'accord_report', 'commerce_prepare_purchase']));
    expect(names.some(n => n.includes('confirm'))).toBe(false);          // the AI cannot confirm by itself
    const guide = await mcp.readResource({ uri: 'accord://guide' });
    expect((guide.contents[0] as { text: string }).text).toContain('accord_search');
  });

  test('connects an indexer by link, searches, prepares a purchase; the person confirms; from then on everything arrives as events', async () => {
    expect((await call('accord_whoami')).indexers).toEqual([]);
    const ix = (await approve((await call('accord_add_indexer', { url: w.indexers[0]!.url })).confirmation))!.data.result;   // where searches go is the person's decision too
    expect(ix.schemas[0].name).toBe('goods');
    const schemas = await call('accord_schemas', { name: 'goods' });
    expect(Object.keys(schemas.goods.record_types)).toContain('commerce.listing');

    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant',
      filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }, { path: 'variants.attributes.volume', op: 'range', min: 2000 }] });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    expect(hit).toBeDefined();

    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 1 });
    expect(prep.status).toBe('waiting for the person\'s confirmation');
    expect(JSON.stringify(prep)).not.toContain(order.address.street);  // the AI does not see the address

    // the person: not possible without the personal link; confirms by the link
    expect((await fetch(srv.mcpUrl.replace('/mcp', '/confirm'))).status).toBe(403);
    const form = new FormData(); form.set('id', prep.confirmation); form.set('decision', 'yes');
    await ownerRequest(srv.url, gw.ownerToken, { method: 'POST', body: form, redirect: 'manual' });

    const done = await waitFor(e => e.kind === 'action.done' || e.kind === 'action.failed');
    if (done.kind !== 'action.done') throw new Error(`action not completed: ${JSON.stringify(done.data)}`);
    const id = done.data.result.agreementId;
    expect(done.data.result.escrow.height).toBeGreaterThan(0);        // the payment is locked in the network

    // the shop and the courier perform — the AI learns through events
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const delivered = await waitFor(e => e.kind === 'escrow.fact' && e.data.change.event === 'delivered');
    expect(delivered.data.agreement).toBe(id);

    // the person said "received" — the AI prepares the fact; without the person's confirmation the money does not move
    const rep = await call('accord_report', { agreement: id, event: 'received' });
    expect(rep.status).toBe('waiting for the person\'s confirmation');
    expect(gw.agent.party!.deal(id)!.closed).toBe(false);
    const res = (await approve(rep.confirmation))!;
    expect(res.data.result.accepted_in_block).toBeGreaterThan(0);      // confirmed — the fact is in the network
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);   // the parties claimed their lines, the deal is closed
    // a review through the AI — and the shop's reputation is visible in the next search
    const rv = await call('accord_review', { agreement: id, role: 'seller', rating: 5, text: 'good paint' });
    expect((await approve(rv.confirmation))!.data.result.sent_to_indexers).toBe(1);
    const again = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }] });
    const mine = again.hits.find((h: any) => h.author === w.shop.node.did);
    expect(mine.author_reputation.reviewed_deals).toBe(1);
    expect(mine.author_reputation.rating).toBe(5);
  });

  test('pickup through the AI: no address, "ready" arrives as an event, at the counter — a meeting over the near channel, consent on the person\'s page', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', text: 'bulb' });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 1, fulfillment: 'pickup' });
    expect(prep.summary.fulfillment).toBe('pickup');
    expect(prep.summary.pickup_at.code).toBe('store-1');
    const done = (await approve(prep.confirmation))!;
    const id = done.data.result.agreementId;
    const a = gw.agent.deals.agreement(id)!;
    expect(a.offer.roles.carrier).toBeUndefined();
    expect((a.offer.terms as Record<string, unknown>).address).toBeUndefined();  // the shop does not need the address and it is not passed
    await w.shop.node.fact(id, 'ready');
    expect((await waitFor(e => e.kind === 'escrow.fact' && e.data.change.event === 'ready')).data.agreement).toBe(id);
    // at the counter: the shop's terminal calls the person's phone; consent is on their page, the AI sees only the request
    const [counter, phone] = proximityPair();
    const answered = gw.answerMeeting(phone);
    const handed = handOut(w.shop.node, id, counter);
    const asked = await waitFor(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Meeting for the deal'));
    expect(asked.data.details.agreement).toBe(id);
    await approve(asked.data.id);
    expect((await handed).ok).toBe(true);
    expect(await answered).not.toBeNull();
    const rep = await call('accord_report', { agreement: id, event: 'received' });
    await approve(rep.confirmation);
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);
  });

  test('return and claim through the AI: one of two bulbs goes back over the counter; the shop does not take the other — a claim to the arbiter of the purchase', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', text: 'bulb' });
    const prep = await call('commerce_prepare_purchase', { hit: found.hits.find((h: any) => h.author === w.shop.node.did).id, quantity: 2, fulfillment: 'pickup' });
    expect(prep.summary.returns.days).toBeGreaterThan(0);              // the shop's rules are seen before the purchase
    const id = (await approve(prep.confirmation))!.data.result.agreementId, sku = prep.summary.sku, price = prep.summary.goods_max.amount;
    await expect(call('accord_claim', { agreement: id, role: 'seller', amount: 1, statement: 'early' })).rejects.toThrow('still open');
    await w.shop.node.fact(id, 'ready');
    const [counter, phone] = proximityPair(), met = gw.answerMeeting(phone), handed = handOut(w.shop.node, id, counter);
    await approve((await waitFor(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Meeting for the deal'))).data.id);
    await Promise.all([met, handed]);
    await approve((await call('accord_report', { agreement: id, event: 'received' })).confirmation);
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);

    // the shop has moved since: the buyer finds it through the arbiter of the purchase
    const old = w.shop.url, arb = w.arbiters[0]!, q0 = (gw.agent.deals.agreement(id)!.offer.terms as { arbiter_quotes: { id: string; issuer: string }[] }).arbiter_quotes.find(q => q.issuer === arb.a.did)!;
    await w.shop.move();
    expect(gw.agent.deals.urlOf(id, w.shop.node.did)).toBe(old + '/');
    await w.shop.node.whereabouts.at(w.shop.url);
    const nosy = generateKeyPair(), where = (k: KeyPair, body: Json) => request(new HttpChannel(arb.url), k, createEnvelope(k, { to: arb.a.did, type: MT_ARBITER_WHERE, body }), MT_ARBITER_WHERE);
    await expect(where(nosy, { quote: q0.id, side: w.shop.node.did })).rejects.toThrow('no such quote');
    expect((await where(gw.agent.keys, { quote: q0.id, side: nosy.did })).body).toEqual({ url: null });
    expect(await gw.agent.deals.locate(id, nosy.did)).toBeNull();

    await expect(call('commerce_return', { agreement: id, items: [{ sku: 'another', quantity: 1 }] })).rejects.toThrow('accord_claim');
    const ret = await call('commerce_return', { agreement: id, items: [{ sku, quantity: 1 }] });
    expect(gw.agent.deals.urlOf(id, w.shop.node.did)).toBe(w.shop.url);   // remembered
    expect(ret.summary).toMatchObject({ refund: { amount: price / 2, currency: CUR }, items: [{ sku, quantity: 1 }] });
    const rid = (await approve(ret.confirmation))!.data.result.return;
    if (!gw.agent.party!.myLines(rid).length) await waitFor(e => e.kind === 'escrow.opened' && e.data.agreement === rid);
    expect(returnsSection(gw)).toContain(String(price / 200));
    const [mine, terminal] = proximityPair(), back = bringBack(gw, mine), taken = acceptReturnAtCounter(w.shop.node, rid, terminal);
    const q = await waitFor(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Give the goods back'));
    await approve(q.data.id);
    expect((await back)!.ok).toBe(true);
    expect(await taken).not.toBeNull();
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === rid);
    expect(returnsSection(gw)).toBe('');

    const ask = await call('accord_claim', { agreement: id, role: 'seller', amount: price / 2, statement: 'the shop does not take the second bulb back' });
    expect(ask.summary.arbiter_fee).toBeGreaterThan(0);                // the person sees the fee before confirming
    expect(ask.summary.note).toBeUndefined();                          // the gateway remembers where the shop is
    const told = new Promise<void>(r => { const off = w.shop.node.claims.on(() => { queueMicrotask(() => off()); r(); }); });
    const { claim } = (await approve(ask.confirmation))!.data.result;
    await told;
    expect((await call('accord_claim', { agreement: id, role: 'seller', amount: 1, statement: 'again' })).summary.claim).toBe(claim);   // the same claim, not a second one
    await w.shop.node.claims.answer(claim, { text: 'the box is damaged', deposit: true });
    await w.arbiters[0]!.a.rule(claim, { amounts: { claimant: price / 2 }, reason: 'the rules do not speak of the box' });
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === claim);
    await expect(call('accord_claim', { agreement: id, role: 'seller', amount: 1, statement: 'more' })).rejects.toThrow('already ruled');
  });

  test('events arrive by themselves by a subscription to accord://events (MCP 2026-07-28), without tool calls', async () => {
    const updates: string[] = [];
    let got!: () => void; const arrived = new Promise<void>(r => { got = r; });
    mcp.setNotificationHandler('notifications/resources/updated', (n: { params: { uri: string } }) => { updates.push(n.params.uri); got(); });
    const sub = await mcp.listen({ resourceSubscriptions: ['accord://events'] });
    gw.push('demo.event', { hello: 'world' });                        // any gateway event
    await arrived;
    expect(updates).toContain('accord://events');
    const r = await mcp.readResource({ uri: 'accord://events' });
    expect((r.contents[0] as { text: string }).text).toContain('demo.event');
    await sub.close();
  });

  test('dispute through the AI: commerce_dispute → the arbiter rules → the AI gets the ruling and the payouts as events', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', text: 'bulb' });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 2 });
    expect(prep.summary.arbiters).toEqual([w.arbiters[0]!.a.did]);      // the second one's fee is above the caps
    const fee = prep.summary.arbiter_fee_if_dispute.amount;
    expect(fee).toBeGreaterThan(0);
    const form = new FormData(); form.set('id', prep.confirmation); form.set('decision', 'yes');
    await ownerRequest(srv.url, gw.ownerToken, { method: 'POST', body: form, redirect: 'manual' });
    const done = await waitFor(e => e.kind === 'action.done' && e.data.id === prep.confirmation);
    const id = done.data.result.agreementId;
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const ask = await call('commerce_dispute', { agreement: id, reason: 'bulbs of the wrong color temperature arrived' });
    expect(ask.summary.deposit).toBe(fee);                             // the person sees the size of the deposit before confirming
    const d = (await approve(ask.confirmation))!.data.result;
    expect(d.case).toBe('open');
    expect(d.deposit).toBe(fee);                                       // the gateway made the deposit — the arbiter's fee
    const arb = w.arbiters.find(x => x.a.did === d.arbiter)!;
    expect(arb.a.case(id)?.statement).toContain('color temperature');
    await arb.a.rule(id, { amounts: { carrier: 1 }, forfeit: ['seller'], reason: 'wrong goods — nothing to the shop, 1 kopeck to delivery' });
    await waitFor(e => e.kind === 'escrow.fact' && e.data.agreement === id && e.data.change.event === 'ruling');
    expect(String(gw.agent.party!.deal(id)!.facts.find(f => f.event === 'ruling')!.data && (gw.agent.party!.deal(id)!.facts.find(f => f.event === 'ruling')!.data as { reason: string }).reason)).toContain('wrong goods');
    await waitFor(e => e.kind === 'escrow.closed' && e.data.agreement === id);
  });

  test('the person declined — no deal, the money is untouched', async () => {
    const found = await call('accord_search', { schema: 'goods', type: 'commerce.listing', text: 'hose', group: 'variant' });
    const hit = found.hits.find((h: any) => h.author === w.shop.node.did);
    const before = w.bal(gw.agent.party);
    const prep = await call('commerce_prepare_purchase', { hit: hit.id, quantity: 1 });
    const form = new FormData(); form.set('id', prep.confirmation); form.set('decision', 'no');
    await ownerRequest(srv.url, gw.ownerToken, { method: 'POST', body: form, redirect: 'manual' });
    const e = await waitFor(x => x.kind === 'confirmation.declined');
    expect(e.data.id).toBe(prep.confirmation);
    expect(w.bal(gw.agent.party)).toBe(before);
  });
});
