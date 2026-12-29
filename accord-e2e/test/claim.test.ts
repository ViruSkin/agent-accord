// A claim after a deal is closed (spec 06 §Claim, ADR 0138): the shop does not keep its rules of return. The arbiters are those of the purchase; the shop is
// told by the one the network has drawn. With a deposit it pays what is ruled; without it everybody sees an unpaid ruling.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(110_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEnvelope, generateKeyPair, HttpChannel, request, verifyReview, writeJson, type HashId, type Json } from '../../accord-core/src/index.ts';
import { MT_CLAIM, checkClaim, type Party } from '../../accord-chain/src/index.ts';
import { fileClaim, pursueClaim } from '../../accord-agent/src/index.ts';
import { answerThrough } from '../../accord-node/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8')), order = json('examples/commerce/order.json');
const policy = { confirm_ms: 2000, handover_ms: 60_000 };
let w: World;
beforeAll(async () => { w = await startWorld({ dir: new URL('../.test-data/claim/', import.meta.url).pathname, policy }); }, 110_000);
afterAll(() => w?.stop());
const closed = (p: Party, id: string) => new Promise<void>(r => { const t = () => !!p.deal(id)?.closed; const off = p.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
const me = () => w.agent.party!, shop = () => w.shop.node.party!;
const purchase = async () => {
  const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy });
  if (!r.ok) throw new Error(JSON.stringify(r.refusals));
  return { id: r.agreementId as HashId, price: (r.summary.goods_max_total as { amount: number }).amount };
};
const receive = async (id: HashId) => { await w.shop.node.fact(id, 'handed_over'); await w.agent.deals.fact(id, 'received'); await Promise.all([closed(me(), id), closed(shop(), id)]); };
const until = (ok: () => boolean) => new Promise<void>(r => { const off = shop().on(() => queueMicrotask(() => { if (ok()) { off(); r(); } })); if (ok()) { off(); r(); } });
const told = () => new Promise<ReturnType<typeof w.shop.node.claims.list>[number]>(r => { const off = w.shop.node.claims.on(c => { queueMicrotask(() => off()); r(c); }); });

describe('a claim after a closed deal', () => {
  test('the shop answers with a deposit: the buyer gets what is ruled at once, the rest goes back to the shop', async () => {
    const { id, price } = await purchase();
    const early = await fileClaim(w.agent, { deal: id, role: 'seller', amount: price, statement: 'too early', url: w.shop.url }).catch(e => (e as Error).message);
    expect(early).toContain('not closed');
    await receive(id);
    const news = told(), arb = w.arbiters[0]!.a;
    const c = await fileClaim(w.agent, { deal: id, role: 'seller', amount: price, statement: 'the shop promised 14 days for a return and does not answer', url: w.shop.url });
    const got = await news;
    expect(got).toMatchObject({ id: c.id, about: id, from: w.agent.did, ask: { amount: price, currency: CUR } });
    await expect(arb.rule(c.id, { amounts: { claimant: price }, reason: 'hasty' })).rejects.toThrow('may answer until');
    // nobody else can bring a claim to the shop, and the arbiters cannot be others
    const liar = generateKeyPair(), deal = w.agent.deals.agreement(c.id)!;
    await expect(request(new HttpChannel(w.shop.url), liar, createEnvelope(liar, { to: w.shop.node.did, type: MT_CLAIM, body: { deal, answer_until: got.answer_until } as unknown as Json }), MT_CLAIM)).resolves.toBeDefined();   // known already: nothing changes
    expect(w.shop.node.claims.list()).toHaveLength(1);
    expect(() => checkClaim({ ...deal, offer: { ...deal.offer, terms: { ...deal.offer.terms as object, arbiter_quotes: [] } } })).toThrow();

    // the shop's operator works from the command line; the running service makes the deposit
    const cli = async (...a: string[]) => { const p = Bun.spawn([process.execPath, join(REPO('accord-node'), 'src/cli.ts'), ...a, '--data', w.shop.node.dir], { stdout: 'pipe', stderr: 'pipe' }); const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); return { ok: await p.exited === 0, out, err }; };
    const list = await cli('claims');
    expect(list.out).toContain(`${c.id}  to_answer before ${got.answer_until}  ${price} ${CUR}`);
    expect(list.out).toContain('14 days');
    await expect(answerThrough({ keys: liar, did: w.shop.node.did } as never, w.shop.url, { claim: c.id, text: 'we give up' })).rejects.toThrow('only the node itself');
    const answered = await cli('claim-answer', c.id, '--text', 'the can was opened', '--deposit', '--node', w.shop.url);
    expect(answered).toMatchObject({ ok: true, out: expect.stringContaining(`deposit ${price + got.fee}`) });
    expect(w.shop.node.claims.state(w.shop.node.claims.get(c.id)!)).toBe('answered');
    const before = me().wallet.balance(CUR), had = shop().wallet.balance(CUR);
    await arb.rule(c.id, { amounts: { claimant: price - 100 }, reason: 'the rules of the shop do not speak of opened cans' });
    await Promise.all([closed(me(), c.id), closed(shop(), c.id)]);
    await me().wallet.waitUntil(() => me().wallet.balance(CUR) === before + price - 100);
    await shop().wallet.waitUntil(() => shop().wallet.balance(CUR) === had + got.fee + 100);
    const cert = (await me().closureCert(c.id)).closure;
    expect(cert.forfeit).toEqual(['respondent']);
    expect(cert.unpaid).toBeUndefined();
    await until(() => w.shop.node.claims.state(w.shop.node.claims.get(c.id)!) === 'lost');
    expect((await cli('claim-answer', c.id, '--text', 'one more thing', '--node', w.shop.url)).err).toContain('the claim is over');
  });

  test('the arbiter has moved: both sides find it by the journal of the accreditor', async () => {
    const { id, price } = await purchase(), arb = w.arbiters[0]!, old = arb.url;
    await receive(id);
    w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
    expect(await w.agent.arbiterUrl(arb.a.did)).toBe(old);
    const learnt = Promise.all([(async () => { const f = await w.agent.trust(); await new Promise<void>(r => { const off = f.onChange(() => { off(); r(); }); }); })(), new Promise<void>(r => { const off = w.onTrustChange(() => { if (w.trustView().arbiterUrl(arb.a.did) !== old) { off(); r(); } }); })]);
    await arb.move();
    expect(arb.url).not.toBe(old);
    await learnt;
    expect(await w.agent.arbiterUrl(arb.a.did)).toBe(arb.url);
    expect(w.trustView().accreditedArbiters().find(x => x.did === arb.a.did)!.url).toBe(arb.url);    // new deals go there too

    const news = told(), c = await fileClaim(w.agent, { deal: id, role: 'seller', amount: price, statement: 'no return', url: w.shop.url });
    await news;
    await w.shop.node.claims.answer(c.id, { text: 'the can was opened' });
    expect(arb.a.case(c.id)!.evidence.map(e => e.from)).toEqual([w.shop.node.did]);
  });

  test('the shop keeps silent: the ruling comes without it, the unpaid claim is in its reputation', async () => {
    const { id, price } = await purchase();
    await receive(id);
    const arb = w.arbiters[0]!.a;
    writeJson(join(arb.node.dir, 'arbiter.json'), { ...arb.config(), answer_ms: 1, reach_ms: 0 });
    const c = await fileClaim(w.agent, { deal: id, role: 'seller', amount: price, statement: 'no answer to a return', url: 'http://127.0.0.1:9' });   // the shop cannot be reached
    expect((await pursueClaim(w.agent, c.id)).agreement).toBe(c.id);          // asked again — the same case
    await arb.rule(c.id, { amounts: { claimant: price }, reason: 'the shop has not kept its rules' });
    await closed(me(), c.id);
    const cert = (await me().closureCert(c.id)).closure;
    expect(cert).toMatchObject({ ruled: true, forfeit: ['respondent'], unpaid: ['respondent'] });
    const r = await w.agent.review({ agreement: c.id, role: 'respondent', rating: 1, text: 'does not take returns' });
    expect(r.sent.length).toBeGreaterThan(0);
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.claims).toEqual({ ruled: 1, lost: 1, unpaid: 1 });
    expect(rep.reviewed_deals).toBe(0);                                          // a claim is not one more deal with a rating
    const body = r.record.body as unknown as Record<string, Json>;
    expect(verifyReview(r.record, w.trustedChains).ok).toBe(true);
    // without the arbiter the shop had agreed to, a ruling proves nothing
    const { arbiter: _, ...bare } = body, forged = await w.agent.log.append({ type: 'accord.review', body: bare as Json });
    expect(verifyReview(forged, w.trustedChains)).toMatchObject({ ok: false, errors: [expect.stringContaining('arbiter')] });
  });
});
