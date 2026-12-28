import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, signQuote, withSeat, unseal, type Offer, type Did, type Json, type KeyPair } from 'accord-core';
import { ChainNode, arbiterSeat, bindGenesis, DEFAULT_PARAMS, shutdownZk } from '../../accord-chain/src/index.ts';
import { Insurer, coverageState, type CoverLine } from '../src/index.ts';

const dir = new URL('../.test-data/insurer/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const chainKeys = { v: generateKeyPair(), acc: generateKeyPair(), id: generateKeyPair() };
const t0 = Date.now();
const chainNode = new ChainNode({ dir: dir + 'chain', genesis: bindGenesis({ v: 0, chain: 't', ledger: chainKeys.id.did, time: t0, accreditors: [chainKeys.acc.did],
  accreditations: [{ subject: chainKeys.v.did, roles: ['validator'], until: t0 + 86_400_000 }], params: DEFAULT_PARAMS }), keys: chainKeys.v, port: 0 });
const insured = generateKeyPair(), payer = generateKeyPair(), referee = generateKeyPair();
const ins = await Insurer.init(dir + 'ins', { tariff: { bp: 150, min: 500, max: 20_000, currency: 'XTS' }, max_coverage: 1_000_000, arbiters: [referee.did] });
await ins.node.connectChain({ url: chainNode.url, chain: chainNode.state.chain });
afterAll(async () => { ins.node.stopWatching(); chainNode.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const b = ins.behavior();
const quote = (amount: number) => b.quote!({ id: 'r'.repeat(22), from: payer.did, body: { coverage: { amount, currency: 'XTS' }, insured: insured.did } } as never);
const premiumOf = async (terms: Json) => ((await unseal((terms as { sealed: never }).sealed, payer)) as { premium: { amount: number } }).premium.amount;

test('premium under the tariff: a percentage of the coverage within min and max; above the limit — refusal; the terms go to the buyer and the insured', async () => {
  expect(await premiumOf((await quote(100_000)).terms)).toBe(1500);
  expect(await premiumOf((await quote(10_000)).terms)).toBe(500);
  expect(await premiumOf((await quote(1_000_000)).terms)).toBe(15_000);
  const t = (await quote(10_000)).terms as { sealed: never };
  expect(await unseal(t.sealed, insured)).toBeTruthy();
  await expect(unseal(t.sealed, referee)).rejects.toThrow();
  await expect(quote(2_000_000)).rejects.toThrow(/coverage is more than/);
});

const q = await quote(50_000);
const qt = q.terms as { deal_key: Did; pay_to: unknown };
const quoteOf = (k: KeyPair) => signQuote(k, { to: payer.did, profile: 'arbiter/v0', request: {}, ttlMs: 60_000, terms: { fee: { amount: 100, currency: 'XTS' }, tariff: { currency: 'XTS', brackets: [{ upto: null, fee: 100 }] }, deal_key: generateKeyPair().did } as never });
const offer = (payouts: unknown[], o: { key?: Did; arbiters?: KeyPair[]; mode?: string } = {}): Offer => {
  const quotes = (o.arbiters ?? [referee]).map(quoteOf), seat = arbiterSeat(quotes);
  return createOffer(payer, { profile: 'demo/v0', ttlMs: 60_000,
    roles: { payer: payer.did, maker: insured.did, insurer: ins.did },
    terms: { arbiter_quotes: quotes, payment: { mode: o.mode ?? 'chain-escrow', chain: payer.did, currency: 'XTS',
      plan: withSeat({ payer: 'payer', refund_all: { not: { fact: 'x', by: 'payer' } }, payouts }, seat), keys: { insurer: o.key ?? qt.deal_key, arbiter: seat.did }, pay_to: { insurer: qt.pay_to, arbiter: seat.pay_to } } } as never });
};
const acceptBy = (bh: typeof b) => (o: Offer) => bh.accept!(o, { roles: ['insurer'], myQuotes: [q as never] });
const accept = acceptBy(b);
const ruling = { fact: 'ruling', by: 'arbiter' };
const premium = { to: 'insurer', release: { any: [{ fact: 'done', by: 'payer' }, ruling] }, from_deposit: 'maker' };
const fee = { to: 'arbiter', release: ruling, cancel: { fact: 'done', by: 'payer' }, from_deposits: true };
const claim = { to: 'maker', amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling, from_deposit: 'insurer' };

test('acceptance: the premium from the insured\'s deposit, the arbiter\'s fee from the parties\' deposits, the indemnity by a trusted arbiter\'s ruling', async () => {
  await accept(offer([premium, fee, claim]));
});

test('refusals: premium not from the insured\'s deposit, indemnity not to the insured, on the insured\'s word, someone else\'s key', async () => {
  await expect(accept(offer([{ ...premium, from_deposit: 'payer' }, fee, claim]))).rejects.toThrow(/premium/);
  await expect(accept(offer([premium, fee, { ...claim, to: 'payer' }]))).rejects.toThrow(/to the insured/);
  await expect(accept(offer([premium, fee, { ...claim, release: { fact: 'lost', by: 'maker' } }]))).rejects.toThrow(/independent/);
  await expect(accept(offer([premium, fee, claim], { key: generateKeyPair().did }))).rejects.toThrow(/key/);
});

test('refusal: the arbiter is not on the trusted list; a live trusted list (by subscription) also counts', async () => {
  const stranger = generateKeyPair();
  await expect(accept(offer([premium, fee, claim], { arbiters: [stranger] }))).rejects.toThrow(/trusted/);
  // one stranger in the lot is enough to refuse: the lot may fall on it
  await expect(accept(offer([premium, fee, claim], { arbiters: [referee, stranger] }))).rejects.toThrow(/trusted/);
  await acceptBy(ins.behavior({}, { arbiters: [stranger.did] }))(offer([premium, fee, claim], { arbiters: [referee, stranger] }));
});

test('refusal: the indemnity amount is set by someone other than the arbiter (a fact of the insured or the payer)', async () => {
  await expect(accept(offer([premium, fee, { ...claim, amount_from: [{ fact: 'claim', by: 'maker', field: 'amount' }, claim.amount_from] }]))).rejects.toThrow(/indemnity amount/);
});

test('refusal: the premium is not binding — it is canceled or not paid out on the arbiter\'s ruling', async () => {
  await expect(accept(offer([{ ...premium, cancel: ruling }, fee, claim]))).rejects.toThrow(/premium must/);
  await expect(accept(offer([{ ...premium, release: { fact: 'done', by: 'payer' } }, fee, claim]))).rejects.toThrow(/premium must/);
  await expect(accept(offer([fee, claim]))).rejects.toThrow(/premium/);
});

test('refusal: the plan has no arbiter\'s fee from the parties\' deposits; the payment is not shielded escrow', async () => {
  await expect(accept(offer([premium, claim]))).rejects.toThrow(/arbiter's fee/);
  await expect(accept(offer([premium, { ...fee, to: 'payer' }, claim]))).rejects.toThrow(/arbiter's fee/);
  await expect(accept(offer([premium, fee, claim], { mode: 'escrow' }))).rejects.toThrow(/shielded escrow/);
});

test('the coverage is deposited only after a premium of at least the quoted one and a deposit for the arbiter\'s fee', () => {
  const plan = { payer: 'payer', refund_all: { not: { fact: 'x', by: 'payer' } }, payouts: [premium, fee, claim] } as never;
  const o = { insuredRole: 'maker', premium: 750, currency: 'XTS' };
  const prem = (cap: number, currency = 'XTS'): CoverLine => ({ payout: 0, funder: 'maker', opening: { cap, currency } });
  const feeLine: CoverLine = { payout: 1, funder: 'maker', opening: null };
  expect(coverageState(plan, [], o)).toEqual({ ready: false });
  expect(coverageState(plan, [feeLine], o)).toEqual({ ready: false });
  expect(coverageState(plan, [prem(750)], o)).toEqual({ ready: false });
  expect(coverageState(plan, [prem(749), feeLine], o)).toMatchObject({ ready: false, reason: expect.stringMatching(/less than the quoted/) });
  expect(coverageState(plan, [prem(750, 'RUB'), feeLine], o)).toMatchObject({ ready: false, reason: expect.stringMatching(/premium/) });
  expect(coverageState(plan, [prem(750), { ...feeLine, funder: 'insurer' }], o)).toEqual({ ready: false });
  expect(coverageState(plan, [prem(750), { payout: 1, funder: 'payer', opening: null }], o)).toEqual({ ready: true, claim: 2 });
  expect(coverageState(plan, [prem(750), feeLine, { payout: 2, funder: 'insurer', opening: null }], o)).toEqual({ ready: false });
});
