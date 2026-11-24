import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, unseal, type Offer, type Did, type Json } from 'aox-core';
import { ChainNode, DEFAULT_PARAMS, shutdownZk } from '../../aox-chain/src/index.ts';
import { Insurer } from '../src/index.ts';

const dir = new URL('../.test-data/insurer/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const chainKeys = { v: generateKeyPair(), acc: generateKeyPair(), id: generateKeyPair() };
const t0 = Date.now();
const chainNode = new ChainNode({ dir: dir + 'chain', genesis: { v: 0, chain: 't', ledger: chainKeys.id.did, time: t0, accreditors: [chainKeys.acc.did],
  accreditations: [{ subject: chainKeys.v.did, roles: ['validator'], until: t0 + 86_400_000 }], params: DEFAULT_PARAMS }, keys: chainKeys.v, port: 0 });
const ins = await Insurer.init(dir + 'ins', { tariff: { bp: 150, min: 500, max: 20_000, currency: 'XTS' }, max_coverage: 1_000_000 });
await ins.node.connectChain({ url: chainNode.url, chain: 't' });
afterAll(async () => { ins.node.stopWatching(); chainNode.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const b = ins.behavior();
const insured = generateKeyPair(), payer = generateKeyPair(), referee = generateKeyPair();
const quote = (amount: number) => b.quote!({ id: 'r'.repeat(22), from: payer.did, body: { coverage: { amount, currency: 'XTS' }, insured: insured.did } } as never);
const premiumOf = async (terms: Json) => ((await unseal((terms as { sealed: never }).sealed, payer)) as { premium: { amount: number } }).premium.amount;

test('взнос по тарифу: процент от покрытия в пределах min и max; больше лимита — отказ; условия — покупателю и застрахованному', async () => {
  expect(await premiumOf((await quote(100_000)).terms)).toBe(1500);
  expect(await premiumOf((await quote(10_000)).terms)).toBe(500);
  expect(await premiumOf((await quote(1_000_000)).terms)).toBe(15_000);
  const t = (await quote(10_000)).terms as { sealed: never };
  expect(await unseal(t.sealed, insured)).toBeTruthy();
  await expect(unseal(t.sealed, referee)).rejects.toThrow();
  await expect(quote(2_000_000)).rejects.toThrow(/покрытие больше/);
});

const q = await quote(50_000);
const qt = q.terms as { deal_key: Did; pay_to: unknown };
const offer = (payouts: unknown[], key: Did = qt.deal_key): Offer => createOffer(payer, { profile: 'demo/v0', ttlMs: 60_000,
  roles: { payer: payer.did, maker: insured.did, referee: referee.did, insurer: ins.did },
  terms: { payment: { mode: 'chain-escrow', chain: payer.did, currency: 'XTS', refund_all: { not: { fact: 'x', by: 'payer' } },
    plan: { payer: 'payer', refund_all: { not: { fact: 'x', by: 'payer' } }, payouts }, keys: { insurer: key }, pay_to: { insurer: qt.pay_to } } as never } });
const accept = (o: Offer) => b.accept!(o, { roles: ['insurer'], myQuotes: [q as never] });
const premium = { to: 'insurer', release: { fact: 'done', by: 'payer' }, from_deposit: 'maker' };
const claim = { to: 'maker', release: { fact: 'ruling', by: 'referee' }, from_deposit: 'insurer' };

test('согласие: взнос из залога застрахованного, возмещение застрахованному по решению независимой стороны', async () => {
  await accept(offer([premium, claim]));
});

test('отказы: взнос не из залога застрахованного, возмещение не застрахованному, по слову застрахованного, чужой ключ', async () => {
  await expect(accept(offer([{ ...premium, from_deposit: 'payer' }, claim]))).rejects.toThrow(/взнос/);
  await expect(accept(offer([premium, { ...claim, to: 'payer' }]))).rejects.toThrow(/застрахованному/);
  await expect(accept(offer([premium, { ...claim, release: { fact: 'lost', by: 'maker' } }]))).rejects.toThrow(/независимой/);
  await expect(accept(offer([premium, claim], generateKeyPair().did))).rejects.toThrow(/ключ/);
});
