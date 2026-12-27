// Сведение заявок по расписанию (spec 05 §Сведение заявок, ADR 0092): заявки на покупку и продажу запечатаны до
// закрытия периода, потом раскрываются все сразу; все сделки периода — по одной цене, которая даёт наибольший объём.
// Кто сводит, видит заявки только после закрытия приёма; итог подписан, и каждый участник пересчитывает его сам.
import { hashId, canonicalBytes, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, utf8, toB64u, fromB64u } from './bytes.ts';

export const CALL_AUCTION_PROFILE = 'call-auction/v0';
const RESULT_CTX = 'accord/call-auction-result/v0\n';

export type Side = 'buy' | 'sell';
/** Заявка: сторона, количество (целое > 0) и предельная цена за единицу (целое ≥ 1, в минимальных единицах валюты). */
export interface CallOrder { side: Side; qty: number; limit: number }
/** Отпечаток заявки — его участник отдаёт до закрытия; раскрывает заявку и соль после. */
export const orderCommit = (o: { market: string; side: Side; qty: number; limit: number; salt: string }): HashId =>
  hashId({ market: o.market, side: o.side, qty: o.qty, limit: o.limit, salt: o.salt } as unknown as Json);

/** Заявка в итоге: `order` и `salt` — null, если участник не раскрыл (тогда она не участвует). */
export interface RevealedOrder { deal: string; commit: string; order: CallOrder | null; salt: string | null }
/** Исполнение: покупатель `buy` получает `qty` от продавца `sell` по цене итога. */
export interface Fill { buy: string; sell: string; qty: number }
export interface UnsignedCallResult { v: 0; market: string; organizer: Did; asset: string; currency: string; closed_at: string; orders: RevealedOrder[]; price: number | null; fills: Fill[] }
export interface CallResult extends UnsignedCallResult { sig: string }

const okOrder = (o: unknown): o is CallOrder => !!o && typeof o === 'object' && ((o as CallOrder).side === 'buy' || (o as CallOrder).side === 'sell')
  && Number.isSafeInteger((o as CallOrder).qty) && (o as CallOrder).qty > 0 && Number.isSafeInteger((o as CallOrder).limit) && (o as CallOrder).limit >= 1;

/** Раскрытые и сошедшиеся с отпечатком заявки. */
export function validOrders(market: string, orders: RevealedOrder[]): (RevealedOrder & { order: CallOrder; salt: string })[] {
  return orders.filter((o): o is RevealedOrder & { order: CallOrder; salt: string } => okOrder(o.order) && typeof o.salt === 'string'
    && orderCommit({ market, ...o.order, salt: o.salt }) === o.commit);
}

/**
 * Цена периода. Кандидаты — предельные цены заявок. Объём при цене p — min(спрос, предложение): спрос — покупки с
 * пределом ≥ p, предложение — продажи с пределом ≤ p. Берётся цена с наибольшим объёмом; из равных — с наименьшим
 * перекосом |спрос − предложение|; из равных и тут — при перевесе спроса наибольшая, иначе наименьшая.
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
 * Распределение по цене: сначала лучшие пределы (покупка — выше, продажа — ниже), равные пределы — по отпечатку
 * (его не выбрать заранее: в нём соль). Последняя заявка на границе исполняется частично. Пары — по порядку обеих
 * очередей.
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

/** Пересчитать цену и исполнения по раскрытым заявкам — так считает и площадка, и каждый участник. */
export function clearCall(market: string, orders: RevealedOrder[]): { price: number | null; fills: Fill[] } {
  const ok = validOrders(market, orders);
  const c = clearingPrice(ok.map(o => o.order));
  return c ? { price: c.price, fills: allocate(ok, c.price, c.volume) } : { price: null, fills: [] };
}

const resultBytes = (r: UnsignedCallResult) => concat(utf8(RESULT_CTX), canonicalBytes(r as unknown as Json));

export function signCallResult(keys: KeyPair, o: { market: string; asset: string; currency: string; orders: RevealedOrder[]; now?: Date }): CallResult {
  const orders = [...o.orders].sort((a, b) => (a.commit < b.commit ? -1 : a.commit > b.commit ? 1 : 0));
  const { price, fills } = clearCall(o.market, orders);
  const u: UnsignedCallResult = { v: 0, market: o.market, organizer: keys.did, asset: o.asset, currency: o.currency, closed_at: (o.now ?? new Date()).toISOString(), orders, price, fills };
  return { ...u, sig: toB64u(signBytes(keys, resultBytes(u))) };
}

/** Проверка итога участником: подпись площадки, пересчёт цены и исполнений, своя заявка в итоге как была отдана. */
export function verifyCallResult(raw: unknown, o: { organizer: Did; market: string; mine?: { deal: string; commit: string; order: CallOrder } }):
  { ok: true; result: CallResult; mine: { qty: number; fills: Fill[] } | null } | { ok: false; errors: string[] } {
  const r = raw as CallResult, e: string[] = [];
  if (!r || typeof r !== 'object' || r.v !== 0 || !Array.isArray(r.orders) || !Array.isArray(r.fills) || typeof r.sig !== 'string') return { ok: false, errors: ['итог: не тот формат'] };
  if (r.organizer !== o.organizer || !isDid(r.organizer)) e.push('итог подписан не той площадкой');
  if (r.market !== o.market) e.push('итог другого периода');
  const { sig, ...u } = r;
  let ok = false;
  try { ok = verifyBytes(r.organizer, fromB64u(sig), resultBytes(u), { at: r.closed_at }); } catch { ok = false; }
  if (!e.length && !ok) e.push('подпись итога не сходится');
  const again = clearCall(r.market, r.orders);
  if (again.price !== r.price || JSON.stringify(again.fills) !== JSON.stringify(r.fills)) e.push('цена или исполнения не сходятся с раскрытыми заявками');
  let mine: { qty: number; fills: Fill[] } | null = null;
  if (o.mine) {
    const m = r.orders.find(x => x.deal === o.mine!.deal);
    if (!m || m.commit !== o.mine.commit) e.push('моей заявки нет в итоге');
    else if (JSON.stringify(m.order) !== JSON.stringify(o.mine.order)) e.push('моя заявка в итоге не такая, как я раскрыл');
    const f = r.fills.filter(x => x.buy === o.mine!.deal || x.sell === o.mine!.deal);
    mine = { qty: f.reduce((s, x) => s + x.qty, 0), fills: f };
  }
  return e.length ? { ok: false, errors: e } : { ok: true, result: r, mine };
}
