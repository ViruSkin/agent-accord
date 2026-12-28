// AP2 over A2A (spec 14 §A2A): mandates as data parts with AP2 v0.2 keys, the extension in the A2A-Extensions header.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { Role, TaskState, type Part } from '@a2a-js/sdk';
import { Gateway, generateEcKey, closeMandate, verifyJws, VCT, type EcKeyPair, type PaymentRequest } from '../src/index.ts';
import { a2aHandler, agentCard, AP2_A2A_EXTENSION_URI, AP2_CHECKOUT_MANDATE_KEY, AP2_PAYMENT_MANDATE_KEY, AP2_CHECKOUT_RECEIPT_KEY, AP2_PAYMENT_RECEIPT_KEY } from '../src/a2a.ts';
import { ap2Tools } from '../src/ap2/ap2.ts';

const dir = new URL('../.test-data/a2a-ap2/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const gw = await Gateway.init(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const base = 'http://gw.test';
const tools = () => ap2Tools(gw);
const h = a2aHandler(gw, tools, () => base);
/** An A2A client without a network: requests go straight to the gateway's handler. */
async function client(extensions: string[]) {
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = new Request(input, init);
    if (extensions.length) req.headers.set('A2A-Extensions', extensions.join(', '));
    return new URL(req.url).pathname === '/a2a' ? h.rpc(req, 'ai') : h.card();
  }) as typeof fetch;
  return new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, { transports: [new JsonRpcTransportFactory({ fetchImpl })] })).createFromAgentCard(agentCard(base, tools()));
}
const data = (value: unknown): Part => ({ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' });
const request = (parts: Part[]) => ({ tenant: '', configuration: undefined, metadata: undefined,
  message: { messageId: crypto.randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER, parts, metadata: undefined, extensions: [AP2_A2A_EXTENSION_URI], referenceTaskIds: [] } });
async function send(c: Awaited<ReturnType<typeof client>>, parts: Part[]) {
  const out: Record<string, unknown> = {};
  let last: TaskState | undefined, text = '';
  for await (const e of c.sendMessageStream(request(parts))) {
    const p = e.payload;
    if (p?.$case === 'artifactUpdate') for (const q of p.value.artifact?.parts ?? []) if (q.content?.$case === 'data') Object.assign(out, q.content.value);
    if (p?.$case === 'statusUpdate') last = p.value.status?.state;
    if (p?.$case === 'message') text = p.value.parts.map(q => q.content?.$case === 'text' ? q.content.value : '').join(' ');
  }
  return { out, last, text };
}

const shop = { id: 'did:accord:shop', name: 'Corner shop' };
const pay = (amount: number): PaymentRequest => ({ payee: shop, amount: { amount, currency: 'THB' }, items: [{ id: 'tea', title: 'Tea', quantity: 1 }] });
async function waitFor(kind: string, pred: (d: Record<string, unknown>) => boolean, after = 0) {
  for (;;) { const e = await gw.nextEvent(after); after = e.seq; if (e.kind === kind && pred(e.data as Record<string, unknown>)) return e.data as Record<string, unknown>; }
}
async function openMandates(agent: EcKeyPair) {
  const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [{ type: 'checkout.allowed_merchants', allowed: [shop] }],
    payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }] }) as { confirmation: string };
  const from = gw.lastSeq();
  await gw.decide(r.confirmation, true);
  return (await waitFor('action.done', d => d.id === r.confirmation, from)).result as { checkout_mandate: string; payment_mandate: string };
}
async function closed(agent: EcKeyPair, m: { checkout_mandate: string; payment_mandate: string }, amount: number) {
  const c = gw.requestConfirmation('Pay for tea', {}, async () => ({ agreement: 'a1' }), undefined, pay(amount));
  const p = await gw.ap2.checkout(c.id);
  const ck = await closeMandate(m.checkout_mandate, agent, { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash }, gw.did, p.nonce);
  const pm = await closeMandate(m.payment_mandate, agent, { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: { id: 'accord', type: 'accord.money', description: 'issuers\' money on the Accord network (escrow)' } }, gw.did, p.nonce);
  return { c, ck, pm };
}

test('the card declares the AP2 extension with the exact URI', () => {
  const ext = agentCard(base, tools()).capabilities?.extensions ?? [];
  expect(ext.map(e => e.uri)).toEqual([AP2_A2A_EXTENSION_URI]);
  expect(agentCard(base, []).capabilities?.extensions).toEqual([]);
});

test('payment by mandates over A2A: the checkout receipt and the payment receipt are artifacts; a repeat is refused with receipts', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent);
  const c = await client([AP2_A2A_EXTENSION_URI]);
  const a = await closed(agent, m, 30_000);
  // the message has no payment number: the gateway finds it by the nonce of the closed mandate
  const r = await send(c, [data({ [AP2_CHECKOUT_MANDATE_KEY]: a.ck }), data({ [AP2_PAYMENT_MANDATE_KEY]: a.pm })]);
  expect(r.last).toBe(TaskState.TASK_STATE_COMPLETED);
  const pk = await gw.ap2.publicJwk();
  expect((await verifyJws(String(r.out[AP2_CHECKOUT_RECEIPT_KEY]), pk)).payload.status).toBe('Success');
  expect((await verifyJws(String(r.out[AP2_PAYMENT_RECEIPT_KEY]), pk)).payload.status).toBe('Success');
  expect(gw.confirmation(a.c.id)?.status).toBe('confirmed');
  // the mandate is single-use
  const b = await closed(agent, m, 10_000);
  const r2 = await send(c, [data({ [AP2_CHECKOUT_MANDATE_KEY]: b.ck, [AP2_PAYMENT_MANDATE_KEY]: b.pm })]);
  expect(r2.last).toBe(TaskState.TASK_STATE_REJECTED);
  expect((await verifyJws(String(r2.out[AP2_PAYMENT_RECEIPT_KEY]), pk)).payload.status).toBe('Error');
  expect(gw.confirmation(b.c.id)?.status).toBe('pending');
});

test('the accepted extension is in the response header', async () => {
  const rpc = (ext?: string) => h.rpc(new Request(base + '/a2a', { method: 'POST', headers: { 'content-type': 'application/json', 'A2A-Version': '1.0', ...(ext ? { 'A2A-Extensions': ext } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'none' } }) }), 'ai');
  expect((await rpc(AP2_A2A_EXTENSION_URI)).headers.get('A2A-Extensions')).toBe(AP2_A2A_EXTENSION_URI);
  expect((await rpc(AP2_A2A_EXTENSION_URI + '/v2')).headers.get('A2A-Extensions')).toBeNull();   // only the exact URI
  expect((await rpc()).headers.get('A2A-Extensions')).toBeNull();
});

test('without the A2A-Extensions header a payment is not accepted', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent);
  const a = await closed(agent, m, 5_000);
  const r = await send(await client([]), [data({ [AP2_CHECKOUT_MANDATE_KEY]: a.ck, [AP2_PAYMENT_MANDATE_KEY]: a.pm })]);
  expect(r.text).toContain('A2A-Extensions');
  expect(gw.confirmation(a.c.id)?.status).toBe('pending');
});
