// A claim after a deal is closed (spec 06 §Claim, ADR 0138): the shop does not keep its rules of return. The arbiters are those of the purchase; the shop is
// told by the one the network has drawn. With a deposit it pays what is ruled; without it everybody sees an unpaid ruling.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(110_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEnvelope, generateKeyPair, HttpChannel, request, serveParticipant, verifyReview, writeJson, type Did, type HashId, type Json } from '../../accord-core/src/index.ts';
import { MT_CLAIM, checkClaim, type Party } from '../../accord-chain/src/index.ts';
import { Agent, fileClaim, pursueClaim } from '../../accord-agent/src/index.ts';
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
/** A principal who has given our agent a power of attorney and an allowance. */
const principal = async () => {
  const mum = await Agent.init(join(w.dir, `mum-${crypto.randomUUID().slice(0, 8)}`));
  await mum.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Malee', birth_date: '1950-03-08' });
  const passport = mum.awaitCredential(); await w.approveLast(); await passport;
  await mum.connectChain(w.chain);
  await w.mint(mum.payTo(), 1_000_000); await mum.party!.wallet.waitBalance(CUR, 1_000_000);
  const kit = mum.grantPowerKit(w.agent.did, { profiles: ['commerce'], roles: ['buyer'] }, { ttlMs: 86_400_000 });
  expect(await w.agent.acceptPower(kit)).toBe(true);
  const allowance = await mum.openAllowance(w.agent.allowanceKey('mum') as never, { amount: 900_000, currency: CUR, power: kit.power });
  w.agent.acceptAllowance(allowance, 'mum', mum.did);
  await new Promise<void>(r => { const t = () => w.agent.allowanceLeft(allowance) === 900_000; const off = me().on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
  return { mum, allowance, kit };
};
const purchase = async (onBehalf?: { principal: Did; allowance: string }) => {
  const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, ...(onBehalf ? { onBehalf } : {}) });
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

  test('bought from an allowance: the principal gets the ruled sum, the fee is from the allowance too, the representative gets nothing (ADR 0147)', async () => {
    const { mum, allowance, kit } = await principal(), mine = me().wallet.balance(CUR);
    const { id, price } = await purchase({ principal: mum.did, allowance });
    await receive(id);
    const from = { principal: mum.did, allowance }, claim = { deal: id, role: 'seller', amount: price, statement: 'no return', url: w.shop.url }, own = await purchase();
    await receive(own.id);
    const paid = me().wallet.balance(CUR);
    expect(paid).toBeLessThan(mine);
    await expect(fileClaim(w.agent, { ...claim, deal: own.id, from })).rejects.toThrow('the same principal');
    const news = told(), before = w.agent.allowanceLeft(allowance), c = await fileClaim(w.agent, { ...claim, from }), got = await news;
    expect(before - w.agent.allowanceLeft(allowance)).toBe(got.fee);
    await w.shop.node.claims.answer(c.id, { text: 'the can was opened', deposit: true });
    const had = mum.party!.wallet.balance(CUR);
    await w.arbiters[0]!.a.rule(c.id, { amounts: { claimant: price - 100 }, reason: 'the rules of the shop do not speak of opened cans' });
    await Promise.all([closed(me(), c.id), closed(shop(), c.id)]);
    await mum.party!.wallet.waitUntil(() => mum.party!.wallet.balance(CUR) === had + price - 100);
    expect(me().wallet.balance(CUR)).toBe(paid);

    // nobody could tell her: she has no address yet, but she sees where her money went (ADR 0148)
    expect(mum.onBehalf.unexplained().map(x => x.agreement)).toEqual([id, c.id]);
    const news2 = (n: number) => new Promise<void>(r => { const t = () => mum.onBehalf.list().length === n, off = mum.onBehalf.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
    const srv = serveParticipant({ keys: mum.keys, handlers: mum.onBehalf.handlers(), log: mum.log, port: 0, hostname: '127.0.0.1' }), heard = news2(2);
    try {
      expect(await w.agent.acceptPower({ ...kit, url: `http://127.0.0.1:${srv.port}` })).toBe(true);
      await heard;
      expect(mum.onBehalf.get(c.id)?.claim).toBe(true);
      expect(mum.onBehalf.unexplained()).toEqual([]);
      // she complains herself, the representative does nothing; the money cannot be sent elsewhere
      const next = await purchase({ principal: mum.did, allowance });
      await receive(next.id); await news2(3); await closed(mum.party!, next.id);
      const url = mum.onBehalf.get(next.id)!.urls[w.shop.node.did]!, mine2 = { deal: next.id, role: 'seller', amount: price, statement: 'no return', url }, to = mum.backTo(next.id);
      const back = w.agent.backTo; w.agent.backTo = () => w.agent.payTo();
      await expect(fileClaim(w.agent, mine2)).rejects.toThrow('address in the first deal');
      w.agent.backTo = back;
      expect(mum.paysUs(to.owner)).toBe(true);
      const told2 = told(), c2 = await fileClaim(mum, mine2);
      expect(await told2).toMatchObject({ id: c2.id, from: mum.did });
      await w.shop.node.claims.answer(c2.id, { text: 'opened', deposit: true });
      await mum.party!.wallet.flush();
      const had2 = mum.party!.wallet.balance(CUR);
      await w.arbiters[0]!.a.rule(c2.id, { amounts: { claimant: price }, reason: 'the shop has not kept its rules' });
      await mum.party!.wallet.waitUntil(() => mum.party!.wallet.balance(CUR) === had2 + price);
    } finally { srv.stop(true); mum.close(); }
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
