import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, HttpChannel, request, createEnvelope, createOffer, acceptOffer, verifyQuote, AccordError,
  MT_QUOTE_REQUEST, MT_QUOTE, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED,
  type Quote, type Acceptance, type Agreement } from 'accord-core';
import { Node, startServer, type DealBehavior } from '../src/index.ts';

const dir = new URL('../.test-data/deals/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const stops: { stop(f?: boolean): void }[] = [];
afterAll(() => { stops.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });

// Выдуманная сфера: аренда лодок. Фреймворк не знает, что это.
const concluded: Agreement[] = [];
const behavior: DealBehavior = {
  async quote(req) {
    const hours = (req.body as { hours?: number }).hours ?? 0;
    if (hours <= 0) throw new AccordError('bad_request', 'hours > 0');
    return { profile: 'boats-demo/v0', terms: { price: hours * 1000 }, ttlMs: 60_000 };
  },
  async accept(offer, ctx) {
    if (!ctx.roles.includes('owner')) throw new AccordError('forbidden', 'мы здесь владелец лодки');
    const q = ctx.myQuotes[0];
    if (!q || (offer.terms as { price: number }).price !== (q.terms as { price: number }).price) throw new AccordError('forbidden', 'цена не та, что в котировке');
  },
  async concluded(a) { concluded.push(a); },
};
const node = await Node.init(dir);
const srv = startServer(node, 0, '127.0.0.1', { behavior }); stops.push(srv);
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);
const me = generateKeyPair();
const quote = async (hours: number) => {
  const r = await request(ch, me, createEnvelope(me, { to: node.did, type: MT_QUOTE_REQUEST, body: { hours } }), MT_QUOTE);
  return (r.body as unknown as { quote: Quote }).quote;
};
const propose = async (offer: ReturnType<typeof createOffer>) =>
  (await request(ch, me, createEnvelope(me, { to: node.did, type: MT_AGREEMENT_PROPOSE, body: { offer } as never }), MT_AGREEMENT_ACCEPT)).body as unknown as { acceptance: Acceptance };

describe('сделки узла', () => {
  test('котировка подписана и выдана запросившему', async () => {
    const q = await quote(3);
    expect(verifyQuote(q, { issuer: node.did, to: me.did }).ok).toBe(true);
    expect(q.terms).toEqual({ price: 3000 });
    await expect(quote(0)).rejects.toThrow(/hours/);
  });

  test('предложение по своей котировке → согласие → заключение', async () => {
    const q = await quote(2);
    const offer = createOffer(me, { profile: 'boats-demo/v0', roles: { renter: me.did, owner: node.did }, terms: { price: 2000 }, quotes: [q], ttlMs: 60_000 });
    const { acceptance } = await propose(offer);
    expect(node.deals(behavior).deal((await import('accord-core')).offerId(offer))?.status).toBe('accepted');
    const done = await request(ch, me, createEnvelope(me, { to: node.did, type: MT_AGREEMENT_COMPLETE, body: { agreement: { offer, acceptances: [acceptance] } } as never }), MT_AGREEMENT_STORED);
    expect(done.type).toBe(MT_AGREEMENT_STORED);
    expect(concluded.length).toBe(1);
  });

  test('отказ: чужая котировка, не та цена, не та роль', async () => {
    const q = await quote(2);
    await expect(propose(createOffer(me, { profile: 'boats-demo/v0', roles: { renter: me.did, owner: node.did }, terms: { price: 1 }, quotes: [q], ttlMs: 60_000 }))).rejects.toThrow(/цена/);
    await expect(propose(createOffer(me, { profile: 'boats-demo/v0', roles: { renter: me.did, guest: node.did }, terms: { price: 2000 }, quotes: [q], ttlMs: 60_000 }))).rejects.toThrow(/владелец/);
    const other = generateKeyPair();
    const fakeQ = { ...q, id: 'AAAAAAAAAAAAAAAAAAAAAA' };
    void other;
    await expect(propose(createOffer(me, { profile: 'boats-demo/v0', roles: { renter: me.did, owner: node.did }, terms: { price: 2000 }, quotes: [fakeQ], ttlMs: 60_000 }))).rejects.toThrow();
  });

  test('о заключении без нашего согласия — отказ', async () => {
    const offer = createOffer(me, { profile: 'boats-demo/v0', roles: { renter: me.did, owner: node.did }, terms: { price: 5 }, ttlMs: 60_000 });
    // согласие «подделать» нельзя: его подписывает узел; без него — неполное соглашение
    await expect(request(ch, me, createEnvelope(me, { to: node.did, type: MT_AGREEMENT_COMPLETE, body: { agreement: { offer, acceptances: [] } } as never }))).rejects.toThrow(/не все стороны/);
    void acceptOffer;
  });
});
