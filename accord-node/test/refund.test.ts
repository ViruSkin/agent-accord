// What comes back for a part of a purchase (commerce/return/v1, ADR 0137).
import { describe, expect, test } from 'bun:test';
import { taxBackDue, taxOf, taxTerms, type ByKind, type TaxPaid } from '../../accord-chain/src/index.ts';
import type { GoodsPart } from '../examples/commerce.ts';
import { refundOf, type Refund } from '../examples/shop/refund.ts';

const m = (amount: number) => ({ amount, currency: 'THB' });
const line = (sku: string, quantity: number, price: number, tax: string, unit = 'piece', max = 0) => ({ sku, title: sku, sale_unit: unit, quantity, unit_price: m(price), total: m(unit === 'weight' ? price : price * quantity), max_total: m(max || price * quantity), tax });
const order = (...items: ReturnType<typeof line>[]) => ({ items, goods_total: m(items.reduce((s, i) => s + i.total.amount, 0)), goods_max_total: m(items.reduce((s, i) => s + i.max_total.amount, 0)) }) as unknown as GoodsPart;
const rates = [{ kind: 'standard', bp: 2000 }, { kind: 'reduced', bp: 700 }];
const paid = (goods: GoodsPart, amount: number): { payout: number; tax: TaxPaid } => {
  const by = new Map<string, number>();
  for (const i of goods.items as unknown as { tax: string; max_total: { amount: number } }[]) by.set(i.tax, (by.get(i.tax) ?? 0) + i.max_total.amount);
  return { payout: 0, tax: { escrow: 'x', line: 0, amount, currency: 'THB', terms: taxTerms([...by].map(([kind, share]) => ({ kind, share }))), table: [{ currency: 'THB', rates, owner: '', key_cm: '', treasury: 'did:x' as never }] } };
};
const sum = (r: Refund) => r.tax!.parts.reduce((s, p) => s + p.share, 0);

describe('return of a part of a purchase', () => {
  const goods = order(line('lamp', 3, 333, 'standard'), line('bread', 5, 101, 'reduced'));   // 999 + 505
  test('only what was named, for its price; not more than was bought', () => {
    const one = refundOf(goods, 1504, [], [{ sku: 'lamp', quantity: 1 }], paid(goods, 1504));
    expect(one).toEqual({ ...m(333), items: [{ sku: 'lamp', quantity: 1 }], tax: { payout: 0, parts: [{ kind: 'standard', share: 333 }] } });
    expect(refundOf(goods, 1504, [one], undefined, null)).toEqual({ ...m(1171), items: [{ sku: 'lamp', quantity: 2 }, { sku: 'bread', quantity: 5 }] });
    expect(() => refundOf(goods, 1504, [one], [{ sku: 'lamp', quantity: 3 }], null)).toThrow('2 left to return');
    expect(() => refundOf(goods, 1504, [refundOf(goods, 1504, [], undefined, null)], undefined, null)).toThrow('already been returned');
    for (const bad of [[], 'lamp', [{ sku: 'lamp', quantity: 0 }], [{ sku: 'lamp', quantity: -1 }], [{ sku: 'lamp', quantity: 0.5 }], [{ sku: 'lamp', quantity: 1 }, { sku: 'lamp', quantity: 1 }], [{ sku: 'hat', quantity: 1 }], [null]]) expect(() => refundOf(goods, 1504, [], bad, null)).toThrow();
  });
  test('one by one, after a ruling for less than the price: together exactly what was received, and exactly the tax that was withheld', () => {
    const got = 1000, p = paid(goods, got), before: Refund[] = [];
    let returned: ByKind = {}, tax = 0;
    for (const sku of ['bread', 'lamp', 'bread', 'bread', 'lamp', 'bread', 'lamp', 'bread']) {
      const r = refundOf(goods, got, before, [{ sku, quantity: 1 }], p), due = taxBackDue(rates, p.tax, returned, r.tax!.parts)!;
      expect(sum(r)).toBe(r.amount); expect(due).not.toBe(null);
      before.push(r); returned = due.returned; tax += due.due;
    }
    expect(before.reduce((s, r) => s + r.amount, 0)).toBe(got);
    expect(tax).toBe(taxOf(got, rates, p.tax.terms.parts).reduce((s, x) => s + x.tax, 0));
  });
  test('next to goods by weight: the price is returned in full although less was weighed, the goods by weight are not returned', () => {
    const mixed = order(line('lamp', 1, 1000, 'standard'), line('cheese', 500, 1000, 'reduced', 'weight', 1100)), p = paid(mixed, 1950);
    expect(() => refundOf(mixed, 1950, [], [{ sku: 'cheese', quantity: 500 }], p)).toThrow('by weight');
    const r = refundOf(mixed, 1950, [], undefined, p);
    expect(r.amount).toBe(1000); expect(sum(r)).toBe(1000);
    expect(taxBackDue(rates, p.tax, {}, r.tax!.parts)).not.toBe(null);          // no more of a kind than was taxed as it
  });
});
