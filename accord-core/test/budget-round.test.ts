import { expect, test } from 'bun:test';
import { budgetRound, type PurseBudget } from '../src/index.ts';
const b = (x: Partial<PurseBudget>): PurseBudget => ({ parent: 'p', pay_to: {}, amount: { amount: 1, currency: 'THB' }, from: '2027-01-31T09:00:00.000Z', period: 'month', rule: 'r', ...x }), t = (s: string) => Date.parse(s);
test('periods of a budget: short months, the end, once', () => {
  expect(budgetRound(b({}), t('2027-01-30T00:00:00Z'))).toMatchObject({ k: -1, next: t('2027-01-31T09:00:00Z') });
  expect(budgetRound(b({}), t('2027-02-28T08:59:59Z'))).toMatchObject({ k: 0, next: t('2027-02-28T09:00:00Z') });
  expect(budgetRound(b({}), t('2027-02-28T09:00:00Z'))).toMatchObject({ k: 1, next: t('2027-03-31T09:00:00Z') });
  expect(budgetRound(b({}), t('2028-01-31T09:00:00Z')).k).toBe(12);
  expect(budgetRound(b({ ends: '2027-02-10T00:00:00Z' }), t('2027-02-01T00:00:00Z'))).toMatchObject({ k: 0, next: t('2027-02-10T00:00:00Z') });
  expect(budgetRound(b({ ends: '2027-02-10T00:00:00Z' }), t('2027-02-10T00:00:00Z'))).toMatchObject({ ended: true, next: null });
  expect(budgetRound(b({ period: null, ends: '2027-02-10T00:00:00Z' }), t('2027-02-05T00:00:00Z'))).toMatchObject({ k: 0, next: t('2027-02-10T00:00:00Z') });
});
