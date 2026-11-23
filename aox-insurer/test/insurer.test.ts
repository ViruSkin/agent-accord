import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, type Offer } from 'aox-core';
import { Insurer } from '../src/index.ts';

const dir = new URL('../.test-data/insurer/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const ins = await Insurer.init(dir, { tariff: { bp: 150, min: 500, max: 20_000, currency: 'XTS' }, max_coverage: 1_000_000 });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const b = ins.behavior();
const insured = generateKeyPair(), payer = generateKeyPair(), referee = generateKeyPair();

test('взнос по тарифу: процент от покрытия в пределах min и max; больше лимита — отказ', async () => {
  const q = (amount: number) => b.quote!({ id: 'r', body: { coverage: { amount, currency: 'XTS' }, insured: insured.did } } as never);
  expect(((await q(100_000)).terms as { premium: { amount: number } }).premium.amount).toBe(1500);
  expect(((await q(10_000)).terms as { premium: { amount: number } }).premium.amount).toBe(500);
  expect(((await q(1_000_000)).terms as { premium: { amount: number } }).premium.amount).toBe(15_000);
  await expect(q(2_000_000)).rejects.toThrow(/покрытие больше/);
});

const qt = { coverage: { amount: 50_000, currency: 'XTS' }, premium: { amount: 750, currency: 'XTS' }, insured: insured.did };
const offer = (payouts: unknown[]): Offer => createOffer(payer, { profile: 'demo/v0', ttlMs: 60_000,
  roles: { payer: payer.did, maker: insured.did, referee: referee.did, insurer: ins.did },
  terms: { payment: { mode: 'escrow', ledger: payer.did, payer: 'payer', currency: 'XTS', refund_all: { not: { fact: 'x', by: 'payer' } }, payouts } as never } });
const accept = (o: Offer) => b.accept!(o, { roles: ['insurer'], myQuotes: [{ terms: qt } as never] });
const premium = { to: 'insurer', cap: 750, release: { fact: 'done', by: 'payer' }, from_deposit: 'maker' };

test('согласие: возмещение застрахованному по решению независимой стороны', async () => {
  await accept(offer([premium, { to: 'maker', cap: 50_000, release: { fact: 'ruling', by: 'referee' }, from_deposit: 'insurer' }]));
});

test('отказы: не тот взнос, не то покрытие, возмещение не застрахованному, по слову застрахованного', async () => {
  const claim = { to: 'maker', cap: 50_000, release: { fact: 'ruling', by: 'referee' }, from_deposit: 'insurer' };
  await expect(accept(offer([{ ...premium, cap: 1 }, claim]))).rejects.toThrow(/взнос/);
  await expect(accept(offer([premium, { ...claim, cap: 60_000 }]))).rejects.toThrow(/покрытие/);
  await expect(accept(offer([premium, { ...claim, to: 'payer' }]))).rejects.toThrow(/застрахованному/);
  await expect(accept(offer([premium, { ...claim, release: { fact: 'lost', by: 'maker' } }]))).rejects.toThrow(/независимой/);
});
