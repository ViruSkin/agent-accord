// Auction (ADR 0084, profile auction/v0): sealed bids with a commitment, a bid deposit in a deal with the organizer and
// an arbiter, reveal by a fact in the network after closing, a signed result with all bids. The core does not know what
// is sold: the lot is the organizer's string, the sale to the winner is an ordinary deal of the sphere at the price
// from the result.
import { canonicalBytes, hashId, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type KeyPair, type Did } from './identity.ts';
import { toB64u, fromB64u, utf8, concat } from './bytes.ts';

export const AUCTION_PROFILE = 'auction/v0';
/** Auction lot: what (the organizer's string), currency, minimum price, bid deposit, bidding close, reveal window, purchase period. */
/**
 * Lot. An ordinary auction is won by the highest bid not below min_price. A reverse one (reverse, ADR 0084) — by the
 * lowest within [min_price, max_price]: this is how a client chooses a contractor by price. about — what is being
 * auctioned (description from the organizer: the bidder sees it in the lot quote). reserve — how many next bids in
 * order to keep in reserve: their deposit waits until the winner buys, and if the purchase fails, the lot is offered to
 * the next one at its own bid (ADR 0084).
 */
export interface AuctionLot { lot: string; currency: string; min_price: number; deposit: number; closes_at: string; reveal_ms: number; pay_ms: number; reverse?: true; max_price?: number; reserve?: number; about?: Json;
  /** The choice is by points, not by the price alone (ADR 0167). */ score?: AuctionScore;
  /** How many win: the first bids in order, place 0 is the best one (ADR 0167). Absent — one. */ winners?: number;
  /** A bid that does not meet the requirements is not turned away: the refusal with its reason is in the signed result, and the bidder can dispute it (ADR 0167). */ open?: true }
/**
 * Points (ADR 0167): weights in basis points, 10000 in all. The price gets its whole weight at min_price and nothing at the ceiling;
 * a criterion — its whole weight at `best` and nothing at `worst`, in proportion between them. A value worse than `worst` is not
 * allowed, better than `best` counts as `best`. The points of a bid do not depend on other bids: nobody can shift them with a dummy one.
 */
export interface AuctionScore { price: number; criteria: { name: string; weight: number; best: number; worst: number }[] }
/** The winner rule from the lot. */
export type AuctionRule = { min_price: number; reverse?: true; max_price?: number; score?: AuctionScore; winners?: number; open?: true };
export const ruleOf = (l: AuctionRule): AuctionRule => ({ min_price: l.min_price, ...(l.reverse ? { reverse: true as const, max_price: l.max_price! } : {}), ...(l.score ? { score: l.score } : {}), ...(l.winners ? { winners: l.winners } : {}), ...(l.open ? { open: true as const } : {}) });
export type BidValues = Record<string, number>;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** What is wrong with a rule: the organizer does not open such a lot, a bidder does not believe such a result. */
export function ruleErrors(r: AuctionRule): string[] {
  const e: string[] = [], pos = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0;
  if (!pos(r.min_price)) e.push('min_price is an integer greater than zero');
  if (r.reverse ? !(Number.isSafeInteger(r.max_price) && r.max_price! >= r.min_price) : r.max_price !== undefined) e.push('max_price is only for reverse auctions and not below min_price');
  if (r.winners !== undefined && !(pos(r.winners) && r.winners <= 16)) e.push('winners: from 1 to 16');
  if (r.open !== undefined && r.open !== true) e.push('open: true');
  if (r.score !== undefined) {
    const s = r.score, c = s?.criteria;
    if (!r.reverse || !(r.max_price! > r.min_price)) e.push('score is only for reverse auctions with max_price above min_price');
    if (!s || !Number.isSafeInteger(s.price) || s.price < 0 || !Array.isArray(c) || c.length < 1 || c.length > 16 || !c.every(x => NAME.test(x?.name) && pos(x.weight) && Number.isSafeInteger(x.best) && Number.isSafeInteger(x.worst) && x.best !== x.worst)
      || new Set(c.map(x => x.name)).size !== c.length || s.price + c.reduce((n, x) => n + x.weight, 0) !== 10_000) e.push('score: { price, criteria: [{ name, weight, best, worst }] }, the weights are 10000 in all');
  }
  return e;
}
/** Points of a bid in millionths of a basis point: whole numbers, the same for everybody who counts. */
export function bidPoints(r: AuctionRule, b: { amount: number; values?: BidValues }): number {
  const part = (weight: number, got: number, of: number) => Number(BigInt(weight) * 1_000_000n * BigInt(Math.max(0, Math.min(got, of))) / BigInt(of));
  return part(r.score!.price, r.max_price! - b.amount, r.max_price! - r.min_price)
    + r.score!.criteria.reduce((n, c) => { const dir = c.best > c.worst ? 1 : -1; return n + part(c.weight, dir * (b.values![c.name]! - c.worst), dir * (c.best - c.worst)); }, 0);
}
/** The bid is allowed by the lot rule. */
export const bidFits = (r: AuctionRule, amount: number, values?: BidValues): boolean => Number.isSafeInteger(amount) && amount >= r.min_price && (!r.reverse || amount <= r.max_price!)
  && (!r.score ? values === undefined : !!values && typeof values === 'object' && Object.keys(values).length === r.score.criteria.length
    && r.score.criteria.every(c => Number.isSafeInteger(values[c.name]) && (c.best > c.worst ? values[c.name]! >= c.worst : values[c.name]! <= c.worst)));

/** Bid commitment: lot, amount, random salt. While the bidder keeps the salt, the bid cannot be learned. */
export const bidCommit = (o: { lot: string; amount: number; salt: string; values?: BidValues }): HashId => hashId({ lot: o.lot, amount: o.amount, salt: o.salt, ...(o.values ? { values: o.values } : {}) } as unknown as Json);

/**
 * Plan of the bidder's deal (payer — bidder): deposit to the organizer and the arbiter fee from deposits. reveal_ms —
 * the reveal period from locking (the bidder computes it to fall on closing + the reveal window). The deposit:
 * - to the organizer: not revealed in time; or won, and by the purchase deadline there is no "settled" and no dispute; or the arbiter's ruling;
 * - back: "lost"; "settled" (bought); no "won" by the purchase deadline and the bid is revealed.
 */
export function bidPlan(o: { reveal_ms: number; pay_ms: number; reserve?: number }) {
  const revealed = { fact: 'reveal', by: 'bidder' }, won = { fact: 'won', by: 'organizer' }, lost = { fact: 'lost', by: 'organizer' }, settled = { fact: 'settled', by: 'organizer' };
  // purchase started (the winner locked the price minus the deposit) — the deposit waits for its outcome; purchase
  // complete — the deposit is credited to the price and goes to the organizer; purchase failed — settled, the deposit
  // goes back
  const bought = { fact: 'bought', by: 'organizer' }, credited = { fact: 'credited', by: 'organizer' };
  const disputed = { any: [{ fact: 'disputed', by: 'bidder' }, { fact: 'disputed', by: 'organizer' }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  // reserve: the deposit waits until the last purchase deadline (each next offer adds pay_ms); a purchase by such an
  // offer is voluntary: did not buy — the deposit goes back, bought — credited to the price, as for the winner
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

/** A bid in the result: the bidder's deal, commitment and reveal (null — not revealed or does not match). */
export interface AuctionBid { deal: string; commit: string; amount: number | null; salt: string | null; /** Values by the criteria of the lot. */ values?: BidValues; /** Why the bid does not take part (only in a lot with open). */ refused?: string }
export interface UnsignedAuctionResult extends AuctionRule { v: 0; lot: string; organizer: Did; closed_at: string; reserve?: number; bids: AuctionBid[]; winner: string | null; price: number | null }
export interface AuctionResult extends UnsignedAuctionResult { sig: string }
const RESULT_TAG = utf8('accord/auction-result/v0\n');
const resultBytes = (u: UnsignedAuctionResult) => concat(RESULT_TAG, canonicalBytes(u as unknown as Json));

/** Order of bids: revealed and allowed, best first (highest; for reverse auctions — lowest; with score — the most points, then the lowest price); on a tie — the smaller commitment. */
export function auctionOrder(bids: AuctionBid[], rule: AuctionRule): AuctionBid[] {
  const dir = rule.reverse ? 1 : -1;
  const points = new Map<string, number>();
  const ok = bids.filter(b => b.amount !== null && b.refused === undefined && bidFits(rule, b.amount, b.values));
  if (rule.score) for (const b of ok) points.set(b.deal, bidPoints(rule, b as { amount: number; values: BidValues }));
  return ok.sort((a, b) => (points.get(b.deal) ?? 0) - (points.get(a.deal) ?? 0) || dir * (a.amount! - b.amount!) || (a.commit < b.commit ? -1 : 1));
}
/** The winner is the first bid in order. The price is its bid. */
export function auctionWinner(bids: AuctionBid[], rule: AuctionRule): { winner: string | null; price: number | null } {
  const ok = auctionOrder(bids, rule);
  return ok.length ? { winner: ok[0]!.deal, price: ok[0]!.amount } : { winner: null, price: null };
}
/** Which result mark a bid must get: the first `winners` in order — won, the next reserve bids — reserve, those not admitted — refused, the rest — lost. */
export type BidMark = 'won' | 'reserve' | 'lost' | 'refused';
export function expectedMark(r: UnsignedAuctionResult, deal: string): { event: BidMark; rank: number } {
  // the deposit of a refused bid waits until the purchase deadline: that is the time to dispute the refusal
  if (r.bids.find(b => b.deal === deal)?.refused !== undefined) return { event: 'refused', rank: -1 };
  const rank = auctionOrder(r.bids, ruleOf(r)).findIndex(b => b.deal === deal), w = r.winners ?? 1;
  return { event: rank >= 0 && rank < w ? 'won' : rank >= w && rank < w + (r.reserve ?? 0) ? 'reserve' : 'lost', rank };
}
/** Offer to the reserve: ahead of it in order are exactly those the lot has been offered to (after), and it is next. slot — whose place it takes, when there are several winners. */
export function reserveOfferErrors(r: UnsignedAuctionResult, deal: string, after: unknown, slot?: unknown): string[] {
  const order = auctionOrder(r.bids, ruleOf(r)).map(b => b.deal), rank = order.indexOf(deal), w = r.winners ?? 1;
  if (slot !== undefined ? !(Number.isSafeInteger(slot) && (slot as number) >= 0 && (slot as number) < w) : w > 1) return ['the offer does not say whose place it is for'];
  if (rank < w || rank >= w + (r.reserve ?? 0)) return ['the bid is not in the reserve by the result'];
  if (!Array.isArray(after) || after.join(',') !== order.slice(0, rank).join(',')) return ['the offer is not in result order: the wrong bids are ahead'];
  return [];
}
/** Result: reveals checked against commitments, winner computed by the rule; signed by the organizer. */
export function signAuctionResult(keys: KeyPair, o: AuctionRule & { lot: string; bids: AuctionBid[]; reserve?: number; now?: Date }): AuctionResult {
  const bids = o.bids.map(b => b.amount !== null && b.salt !== null && bidCommit({ lot: o.lot, amount: b.amount, salt: b.salt, ...(b.values ? { values: b.values } : {}) }) === b.commit ? b : { deal: b.deal, commit: b.commit, amount: null, salt: null, ...(b.refused !== undefined ? { refused: b.refused } : {}) })
    .sort((a, b) => a.deal < b.deal ? -1 : 1);
  const u: UnsignedAuctionResult = { v: 0, lot: o.lot, organizer: keys.did, closed_at: (o.now ?? new Date()).toISOString(), ...ruleOf(o), ...(o.reserve ? { reserve: o.reserve } : {}), bids, ...auctionWinner(bids, ruleOf(o)) };
  return { ...u, sig: toB64u(signBytes(keys, resultBytes(u))) };
}
/**
 * Verification of the result by a bidder: the organizer's signature, each reveal matches its commitment, winner and
 * price are by the rule, our bid is in the result with our amount (or as unrevealed if we did not reveal).
 */
export function verifyAuctionResult(raw: unknown, o: { organizer: Did; lot: string; /** The rule from the lot we have seen. */ rule?: AuctionRule; mine?: { deal: string; commit: string; amount: number | null } }): { ok: true; result: AuctionResult } | { ok: false; errors: string[] } {
  const r = raw as AuctionResult;
  if (!r || typeof r !== 'object' || r.v !== 0 || typeof r.sig !== 'string' || !Array.isArray(r.bids) || !isDid(r.organizer)) return { ok: false, errors: ['result: structure'] };
  const { sig, ...u } = r;
  let s: Uint8Array;
  try { s = fromB64u(sig); } catch { return { ok: false, errors: ['result: signature is not base64url'] }; }
  let bytes: Uint8Array;
  try { bytes = resultBytes(u as UnsignedAuctionResult); } catch { return { ok: false, errors: ['result: not protocol JSON'] }; }
  if (r.organizer !== o.organizer || !verifyBytes(r.organizer, s, bytes, { at: r.closed_at })) return { ok: false, errors: ['result: signature is not from the organizer'] };
  if (r.lot !== o.lot) return { ok: false, errors: ['result: another lot'] };
  const e: string[] = [];
  for (const b of r.bids) if (b.amount !== null && (b.salt === null || bidCommit({ lot: r.lot, amount: b.amount, salt: b.salt, ...(b.values ? { values: b.values } : {}) }) !== b.commit)) e.push(`bid ${b.deal}: the reveal does not match the commitment`);
  const bad = ruleErrors(r);
  if (bad.length) return { ok: false, errors: bad.map(x => `result: ${x}`) };
  if (o.rule && toB64u(canonicalBytes(ruleOf(r) as unknown as Json)) !== toB64u(canonicalBytes(ruleOf(o.rule) as unknown as Json))) return { ok: false, errors: ['result: the rule is not the one announced in the lot'] };
  for (const b of r.bids) if (b.refused !== undefined && (!r.open || typeof b.refused !== 'string' || !b.refused)) e.push(`bid ${b.deal}: refused without the right to`);
  if (r.reserve !== undefined && !(Number.isSafeInteger(r.reserve) && r.reserve > 0)) return { ok: false, errors: ['result: reserve is an integer greater than zero'] };
  const w = auctionWinner(r.bids, ruleOf(r));
  if (w.winner !== r.winner || w.price !== r.price) e.push('the winner or the price is not by the rule');
  if (o.mine) {
    const b = r.bids.find(x => x.deal === o.mine!.deal);
    if (!b || b.commit !== o.mine.commit) e.push('our bid is missing from the result');
    else if (b.amount !== o.mine.amount) e.push('our bid in the result is wrong');
  }
  return e.length ? { ok: false, errors: e } : { ok: true, result: r };
}

/** Payout numbers of the bidder's deal. */
export const BID_PAYOUT = { deposit: 0, arbiter: 1 } as const;
/** A fact of the bidder's deal from the network (as seen by the arbiter — a party to the deal). */
export interface BidFact { event: string; role: string; data?: Record<string, unknown> }
/**
 * A bid case for the arbiter: what the organizer violated, by network facts and the signed result. The result is taken
 * from the organizer's won/lost fact; the bidder's reveal — from its reveal fact (it is in the network and cannot be
 * hidden). An empty list — no violations by the organizer are visible.
 */
export function auctionFindings(o: { organizer: Did; lot: string; rule?: AuctionRule; deal: string; commit: string; facts: BidFact[] }): string[] {
  const out: string[] = [];
  const marks = o.facts.filter(f => f.role === 'organizer' && (f.event === 'won' || f.event === 'lost' || f.event === 'reserve' || f.event === 'refused'));
  const rev = o.facts.find(f => f.role === 'bidder' && f.event === 'reveal')?.data as { amount?: unknown; salt?: unknown; values?: BidValues } | undefined;
  const revealed = rev && typeof rev.amount === 'number' && typeof rev.salt === 'string' && bidCommit({ lot: o.lot, amount: rev.amount, salt: rev.salt, ...(rev.values ? { values: rev.values } : {}) }) === o.commit ? rev.amount : null;
  if (!marks.length) return out;
  const m = marks[0]!;
  const v = verifyAuctionResult(m.data?.result, { organizer: o.organizer, lot: o.lot, ...(o.rule ? { rule: o.rule } : {}), mine: { deal: o.deal, commit: o.commit, amount: revealed } });
  if (!v.ok) return [...out, ...v.errors];
  const exp = expectedMark(v.result, o.deal), refused = v.result.bids.find(b => b.deal === o.deal)?.refused;
  // whether the requirement was really not met is for the arbiter to see: from the lot and what the bidder has shown
  if (refused !== undefined) out.push(`the organizer refused the bid: ${refused}`);
  if (m.event !== exp.event) out.push(`the organizer marked "${m.event}", but by its own result the bid ${exp.event === 'won' ? 'won' : exp.event === 'reserve' ? 'is in the reserve' : exp.event}`);
  // after the reserve — one mark: an offer (won in result order) or a release (lost)
  const more = marks.slice(1);
  if (more.length > 1 || (more.length && m.event !== 'reserve')) out.push('the organizer marked the bid more than once');
  else if (more[0]?.event === 'won') {
    const d = more[0].data as { result?: { sig?: unknown }; after?: unknown; slot?: unknown } | undefined;
    if (d?.result?.sig !== v.result.sig) out.push('the offer to the reserve carries another result');
    else out.push(...reserveOfferErrors(v.result, o.deal, d.after, d.slot));
  } else if (more[0] && more[0].event !== 'lost') out.push('the organizer marked the bid more than once');
  return out;
}
