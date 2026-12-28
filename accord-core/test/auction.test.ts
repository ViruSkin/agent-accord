// Auction (ADR 0084): the result is verified by a bidder — signature, reveals, winner rule, own bid.
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, bidCommit, signAuctionResult, verifyAuctionResult, auctionWinner, expectedMark, reserveOfferErrors, auctionFindings, type AuctionResult, type BidFact } from '../src/index.ts';

const org = generateKeyPair(), lot = 'lot-1';
const bid = (deal: string, amount: number, salt = 's' + deal) => ({ deal, commit: bidCommit({ lot, amount, salt }), amount, salt });
const bids = [bid('a', 800), bid('b', 900), bid('c', 700)];

describe('auction: result', () => {
  test('the winner is the highest revealed bid not below the minimum; the result is verified', () => {
    const r = signAuctionResult(org, { lot, min_price: 750, bids });
    expect([r.winner, r.price]).toEqual(['b', 900]);
    expect(verifyAuctionResult(r, { organizer: org.did, lot, mine: { deal: 'a', commit: bids[0]!.commit, amount: 800 } }).ok).toBe(true);
  });
  test('a reveal that does not match the commitment — the bid does not take part', () => {
    const r = signAuctionResult(org, { lot, min_price: 1, bids: [...bids, { ...bid('d', 100), amount: 5_000 }] });
    expect(r.bids.find(b => b.deal === 'd')!.amount).toBeNull();
    expect(r.winner).toBe('b');
  });
  test('a forgery is visible: our bid dropped, the winner substituted, a foreign signature', () => {
    const mine = { deal: 'b', commit: bids[1]!.commit, amount: 900 };
    const dropped = signAuctionResult(org, { lot, min_price: 1, bids: [bids[0]!, bids[2]!] });
    expect(verifyAuctionResult(dropped, { organizer: org.did, lot, mine }).ok).toBe(false);
    const r = signAuctionResult(org, { lot, min_price: 1, bids });
    const forged = { ...r, winner: 'a', price: 800 } as AuctionResult;
    expect(verifyAuctionResult(forged, { organizer: org.did, lot, mine }).ok).toBe(false);
    const other = signAuctionResult(generateKeyPair(), { lot, min_price: 1, bids });
    expect(verifyAuctionResult(other, { organizer: org.did, lot, mine }).ok).toBe(false);
  });
  test('equal bids — the smaller commitment; below the minimum — no winner', () => {
    const x = bid('x', 500, 'p'), y = bid('y', 500, 'q');
    expect(auctionWinner([x, y], { min_price: 1 }).winner).toBe(x.commit < y.commit ? 'x' : 'y');
    expect(auctionWinner([x, y], { min_price: 600 })).toEqual({ winner: null, price: null });
  });
  test('reverse auction: the lowest within the limits wins; above the cap does not count; the result is verified by the same rule', () => {
    const org = generateKeyPair();
    const a = bid('a', 700, 's1'), b = bid('b', 450, 's2'), c = bid('c', 1_200, 's3');
    const rule = { min_price: 100, reverse: true as const, max_price: 1_000 };
    expect(auctionWinner([a, b, c], rule)).toEqual({ winner: 'b', price: 450 });
    const r = signAuctionResult(org, { lot, ...rule, bids: [a, b, c] });
    expect(r.winner).toBe('b');
    expect(verifyAuctionResult(r, { organizer: org.did, lot, mine: { deal: 'a', commit: a.commit, amount: 700 } }).ok).toBe(true);
    // the rule cannot be replaced with "highest": the signature covers the rule
    const { reverse: _r, max_price: _m, ...plain } = r;
    expect(verifyAuctionResult({ ...plain, winner: 'a', price: 700 }, { organizer: org.did, lot }).ok).toBe(false);
    expect(verifyAuctionResult({ ...r, reverse: undefined }, { organizer: org.did, lot }).ok).toBe(false);
  });
  test('reserve: the next in order are held; the offer goes in result order; the arbiter sees wrong marks', () => {
    const r = signAuctionResult(org, { lot, min_price: 1, reserve: 1, bids });   // b 900, a 800, c 700
    expect(['b', 'a', 'c'].map(d => expectedMark(r, d).event)).toEqual(['won', 'reserve', 'lost']);
    expect(verifyAuctionResult(r, { organizer: org.did, lot }).ok).toBe(true);
    expect(reserveOfferErrors(r, 'a', ['b'])).toEqual([]);
    expect(reserveOfferErrors(r, 'a', [])).toHaveLength(1);
    expect(reserveOfferErrors(r, 'c', ['b', 'a'])).toHaveLength(1);        // c is not in the reserve
    const reveal = (d: typeof bids[number]): BidFact => ({ event: 'reveal', role: 'bidder', data: { amount: d.amount, salt: d.salt } });
    const mark = (event: string, data: Record<string, unknown> = {}): BidFact => ({ event, role: 'organizer', data: { result: r, ...data } });
    const a = bids[0]!, c = bids[2]!;
    expect(auctionFindings({ organizer: org.did, lot, deal: 'a', commit: a.commit, facts: [reveal(a), mark('reserve'), mark('won', { after: ['b'] })] })).toEqual([]);
    expect(auctionFindings({ organizer: org.did, lot, deal: 'a', commit: a.commit, facts: [reveal(a), mark('reserve'), mark('won', { after: [] })] })).toHaveLength(1);
    // holding a loser's deposit "in reserve" is a violation
    expect(auctionFindings({ organizer: org.did, lot, deal: 'c', commit: c.commit, facts: [reveal(c), mark('reserve')] }).join()).toMatch(/marked "reserve", but by its own result the bid lost/);
  });
});
