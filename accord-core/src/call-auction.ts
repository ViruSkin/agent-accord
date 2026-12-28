// Call auction (spec 05 §Call auction, ADR 0092): buy and sell orders are sealed until the period closes, then all are
// revealed at once; all trades of the period are at one price, the one giving the largest volume. Whoever matches the
// orders sees them only after order entry closes; the result is signed, and every participant recomputes it.
import { hashId, canonicalBytes, canonicalString, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, utf8, toB64u, fromB64u } from './bytes.ts';

export const CALL_AUCTION_PROFILE = 'call-auction/v0';
const RESULT_CTX = 'accord/call-auction-result/v0\n';

export type Side = 'buy' | 'sell';
/** Order: side, quantity (integer > 0) and limit price per unit (integer ≥ 1, in minor units of the currency). */
export interface CallOrder { side: Side; qty: number; limit: number }
/** Order commitment — the participant submits it before closing; reveals the order and the salt afterwards. */
export const orderCommit = (o: { market: string; side: Side; qty: number; limit: number; salt: string }): HashId =>
  hashId({ market: o.market, side: o.side, qty: o.qty, limit: o.limit, salt: o.salt } as unknown as Json);

/** An order in the result: `order` and `salt` are null if the participant did not reveal it (then it does not take part). */
export interface RevealedOrder { deal: string; commit: string; order: CallOrder | null; salt: string | null }
/** Fill: buyer `buy` receives `qty` from seller `sell` at the result price. */
export interface Fill { buy: string; sell: string; qty: number }
export interface UnsignedCallResult { v: 0; market: string; organizer: Did; asset: string; currency: string; closed_at: string; orders: RevealedOrder[]; price: number | null; fills: Fill[] }
export interface CallResult extends UnsignedCallResult { sig: string }

const okOrder = (o: unknown): o is CallOrder => !!o && typeof o === 'object' && ((o as CallOrder).side === 'buy' || (o as CallOrder).side === 'sell')
  && Number.isSafeInteger((o as CallOrder).qty) && (o as CallOrder).qty > 0 && Number.isSafeInteger((o as CallOrder).limit) && (o as CallOrder).limit >= 1;

/** Orders that are revealed and match their commitment. */
export function validOrders(market: string, orders: RevealedOrder[]): (RevealedOrder & { order: CallOrder; salt: string })[] {
  return orders.filter((o): o is RevealedOrder & { order: CallOrder; salt: string } => okOrder(o.order) && typeof o.salt === 'string'
    && orderCommit({ market, ...o.order, salt: o.salt }) === o.commit);
}

/**
 * Price of the period. Candidates are the limit prices of the orders. Volume at price p is min(demand, supply): demand
 * — buys with a limit ≥ p, supply — sells with a limit ≤ p. The price with the largest volume is taken; among equals —
 * with the smallest imbalance |demand − supply|; if still equal — the highest when demand prevails, otherwise the
 * lowest.
 */
export function clearingPrice(orders: CallOrder[]): { price: number; volume: number } | null {
  const prices = [...new Set(orders.map(o => o.limit))].sort((a, b) => a - b);
  let best: { price: number; volume: number; imb: number; dem: number; sup: number }[] = [];
  for (const p of prices) {
    const dem = orders.filter(o => o.side === 'buy' && o.limit >= p).reduce((s, o) => s + o.qty, 0);
    const sup = orders.filter(o => o.side === 'sell' && o.limit <= p).reduce((s, o) => s + o.qty, 0);
    const volume = Math.min(dem, sup), imb = Math.abs(dem - sup);
    if (volume === 0) continue;
    const c = { price: p, volume, imb, dem, sup };
    if (!best.length || volume > best[0]!.volume || (volume === best[0]!.volume && imb < best[0]!.imb)) best = [c];
    else if (volume === best[0]!.volume && imb === best[0]!.imb) best.push(c);
  }
  if (!best.length) return null;
  const pick = best.every(c => c.dem > c.sup) ? best[best.length - 1]! : best[0]!;
  return { price: pick.price, volume: pick.volume };
}

/**
 * Allocation at the price: best limits first (buy — higher, sell — lower), equal limits — by commitment (it cannot be
 * chosen in advance: it contains a salt). The last order at the margin is filled partially. Pairs follow the order of
 * both queues.
 */
export function allocate(orders: (RevealedOrder & { order: CallOrder })[], price: number, volume: number): Fill[] {
  const queue = (side: Side) => orders.filter(o => o.order.side === side && (side === 'buy' ? o.order.limit >= price : o.order.limit <= price))
    .sort((a, b) => (side === 'buy' ? b.order.limit - a.order.limit : a.order.limit - b.order.limit) || (a.commit < b.commit ? -1 : a.commit > b.commit ? 1 : 0))
    .map(o => ({ deal: o.deal, left: o.order.qty }));
  const take = (q: { deal: string; left: number }[]) => { let rest = volume; for (const x of q) { x.left = Math.min(x.left, rest); rest -= x.left; } return q.filter(x => x.left > 0); };
  const B = take(queue('buy')), S = take(queue('sell')), fills: Fill[] = [];
  let i = 0, j = 0;
  while (i < B.length && j < S.length) {
    const q = Math.min(B[i]!.left, S[j]!.left);
    fills.push({ buy: B[i]!.deal, sell: S[j]!.deal, qty: q });
    B[i]!.left -= q; S[j]!.left -= q;
    if (!B[i]!.left) i++;
    if (!S[j]!.left) j++;
  }
  return fills;
}

/** Recompute the price and fills from the revealed orders — both the venue and every participant compute it this way. */
export function clearCall(market: string, orders: RevealedOrder[]): { price: number | null; fills: Fill[] } {
  const ok = validOrders(market, orders);
  const c = clearingPrice(ok.map(o => o.order));
  return c ? { price: c.price, fills: allocate(ok, c.price, c.volume) } : { price: null, fills: [] };
}

/** Compared by canonical form: the order of the fields changes on the way. */
const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
const resultBytes = (r: UnsignedCallResult) => concat(utf8(RESULT_CTX), canonicalBytes(r as unknown as Json));

export function signCallResult(keys: KeyPair, o: { market: string; asset: string; currency: string; orders: RevealedOrder[]; now?: Date }): CallResult {
  const orders = [...o.orders].sort((a, b) => (a.commit < b.commit ? -1 : a.commit > b.commit ? 1 : 0));
  const { price, fills } = clearCall(o.market, orders);
  const u: UnsignedCallResult = { v: 0, market: o.market, organizer: keys.did, asset: o.asset, currency: o.currency, closed_at: (o.now ?? new Date()).toISOString(), orders, price, fills };
  return { ...u, sig: toB64u(signBytes(keys, resultBytes(u))) };
}

/** Verification of the result by a participant: the venue's signature, recomputed price and fills, own order in the result as it was submitted. */
export function verifyCallResult(raw: unknown, o: { organizer: Did; market: string; mine?: { deal: string; commit: string; order: CallOrder } }):
  { ok: true; result: CallResult; mine: { qty: number; fills: Fill[] } | null } | { ok: false; errors: string[] } {
  const r = raw as CallResult, e: string[] = [];
  if (!r || typeof r !== 'object' || r.v !== 0 || !Array.isArray(r.orders) || !Array.isArray(r.fills) || typeof r.sig !== 'string') return { ok: false, errors: ['result: wrong format'] };
  if (r.organizer !== o.organizer || !isDid(r.organizer)) e.push('the result is signed by another venue');
  if (r.market !== o.market) e.push('the result is for another period');
  const { sig, ...u } = r;
  let ok = false;
  try { ok = verifyBytes(r.organizer, fromB64u(sig), resultBytes(u), { at: r.closed_at }); } catch { ok = false; }
  if (!e.length && !ok) e.push('the result signature does not match');
  const again = clearCall(r.market, r.orders);
  if (again.price !== r.price || !same(again.fills, r.fills)) e.push('the price or the fills do not match the revealed orders');
  let mine: { qty: number; fills: Fill[] } | null = null;
  if (o.mine) {
    const m = r.orders.find(x => x.deal === o.mine!.deal);
    if (!m || m.commit !== o.mine.commit) e.push('my order is missing from the result');
    else if (!same(m.order, o.mine.order)) e.push('my order in the result is not the one I revealed');
    const f = r.fills.filter(x => x.buy === o.mine!.deal || x.sell === o.mine!.deal);
    mine = { qty: f.reduce((s, x) => s + x.qty, 0), fills: f };
  }
  return e.length ? { ok: false, errors: e } : { ok: true, result: r, mine };
}
