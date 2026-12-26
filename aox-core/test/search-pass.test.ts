import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signSearchPass, verifySearchPass, pricingErrors } from '../src/index.ts';

describe('пропуск на поиск', () => {
  const ix = generateKeyPair(), holder = generateKeyPair();
  const from = new Date(Date.now() - 1000).toISOString(), until = new Date(Date.now() + 60_000).toISOString();
  const p = signSearchPass(ix, { holder: holder.did, plan: 'month', from, until, searches: 10 });
  test('подпись индексатора, ключ владельца, срок', () => {
    expect(verifySearchPass(p, { issuer: ix.did, holder: holder.did, now: new Date() }).ok).toBe(true);
    expect(verifySearchPass(p, { holder: generateKeyPair().did }).ok).toBe(false);
    expect(verifySearchPass(p, { now: new Date(Date.parse(until) + 1) }).ok).toBe(false);
    expect(verifySearchPass({ ...p, searches: 1000 }).ok).toBe(false);
    expect(verifySearchPass({ ...p, extra: 1 }).ok).toBe(false);
  });
  test('тарифы проверяются', () => {
    expect(pricingErrors({ free_per_hour: null, plans: [{ id: 'm', title: 'M', period_ms: 1, price: { amount: 1, currency: 'RUB' }, searches: null }] })).toEqual([]);
    expect(pricingErrors({ free_per_hour: -1, plans: [{ id: 'm', title: 'M', period_ms: 0, price: { amount: 1, currency: 'rub' }, searches: 0 }] }).length).toBe(4);
  });
});
