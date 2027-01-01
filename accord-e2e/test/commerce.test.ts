// End-to-end commerce scenarios: the real code of all repositories, communication over HTTP, payment by shielded escrow of the Accord network.
// Each side sees only its own part of the agreement; the sides claim their payouts themselves.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// zero-knowledge proofs take seconds to build: every scenario gets time to spare
setDefaultTimeout(120_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RT, proximityPair, meetingFromQr, unseal, verifyAgreement, generateKeyPair, tariffFee, openDispute, sendEvidence, HttpChannel, createOffer, type HashId, type Did, type Json, type Envelope } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import { ChainClient, sendFact } from '../../accord-chain/src/index.ts';
import { watchStaffTasks, requestMeeting, type StaffTask } from '../../accord-core/src/index.ts';
import { Agent, type QueryTemplate } from '../../accord-agent/src/index.ts';
import { buy, fundPurchase, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import { openPart } from '../../accord-node/examples/commerce.ts';
import { handOut, acceptReturnAtCounter } from '../../accord-node/examples/shop/shop-service.ts';
import { cancelOrder, askReturn, startReturn, handBack } from '../../accord-agent/examples/commerce/returns.ts';
import { issueInvoice, shipAbroad } from '../../accord-node/examples/shop/export.ts';
import { Customs } from '../../accord-node/examples/customs/customs-service.ts';
import { fetchInvoice, clearCustoms, showRelease } from '../../accord-agent/examples/commerce/customs.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const q = (name: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), `examples/queries/${name}.json`), 'utf8')) as QueryTemplate;
const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const screws: QueryTemplate = { schema: 'goods', type: 'commerce.listing', filters: [{ path: 'sale_unit', op: 'eq', value: 'weight' }] };
// deadlines with time to spare: in one process all sides build proofs one after another
const policy = { confirm_ms: 2000, handover_ms: 8000, pickup_ms: 10_000 };
type Money = { amount: number; currency: string };

let w: World;
const logs: string[] = [];
const doBuy = (query: QueryTemplate, quantity: number, extra: Partial<Parameters<typeof buy>[1]> = {}) =>
  buy(w.agent, { query, quantity, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, log: s => logs.push(s), ...extra });
const me = () => w.agent.party!, shop = () => w.shop.node.party!, carrier = () => w.carrier.node.party!;

/** Wait for an event instead of polling. */
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const isFact = (id: string, event: string) => (e: DealEvent) => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === event;
const closedEv = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
/** The side's balance has reached the value (sides claim their lines themselves — wait for their records). */
async function balanceIs(p: Party, value: number, ms = 120_000) {
  await Promise.race([p.wallet.waitUntil(() => p.wallet.balance(CUR) === value), sleep(ms)]);
  expect(p.wallet.balance(CUR)).toBe(value);
}
/** All sides have claimed everything due to them from past deals: balances can be measured. */
const quiet = () => Promise.all([me(), shop(), carrier(), w.insurer.i.node.party!, ...w.arbiters.map(x => x.a.node.party!)].map(p => p.idle()));

/** Wait for the deposit lines of a payout (the sides put them up themselves, on events). */
const linesOf = (id: string, payout: number, n: number) => new Promise<void>(res => {
  const ok = () => (me().deal(id)?.lines.filter(l => l?.payout === payout).length ?? 0) >= n;
  if (ok()) return res();
  const off = me().on(e => { if (e.escrow === id && ok()) { off(); res(); } });
});

/** One more buyer: a person passport from the world's verifier, the network, money in a shielded wallet. No indexers. */
async function newBuyer(name: string, funds: number): Promise<Agent> {
  const a = await Agent.init(new URL(`../.test-data/commerce/${name}/`, import.meta.url).pathname);
  await a.applyCredential(w.verifier.did, w.verifierUrl, { name, birth_date: '1991-02-03' });
  const decided = a.awaitCredential();
  await w.approveLast();
  await decided;
  await a.connectChain(w.chain);
  await w.mint(a.payTo(), funds);
  await a.party!.wallet.waitBalance(CUR, funds);
  extra.push(a);
  return a;
}
const extra: Agent[] = [];
/** Handing out at the counter: the shop terminal calls a meeting over the near channel, the buyer's phone answers. */
async function handOutNear(id: HashId) {
  const [counter, phone] = proximityPair();
  const [r] = await Promise.all([handOut(w.shop.node, id, counter), w.agent.answerMeeting(phone, q => q.escrow === id && q.peerRole === 'seller')]);
  return r;
}

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/commerce/', import.meta.url).pathname, policy, second: true, buyerFunds: 5_000_000 });
}, 120_000);
afterAll(() => { for (const a of extra) a.close(); w?.stop(); });

describe('1. passports and registration', () => {
  test('the indexers accepted participants with organization passports', () => {
    const names = (i: number) => w.indexers[i]!.ix.participants().map(p => p.claims.legal_name).sort();
    expect(names(0)).toEqual(['Example Delivery LLC', 'Example Hardware LLC', 'Second Example LLC']);
    expect(names(1)).toEqual(['Example Delivery LLC', 'Example Hardware LLC']);
  });
  test('the buyer has a person passport', () => {
    expect(w.agent.credentialState()?.status).toBe('approved');
  });
});

describe('2. search', () => {
  test('everywhere, with the answers verified; the second indexer does not know the second shop', async () => {
    const { outcomes, hits } = await w.agent.searchEverywhere(q('paint-large'));
    expect(outcomes.every(o => o.errors.length === 0)).toBe(true);
    expect(new Set(hits.map(h => h.author)).size).toBe(2);
    expect(Agent.compare(outcomes).length).toBe(1);
  });
});

describe('3. purchase', () => {
  test('the sides learn about the lock and each other\'s facts at once — by subscription to the network', async () => {
    const r = await doBuy(q('paint-large'), 1, { fund: false });
    const id = r.agreementId as HashId;
    const shopLine = when(shop(), e => e.escrow === id && e.kind === 'line');
    expect((await fundPurchase(w.agent, id)).ok).toBe(true);
    // the shop received the opening of its line: the amount locked for it is exactly the one in its quote
    expect((await shopLine).line!.opening!.cap).toBe((r.summary.goods_max_total as Money).amount);
    const carrierSees = when(carrier(), isFact(id, 'handed_over'));
    await w.shop.node.fact(id, 'handed_over');
    await carrierSees;
    const buyerSees = when(me(), isFact(id, 'delivered'));
    await w.carrier.node.fact(id, 'delivered');
    await buyerSees;
    const closed = closedEv(shop(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
  }, 60_000);

  test('each side sees only its own part; goods sold by weight — the picked amount is hidden, the sides claim their payouts themselves', async () => {
    await quiet();
    const before = { me: w.bal(me()), shop: w.bal(shop()), carrier: w.bal(carrier()) };
    const r = await doBuy(screws, 500);
    expect(r.ok).toBe(true);
    expect(logs.some(l => l.includes('no delivery'))).toBe(true);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(a.offer.roles.seller).toBe(w.shop.node.did);
    expect(verifyAgreement(a).ok).toBe(true);
    const t = a.offer.terms as Record<string, Json>;
    // the contents and prices are seen by the buyer and the shop, not by the courier (neither in the agreement nor in the shop's quote)
    expect(await openPart(t.goods, w.carrier.node.keys)).toBeNull();
    expect(await openPart(t.goods, w.shop.node.keys)).not.toBeNull();
    expect(await openPart((a.offer.quotes[0]!.terms as Record<string, Json>).goods, w.carrier.node.keys)).toBeNull();
    // the delivery price is seen by the courier, not by the shop; the address — only by the courier
    const delivery = t.delivery as Record<string, Json>;
    expect(await openPart(delivery.price, w.shop.node.keys)).toBeNull();
    expect(await openPart(delivery.price, w.carrier.node.keys)).not.toBeNull();
    await expect(unseal(t.address as never, w.shop.node.keys)).rejects.toThrow();
    expect(await unseal(t.address as never, w.carrier.node.keys)).toEqual(order.address);
    // there are no amounts in the payment plan at all
    const goodsMax = (r.summary.goods_max_total as Money).amount, price = (r.summary.delivery as Money).amount;
    expect(JSON.stringify(t.payment).includes(String(goodsMax))).toBe(false);

    const goods = Math.ceil(42000 * 512 / 1000);   // 512 g at 420 ₽/kg
    await w.shop.node.fact(id, 'picked', { weight_g: 512 }, undefined, { amount: { value: goods, to: [w.shop.node.did, w.agent.did] } });
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'picked_up');
    await w.carrier.node.fact(id, 'delivered');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await balanceIs(shop(), before.shop + goods);
    await balanceIs(carrier(), before.carrier + price);
    await balanceIs(me(), before.me - goods - price);         // the difference of the tolerance came back to the buyer by itself
  }, 90_000);

  test('the buyer stays silent after "delivered" hand to hand — the payout comes exactly at the deadline', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(shop(), id);
    // the courier got the meeting code from the buyer when handing over the order (the person showed it from their page)
    // the courier at the door calls the buyer's phone over the near channel, the buyer confirms (ADR 0026)
    const [door, phone] = proximityPair();
    const [cosign] = await Promise.all([w.carrier.node.meet(id, door, { with: 'buyer' }), w.agent.answerMeeting(phone, r => r.escrow === id)]);
    await w.carrier.node.fact(id, 'delivered', { cosign: cosign as unknown as Json });
    const deliveredAt = Date.now();
    await closed;                                               // nobody did anything: the deadline, the payouts, the closing
    expect(Date.now() - deliveredAt).toBeGreaterThanOrEqual(policy.confirm_ms - 50);
  }, 60_000);

  test('"delivered" without the buyer\'s signature — nothing is paid out at the deadline; the payout comes when the buyer confirms themselves', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');                // the courier says "delivered", but there was no meeting
    const seen: string[] = [];
    const off = me().on(e => { if (e.escrow === id) seen.push(e.kind); });
    // we check that there is NO payout: the test has to wait out the deadline
    await sleep(policy.confirm_ms + 500);
    off();
    expect(seen).not.toContain('released');
    expect(me().deal(id)!.closed).toBe(false);
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
  }, 60_000);

  test('a dispute — no automatic payout, the money waits', async () => {
    const r = await doBuy(q('warm-bulbs-near'), 2);
    const id = r.agreementId as HashId;
    const seen: string[] = [];
    const off = me().on(e => { if (e.escrow === id) seen.push(e.kind); });
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'wrong goods' });
    // we check that there is NO event: the test has to wait out the deadline (the program itself does not wait)
    await sleep(policy.confirm_ms + 500);
    off();
    expect(seen).not.toContain('released');
    expect(seen).not.toContain('closed');
    expect(me().deal(id)!.closed).toBe(false);
  }, 60_000);

  test('the shop did not hand over the order in time — full refund', async () => {
    await quiet();
    const before = w.bal(me());
    const r = await doBuy(q('text-hose'), 1);
    const id = r.agreementId as HashId;
    expect(w.bal(me())).toBeLessThan(before);
    await closedEv(me(), id);                                   // by the deadline the lines became "to be refunded", the buyer claimed them themselves
    await balanceIs(me(), before);
  }, 60_000);
});

describe('3b. arbiter', () => {
  const feeOf = (id: HashId) => w.agent.arbiterSeat(id)!.fee.amount;
  const arbiterOf = (id: HashId) => w.arbiters.find(x => x.a.did === w.agent.arbiterSeat(id)?.candidates[0]!.did) ?? null;   // one suitable arbiter in this world

  test('the expensive arbiter is ruled out by the sides\' caps before the lot is drawn; without a dispute the guarantee deposits come back', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(((a.offer.terms as Record<string, Json>).arbiter_quotes as unknown[]).length).toBe(2);
    expect(a.offer.roles.arbiter).toBeUndefined();              // nobody holds the role before a dispute
    expect(w.agent.arbiterSeat(id)!.candidates.map(c => c.did)).toEqual([w.arbiters[0]!.a.did]);   // the second one's fee is above the absolute cap
    const total = (r.summary.total_max as Money).amount;
    expect(feeOf(id)).toBe(tariffFee(w.arbiterTariffs[0]!, total)!);   // the fee of the bracket the amount falls into
    await linesOf(id, 2, 2);                                     // the shop and the delivery put up the guarantees themselves
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), c0 = w.bal(carrier());
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await balanceIs(shop(), s0 + (r.summary.goods_max_total as Money).amount + feeOf(id));
    await balanceIs(carrier(), c0 + (r.summary.delivery as Money).amount + feeOf(id));
    expect(w.bal(me())).toBe(b0);                                // the buyer paid at the lock — and only for the goods and the delivery
  }, 90_000);

  test('dispute: the sides\' deposits → evidence → a ruling with hidden amounts; the loser pays the arbiter', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arb = arbiterOf(id)!;
    await linesOf(id, 2, 2);
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const ap = arb.a.node.party!;
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), c0 = w.bal(carrier()), a0 = w.bal(ap);
    await w.agent.deals.fact(id, 'disputed', { reason: 'one can is dented' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    expect(arb.a.node.deals().deal(id)).toBeNull();              // the arbiter has not heard of the deal until now
    expect((await w.agent.openDispute(id, 'one can is dented, the paint has leaked out')).status).toBe('open');
    expect((await w.agent.drawnArbiter(id)).did).toBe(arb.a.did);
    expect((await sendEvidence(new HttpChannel(arb.url), w.shop.node.keys, arb.a.did, id, 'packed according to the rules')).evidence.length).toBe(1);
    await expect(sendEvidence(new HttpChannel(arb.url), generateKeyPair(), arb.a.did, id, 'x')).rejects.toThrow(/not a party/);
    const delivery = (r.summary.delivery as Money).amount, goodsMax = (r.summary.goods_max_total as Money).amount;
    const closed = closedEv(me(), id);
    expect((await arb.a.rule(id, { amounts: { carrier: delivery }, forfeit: ['seller'], reason: 'faulty packaging by the shop' })).ok).toBe(true);
    await closed;
    await balanceIs(ap, a0 + feeOf(id));                         // the arbiter got the fee — from the shop's guarantee
    await balanceIs(shop(), s0);                                 // the shop: 0 for the goods, the guarantee went to the arbiter
    await balanceIs(carrier(), c0 + delivery + feeOf(id));       // the delivery is paid by the ruling, the guarantee came back
    await balanceIs(me(), b0 + goodsMax);                        // the buyer gets the price of the goods; their deposit came back
    // the network holds hashes of the rulings: the amount "to the delivery" is not there in the open
    const ruling = me().deal(id)!.facts.find(f => f.event === 'ruling')!;
    expect(JSON.stringify(ruling.data).includes(String(delivery))).toBe(false);
    await expect(arb.a.rule(id, { amounts: {}, reason: 'again' })).rejects.toThrow(/ruling is final/);
  }, 120_000);

  test('no common arbiter: a deal without an arbiter; the dispute ends in a settlement (all three signed the same thing)', async () => {
    const stranger = generateKeyPair();
    const r = await doBuy(q('paint-large'), 1, { arbiters: { trusted: [{ did: stranger.did, url: w.arbiters[0]!.url }] } });
    const id = r.agreementId as HashId;
    expect(w.agent.arbiterSeat(id)).toBeNull();
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'wrong shade' });
    await quiet();
    const s0 = w.bal(shop());
    const all = [w.agent.did, w.shop.node.did, w.carrier.node.did] as Did[];
    const proposed = when(shop(), isFact(id, 'settlement'));
    await w.agent.deals.fact(id, 'settlement', {}, undefined, { seller: { value: 100000, to: all }, carrier: { value: 24000, to: all } });
    const data = (await proposed).change.fact as { data: Record<string, Json> };
    await w.shop.node.fact(id, 'settlement', data.data);
    const closed = closedEv(me(), id);
    await w.carrier.node.fact(id, 'settlement', data.data);
    await closed;
    await balanceIs(shop(), s0 + 100000);
  }, 90_000);

  test('the buyer\'s cap is below the fee of every common arbiter — a deal without an arbiter', async () => {
    const r = await doBuy(q('paint-large'), 1, { arbiters: { trusted: w.buyerArbiters.trusted, fee_cap: { bp: 1, max: 100 } } });
    expect(r.ok).toBe(true);
    expect(w.agent.arbiterSeat(r.agreementId!)).toBeNull();
    // the deal is not fulfilled: wait for the refund at the deadline, so that it does not arrive in the middle of balance measurements in the next scenarios
    await closedEv(me(), r.agreementId as HashId);
  }, 60_000);

  test('the shop requires an arbiter and there is no common one — the purchase does not happen', async () => {
    w.shopArbiterPolicy.require_arbiter = true;
    try {
      await expect(doBuy(q('paint-large'), 1, { arbiters: { trusted: [{ did: generateKeyPair().did, url: w.arbiters[0]!.url }] } })).rejects.toThrow(/no variant/);
      expect(logs.some(l => l.includes('common arbiter'))).toBe(true);
    } finally { w.shopArbiterPolicy.require_arbiter = false; }
  }, 60_000);
});

describe('3c. cargo insurance', () => {
  afterAll(() => w.setShopInsurance(false));
  const insurerP = () => w.insurer.i.node.party!;
  const termsOf = async (id: HashId) => {
    const a = w.agent.deals.agreement(id)!;
    const iq = a.offer.quotes.find(x => x.issuer === a.offer.roles.insurer)!;
    const part = (await openPart<{ coverage: Money; premium: Money }>((iq.terms as Record<string, Json>).sealed, w.agent.keys))!;
    return { ...part, fee: w.agent.arbiterSeat(id)!.fee.amount, a };
  };
  const allDeposits = (id: HashId) => Promise.all([linesOf(id, 2, 2), linesOf(id, 3, 1), linesOf(id, 4, 1)]);

  test('the shop insures the cargo: the premium comes from its deposit, the buyer pays the same, the insurer\'s cover came back', async () => {
    w.setShopInsurance(true);
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), i0 = w.bal(insurerP());
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const { coverage, premium, a } = await termsOf(id);
    expect(a.offer.roles.insurer).toBe(w.insurer.i.did);
    const goods = (r.summary.goods_max_total as Money).amount;
    expect(coverage.amount).toBe(goods);
    expect(premium.amount).toBe(Math.max(1000, Math.round(goods / 100)));
    // the courier does not see the insurance terms
    const iq = a.offer.quotes.find(x => x.issuer === a.offer.roles.insurer)!;
    expect(await openPart((iq.terms as Record<string, Json>).sealed, w.carrier.node.keys)).toBeNull();
    await allDeposits(id);
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await balanceIs(insurerP(), i0 + premium.amount);
    await balanceIs(shop(), s0 + goods - premium.amount);
    await balanceIs(me(), b0 - (r.summary.total_max as Money).amount);
  }, 120_000);

  test('the cargo is lost: the buyer gets everything back, the shop is indemnified from the insurer\'s deposit, the one at fault pays the arbiter', async () => {
    w.setShopInsurance(true);
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), i0 = w.bal(insurerP()), c0 = w.bal(carrier());
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const { premium, fee } = await termsOf(id);
    const arb = w.arbiters[0]!;
    const goods = (r.summary.goods_max_total as Money).amount;
    await allDeposits(id);
    await w.shop.node.fact(id, 'handed_over');
    await w.agent.deals.fact(id, 'disputed', { reason: 'the parcel did not arrive' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    await w.agent.openDispute(id, 'the parcel did not arrive');
    const closed = closedEv(me(), id);
    expect((await arb.a.rule(id, { amounts: { seller: 0, carrier: 0, indemnity: goods }, forfeit: ['carrier'], reason: 'the cargo was lost in delivery' })).ok).toBe(true);
    await closed;
    await balanceIs(me(), b0);                                   // the buyer lost nothing
    await balanceIs(shop(), s0 + goods - premium.amount);        // the indemnity minus the premium
    await balanceIs(insurerP(), i0 + premium.amount - goods);    // the insurer paid
    await balanceIs(carrier(), c0 - fee);                        // the one at fault paid the arbiter
  }, 150_000);

  test('the insurer checks the terms: an indemnity without a ruling of an independent party is refused', async () => {
    const b = w.insurer.i.behavior();
    const insured = generateKeyPair(), buyer = generateKeyPair();
    const qr = await b.quote!({ id: 'q'.repeat(22), from: buyer.did, body: { coverage: { amount: 10000, currency: CUR }, insured: insured.did } } as unknown as Envelope);
    const roles = { buyer: buyer.did, seller: insured.did, insurer: w.insurer.i.did };
    const bad = createOffer(buyer, { profile: 'x', roles, ttlMs: 60_000, terms: { payment: { mode: 'chain-escrow', chain: w.chain.did, currency: CUR, keys: {}, pay_to: {},
      plan: { payer: 'buyer', refund_all: { not: { fact: 'x', by: 'buyer' } },
        payouts: [{ to: 'insurer', release: { fact: 'ok', by: 'buyer' }, from_deposit: 'seller' },
          // an indemnity on the word of the insured alone — the insurer will not agree
          { to: 'seller', release: { fact: 'lost', by: 'seller' }, from_deposit: 'insurer' }] } } as never } });
    await expect(b.accept!(bad, { roles: ['insurer'], myQuotes: [{ terms: qr.terms } as never] })).rejects.toThrow(/independent party/);
  }, 30_000);
});

describe('3d. reviews and reputation', () => {
  test('after the closing — reviews of the shop and the delivery; the agent computes the reputation; a forgery is not accepted', async () => {
    const { signRecord, sendReview, RT_REVIEW } = await import('../../accord-core/src/index.ts');
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    // the closure certificate is the closing signed by a network validator: the roles are one-time keys, there are no amounts
    const cert = await me().closureCert(id);
    expect(cert.sigs.length).toBe(1);
    expect(JSON.stringify(cert).includes(w.shop.node.did)).toBe(false);
    expect(JSON.stringify(cert).includes(String((r.summary.goods_max_total as Money).amount))).toBe(false);
    const rs = await w.agent.review({ agreement: id, role: 'seller', rating: 5, text: 'everything is great' });
    await w.agent.review({ agreement: id, role: 'carrier', rating: 4, text: 'slightly late' });
    expect(rs.sent.length).toBe(2);                                     // copies — to both indexers
    expect((await w.agent.log.list()).some(x => x.type === RT_REVIEW && (x.body as { role: string }).role === 'seller')).toBe(true);
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.reviewed_deals).toBeGreaterThanOrEqual(1);
    expect(rep.by_role.seller!.rating).toBeGreaterThan(0);
    // an outsider took a real certificate and the shop's quote, but has no role key in the deal
    const liar = generateKeyPair();
    const body = { ...(rs.record.body as Record<string, unknown>), author_proof: { role: 'buyer', sig: (rs.record.body as { author_proof: { sig: string } }).author_proof.sig } };
    const fake = signRecord(liar, { seq: 0, prev: null, type: RT_REVIEW, body: body as never });
    await expect(sendReview(new HttpChannel(w.indexers[0]!.url), liar, w.indexers[0]!.ix.did, fake)).rejects.toThrow(/not a party/);
  });

  test('arbiter: the reviews show in whose favor they rule', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arb = w.arbiters[0]!;
    await linesOf(id, 2, 2);
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'not the right thing' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    await w.agent.openDispute(id, 'not the right thing');
    const closed = closedEv(me(), id);
    // the arbiter has missed the events about its fee: it finds the deposits in the network itself
    const seen = arb.a.node.party!.deal(id)!, fees = seen.lines.filter(l => seen.plan.payouts[l.payout]!.to === 'arbiter');
    expect(fees.length).toBeGreaterThan(0);
    for (const l of fees) delete seen.lines[l.index];
    await arb.a.rule(id, { amounts: { carrier: (r.summary.delivery as Money).amount }, forfeit: ['seller'], reason: 'the buyer is right' });
    await closed;
    const c = (await me().closureCert(id)).closure;
    expect(c.ruled).toBe(true);
    expect(c.forfeit).toEqual(['seller']);
    await w.agent.review({ agreement: id, role: 'arbiter', rating: 5, text: 'sorted it out' });
    await w.shop.node.review({ agreement: id, role: 'arbiter', rating: 1, text: 'unfair' });   // the shop too — it has its own certificate
    const rep = await w.agent.reputation(arb.a.did, w.trustedChains);
    expect(rep.ruled).toBe(1);
    expect(rep.arbiter_executor_share).toBe(0);         // the fulfilling side (the shop) lost
    expect(rep.by_role.arbiter!.deals).toBe(2);         // two authors — two reviews of one case
  });
});


describe('3e. anonymous review', () => {
  test('the review is signed with the one-time role key: the buyer\'s did is neither in the review nor at the indexer; two reviews cannot be linked; a named and an anonymous one about the same deal are one vote', async () => {
    const { RT_REVIEW, computeReputation, fetchReviews } = await import('../../accord-core/src/index.ts');
    const deal = async () => {
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      return id;
    };
    const [a, b] = [await deal(), await deal()];
    const before = (await w.agent.log.list()).length;
    const ra = await w.agent.review({ agreement: a, role: 'seller', rating: 2, text: 'the paint is a bit thick', anonymous: true });
    const rb = await w.agent.review({ agreement: b, role: 'seller', rating: 4, text: 'fine', anonymous: true });
    expect(ra.sent.length).toBe(2);
    expect((await w.agent.log.list()).length).toBe(before);                 // not written to one's own journal
    for (const x of [ra, rb]) {
      expect(x.record.author).not.toBe(w.agent.did);
      expect(JSON.stringify(x.record)).not.toContain(w.agent.did);
    }
    expect(ra.record.author).not.toBe(rb.record.author);                   // different deals — different keys
    // the indexer has reviews with one-time authors; the reputation is computed the same way
    const got = await fetchReviews(new HttpChannel(w.indexers[0]!.url), w.agent.keys, w.indexers[0]!.ix.did, w.shop.node.did);
    expect(got.some(x => x.sig === ra.record.sig && x.type === RT_REVIEW)).toBe(true);
    const only = (recs: unknown[]) => computeReputation(w.shop.node.did, recs, { trustedChains: w.trustedChains });
    expect(only([ra.record, rb.record]).reviewed_deals).toBe(2);
    // a named review was also written about deal a — one vote, the last one counts
    const named = await w.agent.review({ agreement: a, role: 'seller', rating: 5, text: 'changed my mind: everything is fine' });
    const rep = only([ra.record, rb.record, named.record]);
    expect(rep.reviewed_deals).toBe(2);
    expect(rep.by_role.seller!.rating).toBe(4.5);
  });
});

describe('3e. accreditation of arbiters', () => {
  test('the arbiters come from the accreditor\'s journal: all sides have the same list', () => {
    const accredited = w.arbiters.map(x => x.a.did).sort();
    expect([...w.shopArbiterPolicy.arbiters].sort()).toEqual(accredited);
    expect([...w.carrierArbiterPolicy.arbiters].sort()).toEqual(accredited);
    expect(w.buyerArbiters.trusted.map(a => a.did).sort()).toEqual(accredited);
  });

  test('the stake in the network is below the minimum — the application is not accepted', async () => {
    const { Arbiter } = await import('../../accord-arbiter/src/index.ts');
    const cheap = await Arbiter.init(new URL('../.test-data/commerce/cheap-arbiter/', import.meta.url).pathname, { dispute_answer_ms: 0, public_url: 'http://127.0.0.1:1', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 0 }, { upto: null, fee: 1000 }] } });
    await cheap.node.connectChain(w.chain);
    try {
      await w.issue(cheap.did, 1000);
      await expect(cheap.applyForAccreditation({ accreditor: w.accreditor.did, url: w.accreditorUrl, stake: 1000, currency: CUR, name: 'cheap one' })).rejects.toThrow(/stake must be at least/);
    } finally { cheap.node.party?.close(); }
  });
});

describe('4. refusals', () => {
  test('not that much in stock', async () => {
    await expect(doBuy(q('paint-large'), 10_000)).rejects.toThrow(/no variant/);
    expect(logs.some(l => l.includes('out_of_stock'))).toBe(true);
  });
  test('the buyer is outside the delivery zone', async () => {
    await expect(doBuy(q('paint-large'), 1, { zone: { lat_e6: 43_000_000, lon_e6: 131_900_000 } })).rejects.toThrow(/no variant/);
  });
  test('an untrusted network — the sides do not agree, the money is untouched', async () => {
    await quiet();
    const before = w.bal(me());
    const r = await doBuy(q('paint-large'), 1, { chain: { ...w.chain, did: generateKeyPair().did } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/trusted Accord network/);
    expect(w.bal(me())).toBe(before);
  });
  test('a payment plan that does not follow the profile rules — refusal', async () => {
    const r = await doBuy(q('paint-large'), 1, { policy: { confirm_ms: 1, handover_ms: 999_999_999 } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/payment plan/);
  });
  test('not enough money — there is an agreement, but the payment is not locked', async () => {
    // a separate buyer with a passport and 1 ₽ in a shielded wallet
    const poor = await newBuyer('poor', 100);
    for (const x of w.indexers) await poor.addIndexer(x.ix.did, x.url);
    try {
      await expect(buy(poor, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, log: s => logs.push(s) }))
        .rejects.toThrow(/insufficient/);
      expect(poor.deals.agreements().length).toBe(1);             // the agreement is concluded, but there is no payment
      expect(poor.party!.wallet.balance(CUR)).toBe(100);
    } finally { poor.close(); }
  });
});

describe('5. catalog update', () => {
  test('the shop changed a price — the indexer got the record by itself, the receipt came to the shop, the search sees the new price', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const changed = structuredClone(w.shopData) as any;
    const hose = (changed.listings as { product_code: string; variants: { price: { amount: number } }[] }[]).find(l => l.product_code === 'hose-garden-1-2')!;
    hose.variants[0]!.price.amount = 77700;
    const shopGotReceipt = new Promise(res => { const off = w.shop.node.onReceipt(r => { if (r.indexer === w.indexers[0]!.ix.did && r.accepted.length) { off(); res(r); } }); });
    const { publishCatalog } = await import('../../accord-node/examples/shop/publish-catalog.ts');
    expect(await publishCatalog(w.shop.node, w.indexers[0]!.ix.did, 'goods', changed)).toBe(1);
    await shopGotReceipt;                                         // no "sync": the indexer is subscribed to the shop's journal
    const { hits } = await w.agent.searchEverywhere(q('text-hose'));
    const mine = hits.filter(h => h.author === w.shop.node.did && h.indexer === w.indexers[0]!.ix.did);
    expect(mine.map(h => ((h.record.body as { variants: { price: { amount: number } }[] }).variants[0]!.price.amount))).toEqual([77700]);
  });
});

describe('5b. one\'s own list of nodes — without an indexer', () => {
  let friend: Agent;
  const shop2Url = () => w.shop2!.url;

  test('without a trusted accreditor there is nothing to verify the node passport with — the node is not added; an indexer cannot be added as a node', async () => {
    friend = await newBuyer('friend', 2_000_000);
    await expect(friend.nodes.add(w.shop.url)).rejects.toThrow(/accreditor/);
    friend.addAccreditor(w.accreditor.did, w.accreditorUrl);
    await expect(friend.nodes.add(w.indexers[0]!.url)).rejects.toThrow(/indexer/);
    expect(friend.nodes.list()).toEqual([]);
  });

  test('the person adds shops and delivery themselves: the agent verifies the passport itself, takes the schemas and the journal', async () => {
    const s = await friend.nodes.add(w.shop.url);
    expect(s.claims.legal_name).toBe('Example Hardware LLC');
    expect(Object.keys(s.claims).sort()).toEqual(['legal_name', 'organization']);   // only what the node shows to everyone is disclosed
    await friend.nodes.add(w.carrier.url);
    await friend.nodes.add(shop2Url());
    expect(friend.indexers()).toEqual([]);
    expect(friend.nodes.schema('goods')).not.toBeNull();
    const { outcomes, hits } = await friend.searchEverywhere(q('paint-large'));
    expect(outcomes.map(o => o.own)).toEqual([true]);
    expect(new Set(hits.map(h => h.author))).toEqual(new Set([w.shop.node.did, w.shop2!.node.did]));
    expect(hits.every(h => h.own && h.url)).toBe(true);
  });

  test('a whole purchase from one\'s own list: shop, delivery and arbiter without a single indexer', async () => {
    const r = await buy(friend, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, log: s => logs.push(s) });
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    const a = friend.deals.agreement(id)!;
    expect(a.offer.roles.seller).toBe(w.shop.node.did);
    expect(a.offer.roles.carrier).toBe(w.carrier.node.did);
    const closed = closedEv(friend.party!, id);
    await w.shop.node.fact(id, 'handed_over');
    await friend.deals.fact(id, 'received');
    await closed;
  }, 90_000);

  test('the shop changed a price — the record comes to one\'s own list by itself, by subscription to the shop\'s journal', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const changed = structuredClone(w.shopData) as any;
    (changed.listings as { product_code: string; variants: { price: { amount: number } }[] }[]).find(l => l.product_code === 'hose-garden-1-2')!.variants[0]!.price.amount = 88800;
    const came = new Promise<void>(res => { const off = friend.nodes.onChange(d => { if (d === w.shop.node.did) { off(); res(); } }); });
    const { publishCatalog } = await import('../../accord-node/examples/shop/publish-catalog.ts');
    await publishCatalog(w.shop.node, w.indexers[0]!.ix.did, 'goods', changed);
    await came;
    const { hits } = await friend.searchEverywhere(q('text-hose'));
    expect(hits.filter(h => h.author === w.shop.node.did).map(h => (h.record.body as { variants: { price: { amount: number } }[] }).variants[0]!.price.amount)).toEqual([88800]);
  });

  test('the shop\'s passport is revoked — it drops out of one\'s own list at once too (subscription to the verifier\'s journal)', async () => {
    const shop2 = w.shop2!.node;
    const gone = new Promise<string>(res => { const off = friend.nodes.onDropped((d, why) => { if (d === shop2.did) { off(); res(why); } }); });
    await w.verifier.revoke(shop2.credentialState()!.credential!.id, 'license_revoked');
    expect(await gone).toBe('the passport is revoked');
    expect(friend.nodes.get(shop2.did)!.dropped).toBe('the passport is revoked');
    const { hits } = await friend.searchEverywhere(q('paint-large'));
    expect(hits.some(h => h.author === shop2.did)).toBe(false);
  });
});

describe('6. passport revocation', () => {
  test('the second shop\'s passport is revoked — the indexer learned at once over WebSocket, the shop is gone from the search', async () => {
    const shop2 = w.shop2!.node;
    const cred = shop2.credentialState()!.credential!;
    // the passport was revoked in 5b; the indexer learns about it over WebSocket, without polling
    const ix = w.indexers[0]!.ix;
    if (!ix.participant(shop2.did)!.credential!.revoked) await new Promise<void>(res => { const off = ix.onRevoked(d => { if (d === shop2.did) { off(); res(); } }); });
    expect(ix.participant(shop2.did)!.credential!.revoked).toBe(true);
    const { hits } = await w.agent.searchEverywhere(q('paint-large'));
    expect(hits.some(h => h.author === shop2.did)).toBe(false);
    // the verifier's public journal has only the passport number
    const pub = JSON.stringify(await w.verifier.log.list());
    expect(pub).toContain(cred.id);
    expect(pub).not.toContain(shop2.did);
    expect((await w.verifier.log.list()).every(r => r.type === RT.credentialRevoke)).toBe(true);
  });
});

describe('8. pickup', () => {
  // there are bulbs in the shop on Central Street (the paint has been bought up by the earlier scenarios)
  const pickup = (extra: Partial<Parameters<typeof buy>[1]> = {}) => doBuy(q('warm-bulbs-near'), 2, { fulfillment: 'pickup', ...extra });
  const feeOf = (id: HashId) => w.agent.arbiterSeat(id)!.fee.amount;
  const arbiterOf = (id: HashId) => w.arbiters.find(x => x.a.did === w.agent.arbiterSeat(id)?.candidates[0]!.did) ?? null;   // one suitable arbiter in this world
  const funded = (id: string) => me().deal(id)?.lines.length ? Promise.resolve() : when(me(), e => e.escrow === id && e.kind === 'line').then(() => {});

  let firstPickup: HashId | null = null;
  test('a deal for two: no delivery and no address, the location is the shop nearby, not the warehouse', async () => {
    const r = await pickup();
    firstPickup = r.agreementId as HashId;
    expect(r.ok).toBe(true);
    const a = w.agent.deals.agreement(r.agreementId as HashId)!;
    expect(verifyAgreement(a).ok).toBe(true);
    expect(Object.keys(a.offer.roles).sort()).toEqual(['buyer', 'seller']);
    const t = a.offer.terms as Record<string, Json>;
    expect(t.fulfillment).toBe('pickup');
    expect(t.address).toBeUndefined();
    expect(t.delivery).toBeUndefined();
    expect(((t.pickup as Record<string, Json>).at as Record<string, Json>).code).toBe('store-1');
    expect(r.summary.pickup_distance_m).toBeLessThan(15_000);
    const plan = (t.payment as { plan: { payouts: { to: string }[] } }).plan;
    expect(plan.payouts.map(p => p.to)).toEqual(['seller', 'arbiter']);
    await linesOf(r.agreementId as HashId, 1, 1);               // the shop put up its guarantee deposit — from here on we measure balances
  }, 60_000);

  test('a shop without pickup refuses; goods held only in the warehouse are not sold with pickup', async () => {
    const item = { product_code: 'lamp-e27-9w', sku: 'lamp-e27-9w-2700', quantity: 1 };
    await expect(w.agent.deals.requestQuote(w.shop2!.node.did, w.shop2!.url, { items: [item], fulfillment: 'pickup' })).rejects.toThrow(/we have no pickup/);
    await expect(w.agent.deals.requestQuote(w.shop.node.did, w.shop.url, { items: [{ product_code: 'screws-wood-4x40', sku: 'screws-wood-4x40-zn', quantity: 500 }], fulfillment: 'pickup' })).rejects.toThrow(/no pickup location/);
  });

  test('the order is ready → handing out at the counter: a meeting with the buyer\'s phone → the payout to the shop exactly at the deadline', async () => {
    // the deal of the first scenario is not handed out and will be refunded at the pickup deadline — wait, so that its refund does not get into the measurement
    if (firstPickup) await closedEv(shop(), firstPickup);
    await quiet();
    const before = { me: w.bal(me()), shop: w.bal(shop()) };
    const r = await pickup();
    const id = r.agreementId as HashId, goods = (r.summary.goods_max_total as Money).amount;
    await linesOf(id, 1, 1);                                    // the shop put up its guarantee deposit (the arbiter's fee, payout 1)
    const buyerSees = when(me(), isFact(id, 'ready'));
    await w.shop.node.fact(id, 'ready');
    await buyerSees;                                            // the agent learned at once: time to go
    const closed = closedEv(shop(), id);
    expect((await handOutNear(id)).ok).toBe(true);
    const at = Date.now();
    await closed;
    expect(Date.now() - at).toBeGreaterThanOrEqual(policy.confirm_ms - 50);
    await balanceIs(shop(), before.shop + goods);               // the guarantee came back
    await balanceIs(me(), before.me - goods);
  }, 60_000);

  test('the buyer checked at the counter and confirmed "received" themselves — the payout is immediate', async () => {
    const r = await pickup();
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await handOutNear(id);
    // "immediate" is by the network, not by the test's clock: the payout to the shop is in the same block as "received", not at the deadline
    const sameBlock = new Promise<boolean>(res => { const off = w.chainNode.onBlock((_b, ev) => {
      const mine = ev.filter(e => e.kind === 'pescrow' && e.id === id).map(e => (e as { change: { kind: string; fact?: { event?: string } } }).change);
      const got = mine.some(c => c.kind === 'fact' && c.fact?.event === 'received');
      if (got) { off(); res(mine.some(c => c.kind === 'released')); }
    }); });
    const closed = closedEv(shop(), id);
    await w.agent.deals.fact(id, 'received');
    expect(await sameBlock).toBe(true);
    await closed;
  }, 60_000);

  test('not picked up by the deadline — full refund; "handed out" without a meeting with the buyer does not prevent the refund', async () => {
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop());
    const r = await pickup();
    const id = r.agreementId as HashId;
    await funded(id);
    const fundedAt = Date.now();
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await w.shop.node.fact(id, 'collected');                    // the shop writes "handed out", but the buyer was not there
    await closedEv(me(), id);
    expect(Date.now() - fundedAt).toBeGreaterThanOrEqual(policy.pickup_ms - 1000);
    await balanceIs(me(), b0);
    await balanceIs(shop(), s0);
  }, 60_000);

  test('a dispute after handing out: deposits for the arbiter\'s payout, the ruling gives a part to the shop, the loser pays', async () => {
    // the "silent" payout to the shop is due in a minute: the dispute is opened after the balances are measured, and under load two seconds are not enough
    policy.confirm_ms = 60_000;
    const r = await pickup().finally(() => { policy.confirm_ms = 2_000; });
    const id = r.agreementId as HashId;
    const arb = arbiterOf(id)!;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await handOutNear(id);
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), a0 = w.bal(arb.a.node.party!);
    await w.agent.deals.fact(id, 'disputed', { reason: 'saw at home: the can has no lid' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    expect((await w.agent.openDispute(id, 'saw at home: the can has no lid')).status).toBe('open');
    const goods = (r.summary.goods_max_total as Money).amount, part = Math.floor(goods / 2);
    const closed = closedEv(me(), id);
    expect((await arb.a.rule(id, { amounts: { seller: part }, forfeit: ['seller'], reason: 'faulty, half the price' })).ok).toBe(true);
    await closed;
    await balanceIs(arb.a.node.party!, a0 + feeOf(id));
    await balanceIs(shop(), s0 + part);                         // the shop's guarantee went to the arbiter
    await balanceIs(me(), b0 + goods - part);                   // the rest of the price; own deposit (put up after the measurement) came back
  }, 120_000);
});

describe('8b. cancellation and return', () => {
  const pick = () => doBuy(q('warm-bulbs-near'), 2, { fulfillment: 'pickup' });
  const shopAt = () => ({ did: w.shop.node.did, url: w.shop.url });
  /** The buyer has seen the deal's lines (the other side puts them up). */
  const lockedFor = (id: string) => new Promise<void>(res => { const ok = () => (me().deal(id)?.lines.length ?? 0) > 0; if (ok()) return res(); const off = me().on(e => { if (e.escrow === id && ok()) { off(); res(); } }); });

  test('delivery: cancelled before the handover — the money is back at once, not at the deadline; "handed over" after the cancellation is not accepted by the network', async () => {
    await quiet();
    const b0 = w.bal(me());
    // the handover deadline is ten minutes (the shop and the buyer share the rule): if the deal closed within the test, it closed by
    // the cancellation, not by the deadline — no timing needed
    policy.handover_ms = 600_000;
    const r = await doBuy(q('text-hose'), 1).finally(() => { policy.handover_ms = 8_000; });
    const id = r.agreementId as HashId;
    await lockedFor(id);
    const closed = closedEv(me(), id);
    expect(me().deal(id)!.closed).toBe(false);
    expect((await cancelOrder(w.agent, id)).ok).toBe(true);
    await closed;
    await balanceIs(me(), b0);
    expect((await w.shop.node.fact(id, 'handed_over')).ok).toBe(false);
  }, 60_000);

  test('a cancellation after the handover has no effect: the order is on its way, the money waits for fulfillment', async () => {
    const r = await doBuy(q('text-hose'), 1);
    const id = r.agreementId as HashId;
    expect((await w.shop.node.fact(id, 'handed_over')).ok).toBe(true);
    expect((await cancelOrder(w.agent, id)).ok).toBe(true);
    expect(me().deal(id)!.closed).toBe(false);
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    expect(me().deal(id)!.lines.some(l => l?.payout === 0 && (l.state === 'released' || l.state === 'claimed'))).toBe(true);
  }, 60_000);

  test('pickup: the order is ready but not handed out yet — a cancellation returns the money', async () => {
    await quiet();
    const b0 = w.bal(me());
    const r = await pick();
    const id = r.agreementId as HashId;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    const closed = closedEv(me(), id);
    await cancelOrder(w.agent, id);
    await closed;
    await balanceIs(me(), b0);
  }, 60_000);

  let bought: HashId;
  test('return, one of two at first (ADR 0137): the shop locks the amount, the buyer brings the goods, the terminal confirms acceptance — the money goes to the buyer; the outcome is as before the purchase', async () => {
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop());
    const r = await pick();
    bought = r.agreementId as HashId;
    await linesOf(bought, 1, 1);
    await w.shop.node.fact(bought, 'ready');
    await handOutNear(bought);
    const closed = closedEv(shop(), bought);
    await w.agent.deals.fact(bought, 'received');
    await closed;
    await expect(askReturn(w.agent, shopAt(), 'sha256:' + '0'.repeat(64) as HashId)).rejects.toThrow('no such deal');
    const price = (r.summary.goods_max_total as Money).amount;
    expect((await askReturn(w.agent, shopAt(), bought)).refund.amount).toBe(price);
    await expect(askReturn(w.agent, shopAt(), bought, [{ sku: 'another', quantity: 1 }])).rejects.toThrow('not in this purchase');
    const giveBack = async (o: Awaited<ReturnType<typeof askReturn>>) => {
      expect(JSON.stringify(o.quote.terms)).not.toContain(String(o.refund.amount));   // the amount is sealed for the two of them
      const rid = await startReturn(w.agent, shopAt(), bought, o, w.chain);
      await lockedFor(rid);                                          // the shop locked the return amount itself
      const [phone, counter] = proximityPair();
      const done = closedEv(me(), rid);
      const listed: unknown[] = [];
      const [ok, token] = await Promise.all([handBack(w.agent, rid, phone), acceptReturnAtCounter(w.shop.node, rid, counter, items => { listed.push(items); return true; })]);
      expect(token).not.toBeNull();
      expect(ok.ok).toBe(true);
      expect(listed).toEqual([o.refund.items]);                      // the terminal knows what must be on the counter
      await done;
      await quiet();
    };
    const sku = String(r.summary.sku), one = await askReturn(w.agent, shopAt(), bought, [{ sku, quantity: 1 }]), all = await askReturn(w.agent, shopAt(), bought);
    expect(one.refund.amount).toBe(price / 2);
    await giveBack(one);
    await balanceIs(me(), b0 - price / 2);
    await expect(startReturn(w.agent, shopAt(), bought, all, w.chain)).rejects.toThrow('left to return');   // a quote from before the first return
    await expect(askReturn(w.agent, shopAt(), bought, [{ sku, quantity: 2 }])).rejects.toThrow('1 left to return');
    await giveBack(await askReturn(w.agent, shopAt(), bought));
    await expect(askReturn(w.agent, shopAt(), bought)).rejects.toThrow('already been returned');
    await balanceIs(me(), b0);
    await balanceIs(shop(), s0);
  }, 120_000);

  test('without the terminal\'s signature "handed back" gives nothing; not brought by the deadline — the return amount is with the shop again', async () => {
    await quiet();
    const r = await pick();
    const id = r.agreementId as HashId;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await handOutNear(id);
    const closed = closedEv(shop(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop());
    const o = await askReturn(w.agent, shopAt(), id);
    const rid = await startReturn(w.agent, shopAt(), id, o, w.chain);
    await lockedFor(rid);
    const done = closedEv(shop(), rid);
    await w.agent.deals.fact(rid, 'handed_back', {}, 'buyer');    // "handed back" without a meeting with the terminal
    await done;                                                    // the "bring it" deadline is a one-shot trigger of the network
    await quiet();
    await balanceIs(me(), b0);
    await balanceIs(shop(), s0);
    expect((await askReturn(w.agent, shopAt(), id)).refund).toEqual(o.refund);   // nothing was brought: it can still be returned
  }, 60_000);
});

// last: revoking the accreditation removes the arbiter from all following deals
describe('8c. customs', () => {
  let th: Customs, thUrl: string, cn: Customs, cnUrl: string;
  const tariff = { currency: CUR, de_minimis: 0, rates: { '3209': 1_000 }, default_bp: 2_000 };
  beforeAll(async () => {
    const o1 = await w.org('Thai Customs', { legal_name: 'Thai Customs Department', customs: 'TH' }, n => { th = new Customs(n, { country: 'TH', tariff, term_ms: 15_000, chains: [w.chain.did], view: () => w.trustView() }); return { behavior: th.behavior(), extra: th.handlers() }; });
    const o2 = await w.org('China Customs', { legal_name: 'General Administration of Customs', customs: 'CN' }, n => { cn = new Customs(n, { country: 'CN', tariff: { ...tariff, de_minimis: 1_000_000_000 }, term_ms: 15_000, chains: [w.chain.did], view: () => w.trustView() }); return { behavior: cn.behavior(), extra: cn.handlers() }; });
    thUrl = o1.url; cnUrl = o2.url;
    w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);           // the customs passport is verified against the accreditor's journal
    policy.handover_ms = 60_000;                                         // the handover term is longer for a shipment abroad: it includes customs clearance
  });
  afterAll(() => { policy.handover_ms = 8_000; });
  const shopAt = () => ({ did: w.shop.node.did, url: w.shop.url });
  /** A purchase shipped abroad: paid, the shop issued an invoice (HS codes and value from its own accounting system). */
  async function abroad(qty: number) {
    await quiet();
    const r = await doBuy(q('paint-large'), qty);
    const id = r.agreementId as HashId;
    const goods = (r.summary.goods_max_total as Money).amount;
    issueInvoice(w.shop.node, id, { origin: 'RU', currency: CUR, items: [{ code: 'paint-large', hs: '3209.10', qty, value: goods }] });
    return { id, goods };
  }

  test('duty by the tariff: the agent calculated it itself, paid the customs, showed the release — only then did the shop ship', async () => {
    const { id, goods } = await abroad(2);
    expect((await shipAbroad(w.shop.node, id)).ok).toBe(false);                 // nothing is shipped across the border without a release
    const c0 = th.node.party!.wallet.balance(CUR), m0 = me().wallet.balance(CUR);
    const inv = await fetchInvoice(w.agent, shopAt(), id);
    const { release, duty } = await clearCustoms(w.agent, { did: th.did, url: thUrl }, inv, { country: 'TH', chain: w.chain });
    expect(duty).toBe(Math.round(goods * 0.1));
    expect(release.document.type).toBe('customs.release');
    await balanceIs(th.node.party!, c0 + duty);
    await balanceIs(me(), m0 - duty);
    expect((await showRelease(w.agent, shopAt(), id, release)).ok).toBe(true);
    const closed = closedEv(shop(), id);
    expect((await shipAbroad(w.shop.node, id)).ok).toBe(true);
    const buyerSees = when(me(), isFact(id, 'delivered'));
    await w.carrier.node.fact(id, 'delivered');
    await buyerSees;
    await w.agent.deals.fact(id, 'received');
    await closed;
  });

  test('a parcel under the duty-free threshold — released at once, without payment; a release from the customs of a country the shop does not ship to — refusal', async () => {
    const { id } = await abroad(1);
    const inv = await fetchInvoice(w.agent, shopAt(), id);
    const m0 = me().wallet.balance(CUR);
    const { release, duty } = await clearCustoms(w.agent, { did: cn.did, url: cnUrl }, inv, { country: 'CN', chain: w.chain });
    expect(duty).toBe(0);
    expect(me().wallet.balance(CUR)).toBe(m0);
    await expect(showRelease(w.agent, shopAt(), id, release)).rejects.toThrow('we do not ship to CN');
    await expect(clearCustoms(w.agent, { did: th.did, url: thUrl }, inv, { country: 'CN', chain: w.chain })).rejects.toThrow('not the customs of the destination country');
    const c = closedEv(me(), id);
    await cancelOrder(w.agent, id);
    await c;
  });
});

describe('7. revoking the arbiter\'s accreditation', () => {
  test('for bias: the arbiter drops out for everyone at once, the stake in the network is slashed in favor of the accreditor', async () => {
    const arb = w.arbiters[0]!;
    const acc0 = w.openBal(w.accreditor.did as Did);
    // we wait for the subscription event instead of checking in a loop
    const out = () => !w.shopArbiterPolicy.arbiters.includes(arb.a.did) && !w.carrierArbiterPolicy.arbiters.includes(arb.a.did) && !w.buyerArbiters.trusted.some(a => a.did === arb.a.did);
    const gone = new Promise<void>(res => { const off = w.onTrustChange(() => { if (out()) { off(); res(); } }); });
    await w.accreditor.revoke(arb.a.did, 'biased rulings', new Date(), { slash: true });
    await gone;
    expect(w.openBal(w.accreditor.did as Did) - acc0).toBe(w.arbiterStake);   // the stake is slashed by a network operation
    // the next purchase: the cheap arbiter is gone, the expensive one does not fit the cap — a deal without an arbiter;
    // insurance is impossible without an arbiter (the indemnity follows their ruling), so there is no insurer either
    w.setShopInsurance(true);
    try {
      const r = await doBuy(q('paint-large'), 1);
      expect(w.agent.arbiterSeat(r.agreementId!)).toBeNull();
      expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.insurer).toBeUndefined();
    } finally { w.setShopInsurance(false); }
  }, 60_000);
});

describe('a person\'s vote (spec 07 §Person\'s vote, ADR 0057)', () => {
  test('person tag: two deals of one person with a shop are one vote; the tag cannot be moved to another review or to one about another participant', async () => {
    const { issueCredential } = await import('../../accord-core/src/index.ts');
    const { verifyReviewPerson } = await import('../../accord-chain/src/index.ts');
    // a person passport from a verifier accredited in the network; added to the anonymous limit list
    const vk = generateKeyPair();
    await w.accreditChain(vk.did, ['verifier', 'people']);
    const pp = issueCredential(vk, { subject: w.agent.party!.keys.did, kind: 'person', claims: { human: true, anchor_network: `anchor:network:${'ab'.repeat(64)}` } as never, ttlMs: 86_400_000 });
    expect((await w.agent.party!.wallet.enroll(pp)).ok).toBe(true);
    const deal = async () => {
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      return id;
    };
    const [a, b] = [await deal(), await deal()];
    const ra = await w.agent.review({ agreement: a, role: 'seller', rating: 1, text: 'bad', person: true });
    const rb = await w.agent.review({ agreement: b, role: 'seller', rating: 5, text: 'great', anonymous: true, person: true });
    const vals = w.trustedChains[0]!.validators;
    const na = await verifyReviewPerson(ra.record.body as never, vals), nb = await verifyReviewPerson(rb.record.body as never, vals);
    expect('nf' in na && 'nf' in nb && na.nf === nb.nf).toBe(true);          // the named and the anonymous one carry the same person tag
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.reviewed_deals).toBeGreaterThanOrEqual(2);
    expect(rep.people).toBe(1);
    expect(rep.people_rating).toBe(5);                                       // this person's last review counts
    // the tag cannot be moved: to a review of another deal or of another participant
    const body = ra.record.body as Record<string, unknown>;
    expect(await verifyReviewPerson({ ...body, agreement: b } as never, vals)).toEqual({ error: 'the tag is from another review' });
    expect(await verifyReviewPerson({ ...body, subject: w.carrier.node.did } as never, vals)).toEqual({ error: 'the tag is not about this participant' });
    // nor to a review by the other side of the same deal about the same participant
    expect(await verifyReviewPerson({ ...body, author_proof: { ...(body.author_proof as object), role: 'carrier' } } as never, vals)).toEqual({ error: 'the tag is from another review' });
    // a second tag about the same participant cannot be made (ADR 0060): the circuit has no number k, a different nf does not match the proof
    const person = body.person as { inputs: Record<string, unknown> };
    const { rateNullifier, hex } = await import('../../accord-chain/src/zk.ts');
    expect(await verifyReviewPerson({ ...body, person: { ...person, inputs: { ...person.inputs, nf: hex(rateNullifier(1n, person.inputs.scope as number, 1)) } } } as never, vals)).toEqual({ error: 'the proof does not verify' });
  });
});

describe('subscription to reviews (spec 07)', () => {
  test('the shop\'s reputation is recomputed the moment the indexer accepts a new review', async () => {
    const updates: { reviewed_deals: number; rating: number | null }[] = [];
    let first!: () => void, next!: (n: number) => void;
    const ready = new Promise<void>(r => { first = r; });
    const changed = new Promise<number>(r => { next = r; });
    const stop = w.agent.watchReputation(w.shop.node.did, w.trustedChains, rep => {
      updates.push(rep);
      if (updates.length === 1) first(); else next(rep.reviewed_deals);
    });
    await ready;                                                             // past reviews came at once
    const before = updates[0]!.reviewed_deals;
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await w.agent.review({ agreement: id, role: 'seller', rating: 4, text: 'arrived on time' });
    expect(await changed).toBe(before + 1);                                  // a new review — a new reputation, without a request
    stop();
  });
});

describe('trust circle (spec 07 §Trust circle, ADR 0059)', () => {
  test('a friend sees an anonymous review as a review from their circle and gives it more weight; an outsider sees only a redacted record; someone else\'s review cannot be claimed as one\'s own', async () => {
    const { rmSync } = await import('node:fs');
    const { serveParticipant, RT_REVIEW_CLAIM, verifyReviewClaim, reviewClaim } = await import('../../accord-core/src/index.ts');
    const mk = async (name: string) => { const d = new URL(`../.test-data/commerce/${name}/`, import.meta.url).pathname; rmSync(d, { recursive: true, force: true }); const a = await Agent.init(d); for (const x of w.indexers) await a.addIndexer(x.ix.did, x.url); return a; };
    const friend = await mk('circle-friend'), stranger = await mk('circle-stranger');
    // the buyer's journal is served by their gateway (here — a participant server)
    const srv = serveParticipant({ keys: w.agent.keys, handlers: w.agent.handlers(), log: w.agent.log, port: 0 });
    const meUrl = `http://127.0.0.1:${srv.port}`;
    try {
      w.agent.addToCircle({ did: friend.did, url: 'http://127.0.0.1:1', name: 'friend' });
      friend.addToCircle({ did: w.agent.did, url: meUrl, name: 'buyer' });
      const before = (await friend.reputation(w.shop.node.did, w.trustedChains)).circle!;
      expect(before.weight).toBe(5);
      const seen: number[] = [];
      let hit!: () => void;
      const counted = new Promise<void>(r => { hit = r; });
      const stop = friend.watchReputation(w.shop.node.did, w.trustedChains, rep => { seen.push(rep.circle!.reviews); if (rep.circle!.reviews === before.reviews + 1) hit(); });
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      const anon = await w.agent.review({ agreement: id, role: 'seller', rating: 1, text: 'the paint has separated', anonymous: true });
      await counted;                                                          // the note came by subscription to the journal — recomputed at once
      stop();
      const rep = await friend.reputation(w.shop.node.did, w.trustedChains);
      expect(rep.circle!.reviews).toBe(before.reviews + 1);
      expect(rep.circle!.weighted_rating!).toBeLessThanOrEqual(rep.rating!);  // a bad review from one's own circle weighs more (equal if all reviews come from the circle)
      // an outsider has only the redacted record: they do not see the note, to them the review is nobody's
      const forStranger = (await stranger.readLog(w.agent.did, { url: meUrl })).records;
      expect(forStranger.some(x => x.type === RT_REVIEW_CLAIM)).toBe(false);
      const mine = (await friend.readLog(w.agent.did, { url: meUrl })).records.filter(x => x.type === RT_REVIEW_CLAIM).at(-1)!;
      expect(verifyReviewClaim(mine.body, w.agent.did, anon.record)).toBe(true);
      // someone else's review cannot be claimed: the link is signed with the role key of that deal
      expect(verifyReviewClaim(mine.body, stranger.did, anon.record)).toBe(false);
      expect(() => reviewClaim(anon.record, stranger.keys, stranger.did)).toThrow();
    } finally { srv.stop(true); friend.close(); stranger.close(); }
  });
});

describe('staff member of an organization (spec 01 §Organization staff, ADR 0063)', () => {
  test('the courier gets the role key of one deal: the meeting and "delivered" from their device; on closing the key is withdrawn', async () => {
    const courier = generateKeyPair(), stranger = generateKeyPair();
    const node = w.carrier.node;
    node.addStaff(courier.did, 'courier on shift');
    // a stranger's device gets no assignments
    const bad = watchStaffTasks(w.carrier.url, stranger, node.did);
    await expect(bad.ready).rejects.toThrow(/not our staff member/);
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    let onAssign!: (t: StaffTask) => void, onRelease!: (e: string) => void;
    const got = new Promise<StaffTask>(res => { onAssign = t => { if (t.escrow === id) res(t); }; });
    const released = new Promise<string>(res => { onRelease = res; });
    const phoneOfCourier = watchStaffTasks(w.carrier.url, courier, node.did, { onAssign: t => onAssign(t), onRelease: e => onRelease(e) });
    await phoneOfCourier.ready;
    await w.shop.node.fact(id, 'handed_over');
    // first it was given to another courier, who was then dismissed: the key they were given opens nothing any more
    const former = generateKeyPair();
    node.addStaff(former.did, 'former courier');
    const theirs = new Promise<StaffTask>(res => { const s = watchStaffTasks(w.carrier.url, former, node.did, { onAssign: t => { res(t); }, onClose: () => s.close() }); });
    await node.assign(id, former.did);
    const old = await theirs;
    await node.removeStaff(former.did);
    const fc = await ChainClient.connect(w.chain.url, former, w.chain.chain);
    try { expect(await sendFact(fc, old.key, { escrow: id, role: 'carrier', event: 'returned' })).toMatchObject({ ok: false }); } finally { fc.close(); }
    await node.assign(id, courier.did, { task: { note: 'entrance 2' } });
    const t = await got;
    expect(t.role).toBe('carrier');
    expect(t.key.did).toBe(old.key.did);                                   // the party to the deal is the same, the key set is new
    expect(t.key.gen).toBe(1);
    expect(t.key.did).not.toBe(node.did);                                  // the key of the deal, not the key of the organization
    expect(t.task).toEqual({ note: 'entrance 2' });
    // a second device of the same staff member (or a reconnection) gets the active assignments at once
    const again = watchStaffTasks(w.carrier.url, courier, node.did);
    await again.ready;
    expect(again.task(id)?.key.did).toBe(t.key.did);
    again.close();
    const dev = [phoneOfCourier];
    // at the door: the courier's device calls the buyer's phone, then submits the fact to the network over its own connection
    const [door, phone] = proximityPair();
    const [{ token }] = await Promise.all([
      requestMeeting(door, { key: t.key, role: t.role, with: 'buyer', escrow: id, peerKey: t.peers.buyer! }),
      w.agent.answerMeeting(phone, x => x.escrow === id),
    ]);
    const closed = closedEv(carrier(), id);
    const client = await ChainClient.connect(w.chain.url, courier, w.chain.chain);
    try {
      const res = await sendFact(client, t.key, { escrow: id, role: t.role, event: 'delivered', data: { cosign: token as unknown as Json } });
      expect(res.ok).toBe(true);
    } finally { client.close(); }
    await closed;                                                           // the buyer stays silent — the payout comes at the deadline
    expect(await released).toBe(id);                                        // the deal is closed — the assignment is withdrawn
    expect(dev[0]!.task(id)).toBeUndefined();
    expect(node.duties()[id]).toBeUndefined();
    node.removeStaff(courier.did);
    for (const s of dev) s.close();
  }, 90_000);
});

describe('hidden review (spec 07 §Hidden review, ADR 0064)', () => {
  test('tickets for closed deals; the review proves a ticket without naming the deal; one ticket is one vote; a forgery is not accepted', async () => {
    const { verifyHiddenReview } = await import('../../accord-chain/src/index.ts');
    const deal = async () => {
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      return id;
    };
    const open = (await doBuy(q('paint-large'), 1)).agreementId as HashId;
    await expect(w.agent.ticket(open, 'seller')).rejects.toThrow(/is not closed/);   // a ticket is only for a closed deal
    await w.shop.node.fact(open, 'handed_over');
    const closedOpen = closedEv(me(), open);
    await w.agent.deals.fact(open, 'received');
    await closedOpen;
    const ids = [open, await deal(), await deal()];
    for (const id of ids) expect((await w.agent.ticket(id, 'seller')).ok).toBe(true);   // at the closing of each deal
    // the network will not accept a second ticket for the same deal
    const { signTx } = await import('../../accord-chain/src/index.ts');
    const dup = await me().client.sendTx(signTx(me().keyFor(ids[0]!), { chain: me().client.chain, type: 'review.ticket', body: { escrow: ids[0]!, role: 'buyer', subject_role: 'seller', subject: w.shop.node.did, link: null, secret_hash: '0x01' } as never }));
    expect(dup.ok).toBe(false);
    const ra = await w.agent.hiddenReview({ agreement: ids[1]!, rating: 2, text: 'took long to pick the order' });
    expect(ra.sent.length).toBeGreaterThan(0);
    const json = JSON.stringify(ra.record);
    for (const id of ids) expect(json.includes(id)).toBe(false);              // the deal is not named
    expect(ra.record.author).not.toBe(w.agent.did);
    const v = await verifyHiddenReview(ra.record, w.trustedChains);
    expect(v.ok).toBe(true);
    // a revision with the same ticket is the same vote, the last one counts; another ticket is another vote
    await sleep(5);
    const rb = await w.agent.hiddenReview({ agreement: ids[1]!, rating: 4, text: 'picked, everything is there' });
    const rc = await w.agent.hiddenReview({ agreement: ids[2]!, rating: 5, text: 'great' });
    const vb = await verifyHiddenReview(rb.record, w.trustedChains), vc = await verifyHiddenReview(rc.record, w.trustedChains);
    expect(vb.ok && v.ok && vb.nf === v.nf).toBe(true);
    expect(vc.ok && v.ok && vc.nf !== v.nf).toBe(true);
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.hidden).toEqual({ reviews: 2, rating: 4.5 });
    // the proof cannot be moved: another text, another participant, an untrusted network
    const { signRecord } = await import('../../accord-core/src/index.ts');
    const k = generateKeyPair(), body = ra.record.body as Record<string, unknown>;
    const forged = signRecord(k, { seq: 0, prev: null, type: 'accord.review.hidden', body: { ...body, text: 'terrible' } as never });
    expect(await verifyHiddenReview(forged, w.trustedChains)).toEqual({ ok: false, errors: ['the proof is from another review'] });
    expect(await verifyHiddenReview(ra.record, [])).toEqual({ ok: false, errors: ['the block is not confirmed by the validators of a trusted network'] });
    const other = signRecord(k, { seq: 0, prev: null, type: 'accord.review.hidden', body: { ...body, subject: w.carrier.node.did } as never });
    expect(await verifyHiddenReview(other, w.trustedChains)).toEqual({ ok: false, errors: ['the ticket is not about this participant'] });
  });
});

describe('copy batch of a passport (spec 09 §Copy batch of a passport, ADR 0065)', () => {
  test('each checker gets its own copy for its own key: presentations cannot be linked; revoking the passport revokes the copies too', async () => {
    const { TrustFeed, verifyPresentation, requestCredentialCopies } = await import('../../accord-core/src/index.ts');
    const feed = new TrustFeed(generateKeyPair(), { [w.accreditor.did]: w.accreditorUrl }, { verifiers: true });
    await feed.start();
    try {
      const a = await newBuyer('copies', 1000);
      const base = a.credentialState()!.credential!;
      expect(await a.requestCredentialCopies(3)).toBe(3);
      const r1 = generateKeyPair(), r2 = generateKeyPair();
      const e1 = a.presentCopy(r1.did, ['human']), e2 = a.presentCopy(r2.did, ['human']);
      const v1 = verifyPresentation(e1, feed.view, { self: r1.did }), v2 = verifyPresentation(e2, feed.view, { self: r2.did });
      if (!v1.ok || !v2.ok) throw new Error(JSON.stringify([v1, v2].map(v => v.ok || v.errors)));
      expect(v1.claims).toEqual({ human: true });
      // two presentations have in common only what is disclosed and the verifier
      expect(new Set([v1.holder, v2.holder, a.did]).size).toBe(3);
      expect(v1.credential.id).not.toBe(v2.credential.id);
      expect(v1.credential.digests.some(d => v2.credential.digests.includes(d))).toBe(false);
      expect(v1.credential.issued_at).toBe(v2.credential.issued_at);                       // the day, not the instant of issue
      expect(v1.credential.issued_at <= base.issued_at || v1.credential.issued_at.endsWith('T00:00:00.000Z')).toBe(true);
      expect(Date.parse(v1.credential.expires_at)).toBeLessThanOrEqual(Date.parse(base.expires_at));
      expect(a.presentCopy(r1.did, ['human']).from).toBe(e1.from);                         // to the same checker — the same copy
      // only the passport holder can ask for copies
      const thief = generateKeyPair();
      await expect(requestCredentialCopies(new HttpChannel(w.verifierUrl), thief, w.verifier.did, { credential: base, disclosures: [], keys: [generateKeyPair().did] })).rejects.toThrow(/holder/);
      // passport revocation: the copies are revoked by the same record
      const revoked = new Promise<void>(res => { const off = feed.onChange(() => { if (feed.view.isCredentialRevoked(w.verifier.did, v1.credential.id)) { off(); res(); } }); });
      await w.verifier.revoke(base.id, 'lost');
      await revoked;
      expect(verifyPresentation(a.presentCopy(r2.did, ['human']), feed.view, { self: r2.did }).ok).toBe(false);
      await expect(a.requestCredentialCopies(1)).rejects.toThrow(/revoked/);
    } finally { feed.stop(); }
  });
});

describe('blind anchor (spec 09 §Anchor, ADR 0067)', () => {
  test('the accreditor does not see the number: the same document gives the same anchor, another gives another; a number in the open is not accepted', async () => {
    const { requestAnchor, request, createEnvelope, MT_ANCHOR_REQUEST, MT_ANCHOR } = await import('../../accord-core/src/index.ts');
    const sent: Envelope[] = [];
    const ch = { send: (e: Envelope) => { sent.push(e); return new HttpChannel(w.accreditorUrl).send(e); } };
    const k = w.verifier.keys, acc = w.accreditor.did;
    const a1 = await requestAnchor(ch, k, acc, { sphere: 'hire', country: 'TH', number: '1 2345 67890 12 3' });
    const a2 = await requestAnchor(ch, k, acc, { sphere: 'hire', country: 'TH', number: '1234567890123' });
    const b = await requestAnchor(ch, k, acc, { sphere: 'hire', country: 'TH', number: '1234567890124' });
    const c = await requestAnchor(ch, k, acc, { sphere: 'board', country: 'TH', number: '1234567890123' });
    expect(a1).toBe(a2);                                  // the blinding is new every time, the anchor is the same
    expect(new Set([a1, b, c]).size).toBe(3);
    expect(a1.startsWith('anchor:hire:')).toBe(true);
    // the requests hold only the sphere and a random point: neither number nor country, and two requests for one number look nothing alike
    const bodies = sent.map(e => JSON.stringify(e.body));
    for (const e of sent) expect(Object.keys(e.body as object).sort()).toEqual(['blinded', 'sphere']);
    for (const s of bodies) expect(s).not.toContain('1234567890');
    expect(bodies[0]).not.toBe(bodies[1]);
    // the accreditor does not take a number in the open; a verifier without accreditation is refused
    await expect(request(new HttpChannel(w.accreditorUrl), k, createEnvelope(k, { to: acc, type: MT_ANCHOR_REQUEST, body: { sphere: 'hire', country: 'TH', number: '1234567890123' } }), MT_ANCHOR)).rejects.toThrow(/blinded/);
    await expect(requestAnchor(new HttpChannel(w.accreditorUrl), generateKeyPair(), acc, { sphere: 'hire', country: 'TH', number: '1234567890123' })).rejects.toThrow(/accredited verifier/);
  });
});
