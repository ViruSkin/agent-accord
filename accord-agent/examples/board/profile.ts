// Profile of the classifieds board sphere (board/v0, ADR 0018): listings by people and organizations on boards, a deposit for
// a listing, a deal between people: safe (payment in escrow, handover at a meeting by code) or direct (the board
// only brings them together, they settle outside the network). Not part of the framework: it can be done this way, but every board is free to do it differently.
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'board/v0';
export const SCHEMA = 'board';
export const LISTING = 'board.listing';

export interface Money { amount: number; currency: string }
/** How the deal goes: safe — payment in network escrow until the meeting; direct — the board brought them together, they settle themselves. */
export type DealMode = 'safe' | 'direct';

/** A listing is a record in the author's journal (not in the network). The board keeps a copy and decides whether to show it. */
export interface Listing {
  code: string;
  title: string;
  text?: string;
  price: Money;
  /** Roughly where to meet (not an exact address). */
  zone?: { lat_e6: number; lon_e6: number };
  /** Object anchor: a number that identifies the item regardless of photos and text (scheme:number). */
  object?: string;
  deals: DealMode[];
  /** Haggling welcome: the seller's AI answers a proposed price itself within the person's rule (buyers do not see the floor). */
  haggle?: boolean;
  /** Sold by auction (ADR 0084): lot, bid closing time, minimum price, bid deposit. The listing price is the minimum. */
  auction?: { lot: string; closes_at: string; min_price: number; deposit: number };
  /** The deposit deal with the board (bond/v0): the listing is shown while the deposit is locked. */
  deposit: string;
  status: 'active' | 'closed';
  until: string;
}

/** Board rules that the author sees before posting. */
/** arbiter_fee_max — what arbiter fee the board is ready to risk when opening a dispute over a complaint. */
export interface BoardRules { max_active: number; max_per_hour: number; deposit: Money; listing_ms: number; arbiter_fee_max: number }

/** The listing deposit is the shared profile bond/v0 (accord-agent/examples/bond): it returns by itself and can be lost only by an arbiter's ruling. */

/** Deadlines of a safe deal. */
export interface SaleTimes { meet_ms: number; confirm_ms: number }
export const DEFAULT_SALE: SaleTimes = { meet_ms: 3 * 86_400_000, confirm_ms: 86_400_000 };

/**
 * Plan of a safe deal: the buyer locks the price; the seller receives it when the buyer has confirmed receipt or
 * when the handover at the meeting is confirmed by the buyer's phone over the near channel (handed, cosigned near) and confirm_ms has passed since without a dispute.
 * No meeting by the deadline — everything goes back to the buyer. A buyer's dispute (wrong item, broken) goes to an arbiter drawn by lot,
 * who decides how much the seller gets (the rest goes to the buyer); each party puts up the arbiter fee as a deposit, and the
 * loser pays it.
 */
export function salePlan(t: SaleTimes = DEFAULT_SALE): PlanPublic {
  const handed = { cosigned: { fact: 'handed', by: 'seller', with: 'buyer', near: true } };
  const received = { fact: 'received', by: 'buyer' };
  const quietly = { all: [handed, { after: { fact: 'handed', by: 'seller', ms: t.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const settled = { agree: { fact: 'settlement', by: ['buyer', 'seller'] } };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'buyer', dispute_event: 'disputed', settlement_event: 'settlement',
    payouts: [
      { to: 'seller', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'seller' }, { fact: 'settlement', by: 'buyer', field: 'seller' }], release: { any: [received, quietly, settled, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [received, quietly, settled] } },
    ],
    refund_all: { all: [{ deadline: { ms: t.meet_ms } }, { not: handed }, { not: received }] },
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** Payouts of a safe deal. */
export const SALE_PAYOUT = { seller: 0, arbiter: 1 } as const;
/** The arbiter draw for the deal is seeded by the seller's quote: neither the seller nor the buyer makes the choice. */
export const saleSeed = (sellerQuote: string) => `sale|${sellerQuote}`;
/** Default cap on the arbiter fee: one tenth of the price. */
export const saleFeeMax = (price: number) => Math.floor(price / 10);

/**
 * Haggling: the person's rule for their AI. Do not agree below floor; at most rounds counter-prices per buyer,
 * after that the price is final. The seller's agent keeps the rule; it does not appear in the listing or in quotes.
 */
export interface HaggleRule { floor: number; rounds?: number }
export const DEFAULT_ROUNDS = 3;
/** The seller's answer to a proposed price: accepted, counter-price, final price, no haggling. */
export type BargainAnswer = 'accepted' | 'counter' | 'last' | 'no_haggle';
export interface Bargain { asked: number; offered: number; answer: BargainAnswer }

/**
 * One round of haggling. prev — the seller's previous price for this buyer (initially the listing price), round — how many counter-
 * prices there have been. At or above the floor it agrees at once; below — a counter-price halfway between the previous and the proposed one, but not
 * below the floor; when counter-prices run out, the previous price is final.
 */
export function haggle(prev: number, offered: number, rule: HaggleRule | null, round: number): { price: number; answer: BargainAnswer } {
  if (!rule) return { price: prev, answer: 'no_haggle' };
  if (offered >= prev) return { price: prev, answer: 'accepted' };
  if (offered >= rule.floor) return { price: offered, answer: 'accepted' };
  if (round >= (rule.rounds ?? DEFAULT_ROUNDS)) return { price: prev, answer: 'last' };
  return { price: Math.max(rule.floor, Math.ceil((prev + offered) / 2)), answer: 'counter' };
}

/** What the seller states in the deal quote. */
export interface SaleQuoteTerms {
  /** By auction (ADR 0084): price — the amount to pay, with the winner's bid deposit (credit) already deducted. */
  what: { listing: string; title: string; price: Money; auction?: string; credit?: Money }; deal: DealMode; deal_key: string; pay_to: ShieldedAddress | null; times: SaleTimes;
  /** Safe deal: the arbiters the seller trusts and how much they are ready to pay the arbiter if they lose a dispute. */
  arbiters?: string[]; arbiter_fee_max?: number;
  /** A quote in answer to a proposed price: what.price — the price after haggling. */
  bargain?: Bargain;
  /** Safe deal: until when the payment must be in the network (spec 04 §Message exchange): later the item is on sale again. */
  pay_by?: string;
  /**
   * The seller is a representative (spec 04 §Deal by power of attorney): the item belongs to the principal, their did; the power of attorney comes in the
   * seller's acceptance, the money goes to the principal's address (pay_to).
   */
  for?: string;
}
