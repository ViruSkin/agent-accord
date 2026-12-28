// How much tax comes back with a return (spec 12 §Tax back, ADR 0136).
import { expect, test } from 'bun:test';
import { taxBackDue, taxOf, taxTerms } from '../src/index.ts';

test('returned in parts, a purchase gives back exactly the tax withheld from it, and never more', () => {
  const rates = [{ kind: 'standard', bp: 2000 }, { kind: 'reduced', bp: 700 }], terms = taxTerms([{ kind: 'standard', share: 999 }, { kind: 'reduced', share: 1501 }]);
  const paid = { amount: 2500, terms }, withheld = taxOf(2500, rates, terms.parts).reduce((s, p) => s + p.tax, 0);
  const a = taxBackDue(rates, paid, {}, [{ kind: 'standard', share: 333 }])!;
  expect(a.due).toBe(66);
  const b = taxBackDue(rates, paid, a.returned, [{ kind: 'standard', share: 666 }, { kind: 'reduced', share: 1 }])!;
  const c = taxBackDue(rates, paid, b.returned, [{ kind: 'reduced', share: 1500 }])!;
  expect(a.due + b.due + c.due).toBe(withheld);
  expect(taxBackDue(rates, paid, c.returned, [{ kind: 'reduced', share: 1 }])).toBe(null);
  for (const share of [0, -5, 1.5]) expect(taxBackDue(rates, paid, {}, [{ kind: 'standard', share }])).toBe(null);
  expect(taxBackDue(rates, paid, {}, [{ kind: 'zero', share: 1 }])).toBe(null);
});
