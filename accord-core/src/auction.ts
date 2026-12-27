// Торги (ADR 0084, профиль auction/v0): закрытые ставки с отпечатком, задаток участия в сделке с организатором и
// арбитром, раскрытие фактом в сети после закрытия, подписанный итог со всеми ставками. Ядро не знает, что продают:
// лот — строка организатора, продажа победителю — обычная сделка сферы по цене из итога.
import { canonicalBytes, hashId, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type KeyPair, type Did } from './identity.ts';
import { toB64u, fromB64u, utf8, concat } from './bytes.ts';

export const AUCTION_PROFILE = 'auction/v0';
/** Лот торгов: что (строка организатора), валюта, минимальная цена, задаток участия, закрытие ставок, окно раскрытия, срок выкупа. */
/**
 * Лот. Обычные торги — выигрывает наибольшая ставка не ниже min_price. Обратные (reverse, ADR 0084) — наименьшая в
 * пределах [min_price, max_price]: так заказчик выбирает исполнителя по цене. about — что разыгрывается (описание от
 * организатора: участник видит его в котировке лота). reserve — сколько следующих по порядку ставок держать в резерве: их
 * задаток ждёт, пока победитель не выкупит, а если выкуп сорвался — лот предлагают следующему по его же ставке (ADR 0084).
 */
export interface AuctionLot { lot: string; currency: string; min_price: number; deposit: number; closes_at: string; reveal_ms: number; pay_ms: number; reverse?: true; max_price?: number; reserve?: number; about?: Json }
/** Правило победителя из лота. */
export type AuctionRule = { min_price: number; reverse?: true; max_price?: number };
export const ruleOf = (l: AuctionRule): AuctionRule => ({ min_price: l.min_price, ...(l.reverse ? { reverse: true as const, max_price: l.max_price! } : {}) });
/** Ставка допустима по правилу лота. */
export const bidFits = (r: AuctionRule, amount: number) => Number.isSafeInteger(amount) && amount >= r.min_price && (!r.reverse || amount <= r.max_price!);

/** Отпечаток ставки: лот, сумма, случайная соль. Пока соль у участника, ставку не узнать. */
export const bidCommit = (o: { lot: string; amount: number; salt: string }): HashId => hashId({ lot: o.lot, amount: o.amount, salt: o.salt } as unknown as Json);

/**
 * План сделки участника (payer — bidder): задаток организатору и плата арбитру из залогов. reveal_ms — срок раскрытия
 * от блокировки (участник считает его так, чтобы он пришёлся на закрытие + окно раскрытия). Задаток:
 * - организатору: не раскрыл к сроку; или выиграл, к сроку выкупа нет «settled» и спора; или решение арбитра;
 * - назад: «lost»; «settled» (выкупил); к сроку выкупа нет «won», ставка раскрыта.
 */
export function bidPlan(o: { reveal_ms: number; pay_ms: number; reserve?: number }) {
  const revealed = { fact: 'reveal', by: 'bidder' }, won = { fact: 'won', by: 'organizer' }, lost = { fact: 'lost', by: 'organizer' }, settled = { fact: 'settled', by: 'organizer' };
  // выкуп начат (победитель заблокировал цену за вычетом задатка) — задаток ждёт исхода выкупа; выкуп состоялся — задаток
  // зачтён в цену и уходит организатору; выкуп сорвался — settled, задаток назад
  const bought = { fact: 'bought', by: 'organizer' }, credited = { fact: 'credited', by: 'organizer' };
  const disputed = { any: [{ fact: 'disputed', by: 'bidder' }, { fact: 'disputed', by: 'organizer' }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  // резерв: задаток ждёт до последнего срока выкупа (каждое следующее предложение — ещё pay_ms); выкуп по предложению —
  // добровольный: не выкупил — задаток назад, выкупил — зачтён в цену, как у победителя
  const reserved = { fact: 'reserve', by: 'organizer' };
  const R = { deadline: { ms: o.reveal_ms } }, P = { deadline: { ms: o.reveal_ms + o.pay_ms } }, L = { deadline: { ms: o.reveal_ms + ((o.reserve ?? 0) + 1) * o.pay_ms } };
  const unrevealed = { all: [R, { not: revealed }, { not: disputed }] };
  const keep = { any: [{ all: [won, P, { not: reserved }, { not: settled }, { not: bought }, { not: disputed }] }, { all: [won, credited, { not: settled }, { not: disputed }] }] };
  const back = { any: [{ all: [lost, { not: disputed }] }, { all: [settled, { not: disputed }] }, { all: [P, { not: won }, { not: reserved }, revealed, { not: disputed }] },
    { all: [L, reserved, { not: bought }, { not: credited }, { not: disputed }] }] };
  return {
    payer: 'bidder',
    payouts: [
      { to: 'organizer', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }], release: { any: [unrevealed, keep, ruling] }, cancel: back },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, { any: [unrevealed, keep, back] }] } },
    ],
    refund_all: { fact: 'refund', by: 'organizer' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  };
}

/** Ставка в итоге: сделка участника, отпечаток и раскрытие (null — не раскрыта или не сходится). */
export interface AuctionBid { deal: string; commit: string; amount: number | null; salt: string | null }
export interface UnsignedAuctionResult { v: 0; lot: string; organizer: Did; closed_at: string; min_price: number; reverse?: true; max_price?: number; reserve?: number; bids: AuctionBid[]; winner: string | null; price: number | null }
export interface AuctionResult extends UnsignedAuctionResult { sig: string }
const RESULT_TAG = utf8('accord/auction-result/v0\n');
const resultBytes = (u: UnsignedAuctionResult) => concat(RESULT_TAG, canonicalBytes(u as unknown as Json));

/** Порядок ставок: раскрытые и допустимые, лучшая первой (наибольшая, у обратных — наименьшая); при равенстве — меньший отпечаток. */
export function auctionOrder(bids: AuctionBid[], rule: AuctionRule): AuctionBid[] {
  const dir = rule.reverse ? 1 : -1;
  return bids.filter(b => b.amount !== null && bidFits(rule, b.amount)).sort((a, b) => dir * (a.amount! - b.amount!) || (a.commit < b.commit ? -1 : 1));
}
/** Победитель — первая ставка по порядку. Цена — его ставка. */
export function auctionWinner(bids: AuctionBid[], rule: AuctionRule): { winner: string | null; price: number | null } {
  const ok = auctionOrder(bids, rule);
  return ok.length ? { winner: ok[0]!.deal, price: ok[0]!.amount } : { winner: null, price: null };
}
/** Какую отметку итога должна получить ставка: первая по порядку — won, следующие reserve штук — reserve, прочие — lost. */
export function expectedMark(r: UnsignedAuctionResult, deal: string): { event: 'won' | 'reserve' | 'lost'; rank: number } {
  const rank = auctionOrder(r.bids, ruleOf(r)).findIndex(b => b.deal === deal);
  return { event: rank === 0 ? 'won' : rank > 0 && rank <= (r.reserve ?? 0) ? 'reserve' : 'lost', rank };
}
/** Предложение резерву: перед ним по порядку ровно те, у кого выкуп сорвался (after), и он следующий. */
export function reserveOfferErrors(r: UnsignedAuctionResult, deal: string, after: unknown): string[] {
  const order = auctionOrder(r.bids, ruleOf(r)).map(b => b.deal), rank = order.indexOf(deal);
  if (rank < 1 || rank > (r.reserve ?? 0)) return ['ставка не в резерве по итогу'];
  if (!Array.isArray(after) || after.join(',') !== order.slice(0, rank).join(',')) return ['предложение не по порядку итога: перед ставкой не те'];
  return [];
}
/** Итог: раскрытия сверены с отпечатками, победитель посчитан по правилу; подпись организатора. */
export function signAuctionResult(keys: KeyPair, o: AuctionRule & { lot: string; bids: AuctionBid[]; reserve?: number; now?: Date }): AuctionResult {
  const bids = o.bids.map(b => b.amount !== null && b.salt !== null && bidCommit({ lot: o.lot, amount: b.amount, salt: b.salt }) === b.commit ? b : { ...b, amount: null, salt: null })
    .sort((a, b) => a.deal < b.deal ? -1 : 1);
  const u: UnsignedAuctionResult = { v: 0, lot: o.lot, organizer: keys.did, closed_at: (o.now ?? new Date()).toISOString(), ...ruleOf(o), ...(o.reserve ? { reserve: o.reserve } : {}), bids, ...auctionWinner(bids, ruleOf(o)) };
  return { ...u, sig: toB64u(signBytes(keys, resultBytes(u))) };
}
/**
 * Проверить итог участником: подпись организатора, каждое раскрытие сходится с отпечатком, победитель и цена — по
 * правилу, наша ставка — в итоге с нашей суммой (или как нераскрытая, если мы не раскрыли).
 */
export function verifyAuctionResult(raw: unknown, o: { organizer: Did; lot: string; mine?: { deal: string; commit: string; amount: number | null } }): { ok: true; result: AuctionResult } | { ok: false; errors: string[] } {
  const r = raw as AuctionResult;
  if (!r || typeof r !== 'object' || r.v !== 0 || typeof r.sig !== 'string' || !Array.isArray(r.bids) || !isDid(r.organizer)) return { ok: false, errors: ['итог: строение'] };
  const { sig, ...u } = r;
  let s: Uint8Array;
  try { s = fromB64u(sig); } catch { return { ok: false, errors: ['итог: подпись не base64url'] }; }
  let bytes: Uint8Array;
  try { bytes = resultBytes(u as UnsignedAuctionResult); } catch { return { ok: false, errors: ['итог: не JSON протокола'] }; }
  if (r.organizer !== o.organizer || !verifyBytes(r.organizer, s, bytes, { at: r.closed_at })) return { ok: false, errors: ['итог: подпись не организатора'] };
  if (r.lot !== o.lot) return { ok: false, errors: ['итог: другой лот'] };
  const e: string[] = [];
  for (const b of r.bids) if (b.amount !== null && (b.salt === null || bidCommit({ lot: r.lot, amount: b.amount, salt: b.salt }) !== b.commit)) e.push(`ставка ${b.deal}: раскрытие не сходится с отпечатком`);
  if (r.reverse && !Number.isSafeInteger(r.max_price)) return { ok: false, errors: ['итог: у обратных торгов нет max_price'] };
  if (r.reserve !== undefined && !(Number.isSafeInteger(r.reserve) && r.reserve > 0)) return { ok: false, errors: ['итог: reserve — целое больше нуля'] };
  const w = auctionWinner(r.bids, ruleOf(r));
  if (w.winner !== r.winner || w.price !== r.price) e.push('победитель или цена — не по правилу');
  if (o.mine) {
    const b = r.bids.find(x => x.deal === o.mine!.deal);
    if (!b || b.commit !== o.mine.commit) e.push('нашей ставки нет в итоге');
    else if (b.amount !== o.mine.amount) e.push('наша ставка в итоге не та');
  }
  return e.length ? { ok: false, errors: e } : { ok: true, result: r };
}

/** Номера выплат сделки участника. */
export const BID_PAYOUT = { deposit: 0, arbiter: 1 } as const;
/** Факт сделки участника из сети (как его видит арбитр — сторона сделки). */
export interface BidFact { event: string; role: string; data?: Record<string, unknown> }
/**
 * Дело по ставке для арбитра: что организатор нарушил, по фактам сети и подписанному итогу. Итог берётся из факта
 * won/lost организатора; раскрытие участника — из его факта reveal (в сети — его не скрыть). Пустой список — нарушений
 * организатора не видно.
 */
export function auctionFindings(o: { organizer: Did; lot: string; deal: string; commit: string; facts: BidFact[] }): string[] {
  const out: string[] = [];
  const marks = o.facts.filter(f => f.role === 'organizer' && (f.event === 'won' || f.event === 'lost' || f.event === 'reserve'));
  const rev = o.facts.find(f => f.role === 'bidder' && f.event === 'reveal')?.data as { amount?: unknown; salt?: unknown } | undefined;
  const revealed = rev && typeof rev.amount === 'number' && typeof rev.salt === 'string' && bidCommit({ lot: o.lot, amount: rev.amount, salt: rev.salt }) === o.commit ? rev.amount : null;
  if (!marks.length) return out;
  const m = marks[0]!;
  const v = verifyAuctionResult(m.data?.result, { organizer: o.organizer, lot: o.lot, mine: { deal: o.deal, commit: o.commit, amount: revealed } });
  if (!v.ok) return [...out, ...v.errors];
  const exp = expectedMark(v.result, o.deal);
  if (m.event !== exp.event) out.push(`организатор отметил «${m.event}», а по его же итогу ставка ${exp.event === 'won' ? 'выиграла' : exp.event === 'reserve' ? 'в резерве' : 'проиграла'}`);
  // после резерва — одна отметка: предложение (won по порядку итога) или отпуск (lost)
  const more = marks.slice(1);
  if (more.length > 1 || (more.length && m.event !== 'reserve')) out.push('организатор отметил ставку больше одного раза');
  else if (more[0]?.event === 'won') {
    const d = more[0].data as { result?: { sig?: unknown }; after?: unknown } | undefined;
    if (d?.result?.sig !== v.result.sig) out.push('предложение резерву — с другим итогом');
    else out.push(...reserveOfferErrors(v.result, o.deal, d.after));
  } else if (more[0] && more[0].event !== 'lost') out.push('организатор отметил ставку больше одного раза');
  return out;
}
