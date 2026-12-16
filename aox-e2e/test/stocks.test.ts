// Сфера «ценные бумаги» (ADR 0091–0093): запечатанные заявки с задатком, одна цена периода, расчёт «бумаги против
// денег» напрямую между покупателем и продавцом; сорвавший расчёт теряет задаток в пользу контрагента.
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { shutdownZk } from '../../aox-chain/src/index.ts';
import { quotePeriod, placeOrder } from '../../aox-agent/examples/stocks/invest.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';
import type { Agent } from '../../aox-agent/src/index.ts';

const A = 'TH0000AAA018', B = 'TH0000BBB020';
let w: StocksWorld, venue: Awaited<ReturnType<StocksWorld['addVenue']>>;
beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/stocks/', import.meta.url).pathname, assets: [A, B] });
  venue = await w.addVenue('Phuket Exchange', { reveal_window_ms: 6_000, settle_ms: 15_000, margin_bp: 1_000, min_deposit: 100_00, listings: [{ asset: A, name: 'Andaman Ports' }, { asset: B, name: 'Bay Energy' }] });
}, 120_000);
afterAll(async () => { w?.stop(); await shutdownZk(); });

const bal = (a: Agent, asset: string) => a.party!.wallet.balance(asset);
async function balanceIs(a: Agent, asset: string, v: number, ms = 60_000) { await Promise.race([a.party!.wallet.waitUntil(() => bal(a, asset) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(a, asset)).toBe(v); }

describe('ценные бумаги: сведение заявок по расписанию', () => {
  test('одна цена периода, расчёт бумаги против денег; сорвавший расчёт продавец теряет задаток — покупателю', async () => {
    const M = 1_000_000_00;
    const [b1, b2, s1, s2, b3, s3] = await Promise.all([
      w.addInvestor('b1', { money: M }), w.addInvestor('b2', { money: M }),
      w.addInvestor('s1', { money: 10_000_00, shares: { [A]: 100 } }), w.addInvestor('s2', { money: 10_000_00, shares: { [A]: 50 } }),
      w.addInvestor('b3', { money: M }), w.addInvestor('s3', { money: 10_000_00, shares: { [B]: 40 } }),
    ]);
    const closes = Date.now() + 25_000;
    venue.venue.openPeriod(A, CUR, closes);
    venue.venue.openPeriod(B, CUR, closes);
    const go = async (a: Agent, asset: string, side: 'buy' | 'sell', qty: number, limit: number, x: { settle?: boolean } = {}) => {
      const c = await quotePeriod(a, { venue: venue.venue.did, url: venue.url, asset });
      return placeOrder(a, c, { order: { side, qty, limit }, chain: w.chain, arbiters: w.arbiters, ...x });
    };
    const [o1, o2, o3, o4, o5, o6] = await Promise.all([
      go(b1, A, 'buy', 30, 110_00), go(b2, A, 'buy', 20, 100_00), go(s1, A, 'sell', 25, 90_00), go(s2, A, 'sell', 15, 100_00),
      go(b3, B, 'buy', 10, 50_00), go(s3, B, 'sell', 10, 45_00, { settle: false }),
    ]);
    // задаток — 10% от предела заявки
    expect(o1.deposit).toBe(33_000);
    const [r1, r2, r3, r4, r5, r6] = await Promise.all([o1.done, o2.done, o3.done, o4.done, o5.done, o6.done]);
    // цена периода A — 100.00: b1 исполнена целиком (30), b2 — 10 из 20; продажи s1 и s2 — целиком
    expect(r1).toEqual({ result: 'filled', qty: 30, price: 100_00, settled: true });
    expect(r2).toEqual({ result: 'filled', qty: 10, price: 100_00, settled: true });
    expect(r3).toEqual({ result: 'filled', qty: 25, price: 100_00, settled: true });
    expect(r4).toEqual({ result: 'filled', qty: 15, price: 100_00, settled: true });
    await balanceIs(b1, A, 30); await balanceIs(b2, A, 10);
    await balanceIs(s1, A, 75); await balanceIs(s2, A, 35);
    await balanceIs(b1, CUR, M - 30 * 100_00); await balanceIs(b2, CUR, M - 10 * 100_00);
    await balanceIs(s1, CUR, 10_000_00 + 25 * 100_00); await balanceIs(s2, CUR, 10_000_00 + 15 * 100_00);
    // период B: s3 не внёс бумаги — деньги b3 назад, задаток s3 (по пределу 10 × 45.00 → минимум 100.00) — b3
    expect(r5).toMatchObject({ result: 'filled', qty: 10, settled: true });
    expect(r6).toMatchObject({ result: 'filled', qty: 10, settled: false });
    await balanceIs(b3, B, 0);
    await balanceIs(b3, CUR, M + 100_00);
    await balanceIs(s3, CUR, 10_000_00 - 100_00);
    await balanceIs(s3, B, 40);
  }, 240_000);
});
