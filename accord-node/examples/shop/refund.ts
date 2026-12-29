// What comes back for a part of a purchase (commerce/return/v1, ADR 0137): which goods can still be returned and how much money goes back for them.
import { AccordError } from 'accord-core';
import { taxOf, type TaxPaid, type TaxParts } from '../../../accord-chain/src/index.ts';
import type { GoodsPart, Money } from '../commerce.ts';

export interface ReturnItem { sku: string; quantity: number }
/** What comes back, to the buyer: the goods, the sum and, if the purchase was taxed, its parts by kinds — the buyer signs them (ADR 0136). */
export type Refund = Money & { items: ReturnItem[]; tax?: { payout: number; parts: TaxParts };
  /** An exchange (ADR 0159): what is given instead, item by item; the sum is then only a pledge. */ swap?: SwapItem[] };
export interface SwapItem extends ReturnItem { title: string }
interface Line { sku: string; title: string; sale_unit: string; quantity: number; unit_price: Money; total: Money; tax?: string }

const left = (l: Line, before: Refund[]) => l.quantity - before.reduce((s, r) => s + (r.items.find(i => i.sku === l.sku)?.quantity ?? 0), 0);

/**
 * got — what the shop has received for the purchase; before — the returns that are done or under way; wanted — what to return, without it — everything left.
 * The buyer gets the price of the goods. If the shop received less than the price (a ruling, a settlement), the shortage is divided among the goods; for goods
 * by weight a smaller sum is usual, so it is first taken to be theirs. All returns together are never more than what was received.
 */
export function refundOf(goods: GoodsPart, got: number, before: Refund[], wanted: unknown, paid: { payout: number; tax: TaxPaid } | null): Refund {
  const all = goods.items as unknown as Line[], lines = all.filter(l => l.sale_unit !== 'weight');
  if (wanted !== undefined && (!Array.isArray(wanted) || !wanted.length)) throw new AccordError('bad_request', 'items: [{ sku, quantity }]');
  if (!lines.length) throw new AccordError('not_offered', 'goods sold by weight cannot be returned');
  const items = (wanted as ReturnItem[] | undefined)?.map(i => ({ sku: i?.sku, quantity: i?.quantity })) ?? lines.map(l => ({ sku: l.sku, quantity: left(l, before) })).filter(i => i.quantity > 0);
  if (!items.length) throw new AccordError('conflict', 'everything from this purchase has already been returned');
  if (new Set(items.map(i => i.sku)).size !== items.length) throw new AccordError('bad_request', 'the same goods are listed twice: state one quantity');
  const back = items.map(i => {
    const l = all.find(x => x.sku === i.sku);
    if (!l) throw new AccordError('not_found', `${String(i.sku)} is not in this purchase`);
    if (l.sale_unit === 'weight') throw new AccordError('not_offered', `"${l.title}": goods sold by weight cannot be returned`);
    if (!Number.isSafeInteger(i.quantity) || i.quantity <= 0) throw new AccordError('bad_request', 'quantity: integer > 0');
    if (i.quantity > left(l, before)) throw new AccordError('conflict', `"${l.title}": ${left(l, before)} left to return, the rest has already been arranged`);
    return { kind: l.tax, value: l.unit_price.amount * i.quantity };
  });
  const price = lines.reduce((s, l) => s + l.total.amount, 0), most = Math.min(price, got), value = back.reduce((s, b) => s + b.value, 0);
  const priceOf = (r: Refund) => r.items.reduce((s, i) => s + lines.find(l => l.sku === i.sku)!.unit_price.amount * i.quantity, 0);
  // counted from the beginning, not for each return: rounding does not add up
  const upTo = before.reduce((s, r) => s + priceOf(r), 0) + value;
  const amount = (price ? Number(BigInt(most) * BigInt(upTo) / BigInt(price)) : 0) - before.reduce((s, r) => s + r.amount, 0);
  if (amount <= 0) throw new AccordError('not_offered', 'nothing was paid for these goods');
  const refund: Refund = { amount, currency: goods.goods_total.currency, items };
  if (paid) refund.tax = { payout: paid.payout, parts: taxParts(paid.tax, before, back, amount) };
  return refund;
}

/** The sum by kinds of tax: by the goods, but no more of a kind than was taxed as this kind — the rest goes to the other kinds. */
function taxParts(paid: TaxPaid, before: Refund[], back: { kind: string | undefined; value: number }[], amount: number): TaxParts {
  const room = new Map<string, number>(), parts = new Map<string, number>();
  for (const p of taxOf(paid.amount, paid.table.find(r => r.currency === paid.currency)!.rates, paid.terms.parts)) room.set(p.kind, (room.get(p.kind) ?? 0) + p.amount);
  for (const r of before) for (const p of r.tax?.parts ?? []) room.set(p.kind, (room.get(p.kind) ?? 0) - p.share);
  const take = (kind: string, sum: number) => {
    const n = Math.min(sum, Math.max(0, room.get(kind) ?? 0));
    if (n > 0) { room.set(kind, room.get(kind)! - n); parts.set(kind, (parts.get(kind) ?? 0) + n); }
    return sum - n;
  };
  const value = back.reduce((s, b) => s + b.value, 0);
  let seen = 0, given = 0, rest = 0;
  for (const b of back) {
    seen += b.value;
    const to = Number(BigInt(amount) * BigInt(seen) / BigInt(value));
    rest += take(b.kind ?? '', to - given); given = to;
  }
  for (const kind of [...room.keys()]) rest = take(kind, rest);
  return [...parts].map(([kind, share]) => ({ kind, share }));
}

/** The purchase as it is after an exchange: the other goods at the same price stand in the place of the ones given back. */
export function swapped(goods: GoodsPart, r: Refund): GoodsPart {
  const lines = structuredClone(goods.items) as unknown as Line[], sum = (l: Line) => { l.total = { ...l.total, amount: l.unit_price.amount * l.quantity }; };
  r.items.forEach((i, k) => {
    const to = r.swap![k]!, from = lines.find(l => l.sku === i.sku)!, known = lines.find(l => l.sku === to.sku);
    from.quantity -= i.quantity; sum(from);
    if (known) { known.quantity += to.quantity; sum(known); } else { const l = { ...from, sku: to.sku, title: to.title, quantity: to.quantity }; sum(l); lines.push(l); }
  });
  return { ...goods, items: lines as unknown as GoodsPart['items'] };
}
