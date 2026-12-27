import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, unseal, type Offer, type Did, type Json } from 'accord-core';
import { ChainNode, DEFAULT_PARAMS, shutdownZk } from '../../accord-chain/src/index.ts';
import { Insurer, coverageState, type CoverLine } from '../src/index.ts';

const dir = new URL('../.test-data/insurer/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const chainKeys = { v: generateKeyPair(), acc: generateKeyPair(), id: generateKeyPair() };
const t0 = Date.now();
const chainNode = new ChainNode({ dir: dir + 'chain', genesis: { v: 0, chain: 't', ledger: chainKeys.id.did, time: t0, accreditors: [chainKeys.acc.did],
  accreditations: [{ subject: chainKeys.v.did, roles: ['validator'], until: t0 + 86_400_000 }], params: DEFAULT_PARAMS }, keys: chainKeys.v, port: 0 });
const insured = generateKeyPair(), payer = generateKeyPair(), referee = generateKeyPair();
const ins = await Insurer.init(dir + 'ins', { tariff: { bp: 150, min: 500, max: 20_000, currency: 'XTS' }, max_coverage: 1_000_000, arbiters: [referee.did] });
await ins.node.connectChain({ url: chainNode.url, chain: 't' });
afterAll(async () => { ins.node.stopWatching(); chainNode.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const b = ins.behavior();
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
const offer = (payouts: unknown[], o: { key?: Did; referee?: Did; mode?: string } = {}): Offer => createOffer(payer, { profile: 'demo/v0', ttlMs: 60_000,
  roles: { payer: payer.did, maker: insured.did, referee: o.referee ?? referee.did, insurer: ins.did },
  terms: { payment: { mode: o.mode ?? 'chain-escrow', chain: payer.did, currency: 'XTS', refund_all: { not: { fact: 'x', by: 'payer' } },
    plan: { payer: 'payer', refund_all: { not: { fact: 'x', by: 'payer' } }, payouts }, keys: { insurer: o.key ?? qt.deal_key }, pay_to: { insurer: qt.pay_to } } as never } });
const acceptBy = (bh: typeof b) => (o: Offer) => bh.accept!(o, { roles: ['insurer'], myQuotes: [q as never] });
const accept = acceptBy(b);
const ruling = { fact: 'ruling', by: 'referee' };
const premium = { to: 'insurer', release: { any: [{ fact: 'done', by: 'payer' }, ruling] }, from_deposit: 'maker' };
const fee = { to: 'referee', release: ruling, cancel: { fact: 'done', by: 'payer' }, from_deposits: true };
const claim = { to: 'maker', amount_from: { fact: 'ruling', by: 'referee', field: 'indemnity' }, release: ruling, from_deposit: 'insurer' };

test('согласие: взнос из залога застрахованного, плата арбитру из залогов сторон, возмещение по решению доверенного арбитра', async () => {
  await accept(offer([premium, fee, claim]));
});

test('отказы: взнос не из залога застрахованного, возмещение не застрахованному, по слову застрахованного, чужой ключ', async () => {
  await expect(accept(offer([{ ...premium, from_deposit: 'payer' }, fee, claim]))).rejects.toThrow(/взнос/);
  await expect(accept(offer([premium, fee, { ...claim, to: 'payer' }]))).rejects.toThrow(/застрахованному/);
  await expect(accept(offer([premium, fee, { ...claim, release: { fact: 'lost', by: 'maker' } }]))).rejects.toThrow(/независимой/);
  await expect(accept(offer([premium, fee, claim], { key: generateKeyPair().did }))).rejects.toThrow(/ключ/);
});

test('отказ: арбитр не из списка доверенных; живой список доверенных (по подписке) тоже учитывается', async () => {
  const stranger = generateKeyPair().did;
  await expect(accept(offer([premium, fee, claim], { referee: stranger }))).rejects.toThrow(/доверенных/);
  await acceptBy(ins.behavior({}, { arbiters: [stranger] }))(offer([premium, fee, claim], { referee: stranger }));
});

test('отказ: сумму возмещения назначает не арбитр (факт застрахованного или плательщика)', async () => {
  await expect(accept(offer([premium, fee, { ...claim, amount_from: [{ fact: 'claim', by: 'maker', field: 'amount' }, claim.amount_from] }]))).rejects.toThrow(/сумму возмещения/);
});

test('отказ: взнос не обязателен — отменяется или не выплачивается при решении арбитра', async () => {
  await expect(accept(offer([{ ...premium, cancel: ruling }, fee, claim]))).rejects.toThrow(/взнос должен/);
  await expect(accept(offer([{ ...premium, release: { fact: 'done', by: 'payer' } }, fee, claim]))).rejects.toThrow(/взнос должен/);
  await expect(accept(offer([fee, claim]))).rejects.toThrow(/взнос/);
});

test('отказ: в плане нет платы арбитру из залогов сторон; оплата не закрытым эскроу', async () => {
  await expect(accept(offer([premium, claim]))).rejects.toThrow(/платы арбитру/);
  await expect(accept(offer([premium, { ...fee, to: 'payer' }, claim]))).rejects.toThrow(/платы арбитру/);
  await expect(accept(offer([premium, fee, claim], { mode: 'escrow' }))).rejects.toThrow(/закрытым эскроу/);
});

test('покрытие вносится только после взноса не меньше котировки и залога под плату арбитру', () => {
  const plan = { payer: 'payer', refund_all: { not: { fact: 'x', by: 'payer' } }, payouts: [premium, fee, claim] } as never;
  const o = { insuredRole: 'maker', premium: 750, currency: 'XTS' };
  const prem = (cap: number, currency = 'XTS'): CoverLine => ({ payout: 0, funder: 'maker', opening: { cap, currency } });
  const feeLine: CoverLine = { payout: 1, funder: 'maker', opening: null };
  expect(coverageState(plan, [], o)).toEqual({ ready: false });
  expect(coverageState(plan, [feeLine], o)).toEqual({ ready: false });
  expect(coverageState(plan, [prem(750)], o)).toEqual({ ready: false });
  expect(coverageState(plan, [prem(749), feeLine], o)).toMatchObject({ ready: false, reason: expect.stringMatching(/меньше котировки/) });
  expect(coverageState(plan, [prem(750, 'RUB'), feeLine], o)).toMatchObject({ ready: false, reason: expect.stringMatching(/взнос/) });
  expect(coverageState(plan, [prem(750), { ...feeLine, funder: 'insurer' }], o)).toEqual({ ready: false });
  expect(coverageState(plan, [prem(750), { payout: 1, funder: 'payer', opening: null }], o)).toEqual({ ready: true, claim: 2 });
  expect(coverageState(plan, [prem(750), feeLine, { payout: 2, funder: 'insurer', opening: null }], o)).toEqual({ ready: false });
});
