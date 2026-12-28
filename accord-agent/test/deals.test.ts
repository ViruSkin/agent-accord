import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createMessageServer, replyTo, signQuote, acceptOffer, verifyOffer, verifyAgreement, AccordError,
  MT_QUOTE_REQUEST, MT_QUOTE, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED,
  type KeyPair, type Offer, type Json } from 'accord-core';
import { Agent } from '../src/index.ts';

const dir = new URL('../.test-data/agent-deals/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const stops: { stop(f?: boolean): void }[] = [];
afterAll(() => { stops.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });

/** A party on accord-core: issues a quote, accepts or refuses. */
function party(refuse = false) {
  const k: KeyPair = generateKeyPair();
  const done: string[] = [];
  const srv = Bun.serve({ port: 0, fetch: createMessageServer(k, {
    [MT_QUOTE_REQUEST]: async e => replyTo(k, e, { type: MT_QUOTE, body: { quote: signQuote(k, { to: e.from, profile: 'demo/v0', request: e.body, terms: { price: 10 }, ttlMs: 60_000 }) } as unknown as Json }),
    [MT_AGREEMENT_PROPOSE]: async e => {
      if (refuse) throw new AccordError('forbidden', 'we do not agree');
      const o = (e.body as unknown as { offer: Offer }).offer;
      if (!verifyOffer(o).ok) throw new AccordError('bad_request', 'bad offer');
      return replyTo(k, e, { type: MT_AGREEMENT_ACCEPT, body: { acceptance: acceptOffer(k, o) } as unknown as Json });
    },
    [MT_AGREEMENT_COMPLETE]: async e => { done.push('ok'); return replyTo(k, e, { type: MT_AGREEMENT_STORED, body: null }); },
  }) });
  stops.push(srv);
  return { k, url: `http://127.0.0.1:${srv.port}`, done };
}

const agent = await Agent.init(dir);

describe('agent deals', () => {
  test('quotes and an agreement for three parties', async () => {
    const a = party(), b = party();
    const qa = await agent.deals.requestQuote(a.k.did, a.url, { what: 'x' });
    const qb = await agent.deals.requestQuote(b.k.did, b.url, { what: 'y' });
    const r = await agent.deals.propose({ profile: 'demo/v0', roles: { client: agent.did, first: a.k.did, second: b.k.did }, terms: { total: 20 }, quotes: [qa, qb], urls: { [a.k.did]: a.url, [b.k.did]: b.url } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = verifyAgreement(r.agreement);
    expect(v.ok && v.complete).toBe(true);
    expect(a.done.length + b.done.length).toBe(2);
    expect(agent.deals.agreement(r.id)).not.toBeNull();
  });

  test('one party refused — there is no agreement, and nobody is told it was concluded', async () => {
    const a = party(), b = party(true);
    const r = await agent.deals.propose({ profile: 'demo/v0', roles: { client: agent.did, first: a.k.did, second: b.k.did }, terms: {}, quotes: [], urls: { [a.k.did]: a.url, [b.k.did]: b.url } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusals.map(x => x.party)).toEqual([b.k.did]);
    expect(a.done.length).toBe(0);
  });

  test('a quote from another node is not accepted', async () => {
    const a = party();
    await expect(agent.deals.requestQuote(generateKeyPair().did, a.url, {})).rejects.toThrow();
  });
});
