// Торги (ADR 0084): итог проверяется участником — подпись, раскрытия, правило победителя, своя ставка.
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, bidCommit, signAuctionResult, verifyAuctionResult, auctionWinner, type AuctionResult } from '../src/index.ts';

const org = generateKeyPair(), lot = 'lot-1';
const bid = (deal: string, amount: number, salt = 's' + deal) => ({ deal, commit: bidCommit({ lot, amount, salt }), amount, salt });
const bids = [bid('a', 800), bid('b', 900), bid('c', 700)];

describe('торги: итог', () => {
  test('победитель — наибольшая раскрытая ставка не ниже минимальной; итог проверяется', () => {
    const r = signAuctionResult(org, { lot, min_price: 750, bids });
    expect([r.winner, r.price]).toEqual(['b', 900]);
    expect(verifyAuctionResult(r, { organizer: org.did, lot, mine: { deal: 'a', commit: bids[0]!.commit, amount: 800 } }).ok).toBe(true);
  });
  test('раскрытие не сходится с отпечатком — ставка не участвует', () => {
    const r = signAuctionResult(org, { lot, min_price: 1, bids: [...bids, { ...bid('d', 100), amount: 5_000 }] });
    expect(r.bids.find(b => b.deal === 'd')!.amount).toBeNull();
    expect(r.winner).toBe('b');
  });
  test('подделку видно: выкинута наша ставка, подменён победитель, чужая подпись', () => {
    const mine = { deal: 'b', commit: bids[1]!.commit, amount: 900 };
    const dropped = signAuctionResult(org, { lot, min_price: 1, bids: [bids[0]!, bids[2]!] });
    expect(verifyAuctionResult(dropped, { organizer: org.did, lot, mine }).ok).toBe(false);
    const r = signAuctionResult(org, { lot, min_price: 1, bids });
    const forged = { ...r, winner: 'a', price: 800 } as AuctionResult;
    expect(verifyAuctionResult(forged, { organizer: org.did, lot, mine }).ok).toBe(false);
    const other = signAuctionResult(generateKeyPair(), { lot, min_price: 1, bids });
    expect(verifyAuctionResult(other, { organizer: org.did, lot, mine }).ok).toBe(false);
  });
  test('равные ставки — меньший отпечаток; ниже минимальной — победителя нет', () => {
    const x = bid('x', 500, 'p'), y = bid('y', 500, 'q');
    expect(auctionWinner([x, y], 1).winner).toBe(x.commit < y.commit ? 'x' : 'y');
    expect(auctionWinner([x, y], 600)).toEqual({ winner: null, price: null });
  });
});
