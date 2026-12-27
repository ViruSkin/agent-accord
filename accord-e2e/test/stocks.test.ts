// Сфера «ценные бумаги» (ADR 0091–0094): запечатанные заявки с покрытием, одна цена периода, покрытие переносится в
// расчёт «бумаги против денег» напрямую между покупателем и продавцом; сорвавший расчёт платит штраф из покрытия контрагенту.
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import { quotePeriod, placeOrder, stopOrders, resumeOrders } from '../../accord-agent/examples/stocks/invest.ts';
import { settleFindings, orderFindings, type Leg } from '../../accord-agent/examples/stocks/profile.ts';
import type { CallOrder } from '../../accord-core/src/index.ts';
import { Venue } from '../../accord-node/examples/stocks/venue-service.ts';
import type { HashId } from '../../accord-core/src/index.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';
import type { Agent } from '../../accord-agent/src/index.ts';

const A = 'TH0000AAA018', B = 'TH0000BBB020';
let w: StocksWorld, venue: Awaited<ReturnType<StocksWorld['addVenue']>>;
beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/stocks/', import.meta.url).pathname, assets: [A, B, 'US0378331005'] });
  venue = await w.addVenue('Phuket Exchange', { reveal_window_ms: 6_000, settle_ms: 30_000, margin_bp: 1_000, listings: [{ asset: A, name: 'Andaman Ports' }, { asset: B, name: 'Bay Energy' }] });
}, 120_000);
afterAll(async () => { w?.stop(); await shutdownZk(); });

const bal = (a: Agent, asset: string) => a.party!.wallet.balance(asset);
async function balanceIs(a: Agent, asset: string, v: number, ms = 120_000) { await Promise.race([a.party!.wallet.waitUntil(() => bal(a, asset) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(a, asset)).toBe(v); }

describe('ценные бумаги: сведение заявок по расписанию', () => {
  test('одна цена периода, расчёт бумаги против денег; сорвавший расчёт продавец платит штраф из покрытия — покупателю', async () => {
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
    // покрытие: покупатель — деньги по пределу, продавец — бумаги
    expect(o1.cover).toEqual({ currency: CUR, cap: 30 * 110_00 });
    expect(o3.cover).toEqual({ currency: A, cap: 25 });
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
    // период B: s3 не перенёс бумаги — деньги b3 назад, штраф s3 (10% покрытия — 1 бумага) — b3 через площадку
    expect(r5).toMatchObject({ result: 'filled', qty: 10, settled: true });
    expect(r6).toMatchObject({ result: 'filled', qty: 10, settled: false });
    await balanceIs(b3, CUR, M);
    await balanceIs(b3, B, 1);
    await balanceIs(s3, B, 39);
    await balanceIs(s3, CUR, 10_000_00);
  }, 240_000);

  test('площадка не отметила расчёт — агенты оспаривают до срока штрафа со справками сети; арбитр: покрытие назад, плата — с площадки', async () => {
    class Forgetful extends Venue { protected override markSettled() { return null; } }
    const C = 'US0378331005';
    const bad = await w.addVenue('Forgetful Exchange', { reveal_window_ms: 6_000, settle_ms: 15_000, margin_bp: 1_000, listings: [{ asset: C, name: 'Cupertino Fruit' }], make: (n, o) => new Forgetful(n, o) });
    const M = 1_000_000_00;
    const [b, s] = await Promise.all([w.addInvestor('fb', { money: M }), w.addInvestor('fs', { money: 10_000_00, shares: { [C]: 20 } })]);
    bad.venue.openPeriod(C, CUR, Date.now() + 20_000);
    const go = async (a: Agent, side: 'buy' | 'sell', qty: number, limit: number) => placeOrder(a, await quotePeriod(a, { venue: bad.venue.did, url: bad.url, asset: C }), { order: { side, qty, limit }, chain: w.chain, arbiters: w.arbiters });
    const [ob, os] = await Promise.all([go(b, 'buy', 10, 80_00), go(s, 'sell', 10, 70_00)]);
    const arb = w.arbiter.a, ap = arb.node.party!;
    const a0 = ap.wallet.balance(CUR), v0 = bad.venue.node.party!.wallet.balance(CUR);
    for (const o of [ob, os]) {
      // спор пришёл, гарантия площадки внесена, доказательства — у арбитра
      const hasEvidence = () => (arb.case(o.id as HashId)?.evidence.length ?? 0) > 0;
      if (!hasEvidence()) await new Promise<void>(r => { const off = arb.onCase(() => { if (hasEvidence()) { off(); r(); } }); if (hasEvidence()) { off(); r(); } });
      await ap.wallet.waitUntil(() => (ap.deal(o.id)?.facts ?? []).some(f => f.event === 'disputed') && (ap.deal(o.id)?.lines ?? []).filter(l => l?.payout === 1).length === 2);
      const ev = arb.case(o.id as HashId)!.evidence[0]!.data as unknown as { legs: Leg[]; certs: unknown[] };
      expect(settleFindings({ legs: ev.legs, certs: ev.certs, trusted: w.trusted })).toEqual([]);
      expect((await arb.rule(o.id as HashId, { amounts: { deposit: 0 }, forfeit: ['venue'], reason: 'расчёт исполнен: справки сети' })).ok).toBe(true);
    }
    const [rb, rs] = await Promise.all([ob.done, os.done]);
    expect(rb).toMatchObject({ result: 'filled', qty: 10, price: 70_00, settled: false, disputed: true });
    expect(rs).toMatchObject({ result: 'filled', qty: 10, disputed: true });
    // сделка состоялась; остатки покрытия и гарантии инвесторов — назад; плата арбитру — с площадки
    await balanceIs(b, C, 10); await balanceIs(s, C, 10);
    // спрос и предложение равны — цена периода наименьшая из равных, 70.00
    await balanceIs(b, CUR, M - 10 * 70_00);
    await balanceIs(s, CUR, 10_000_00 + 10 * 70_00);
    await ap.wallet.waitUntil(() => ap.wallet.balance(CUR) === a0 + 2 * 1_000);
    expect(ap.wallet.balance(CUR)).toBe(a0 + 2 * 1_000);
    expect(bad.venue.node.party!.wallet.balance(CUR)).toBe(v0 - 2 * 1_000);
  }, 300_000);

  test('площадка исказила отметку — агент не рассчитывается и сразу оспаривает; арбитр пересчитывает итог: задаток назад', async () => {
    class Inflating extends Venue { protected override legsFor(_d: string, legs: Leg[]) { return legs.map(l => l.side === 'buy' ? { ...l, qty: l.qty * 2 } : l); } }
    const C = 'US0378331005';
    const bad = await w.addVenue('Inflating Exchange', { reveal_window_ms: 6_000, settle_ms: 15_000, margin_bp: 1_000, listings: [{ asset: C, name: 'Cupertino Fruit' }], make: (n, o) => new Inflating(n, o) });
    const M = 1_000_000_00;
    const [b, s] = await Promise.all([w.addInvestor('ib', { money: M }), w.addInvestor('is', { money: 10_000_00, shares: { [C]: 20 } })]);
    bad.venue.openPeriod(C, CUR, Date.now() + 20_000);
    const go = async (a: Agent, side: 'buy' | 'sell', qty: number, limit: number) => placeOrder(a, await quotePeriod(a, { venue: bad.venue.did, url: bad.url, asset: C }), { order: { side, qty, limit }, chain: w.chain, arbiters: w.arbiters });
    const [ob, os] = await Promise.all([go(b, 'buy', 10, 50_00), go(s, 'sell', 10, 40_00)]);
    const arb = w.arbiter.a, ap = arb.node.party!;
    const a0 = ap.wallet.balance(CUR), v0 = bad.venue.node.party!.wallet.balance(CUR);
    const hasEvidence = () => (arb.case(ob.id as HashId)?.evidence.length ?? 0) > 0;
    if (!hasEvidence()) await new Promise<void>(r => { const off = arb.onCase(() => { if (hasEvidence()) { off(); r(); } }); if (hasEvidence()) { off(); r(); } });
    await ap.wallet.waitUntil(() => (ap.deal(ob.id)?.lines ?? []).filter(l => l?.payout === 1).length === 2);
    const offer = arb.node.deals().deal(ob.id as HashId)!.agreement.offer, terms = offer.terms as { market: string; commit: string };
    const ev = arb.case(ob.id as HashId)!.evidence[0]!.data as unknown as { result: unknown; order: CallOrder; salt: string; legs: Leg[] };
    const findings = orderFindings({ venue: bad.venue.did, market: terms.market, deal: ob.id, commit: terms.commit, evidence: ev });
    expect(findings).toEqual(['исполнение в отметке — не по итогу']);
    // инвестор не может подсунуть другую заявку
    expect(orderFindings({ venue: bad.venue.did, market: terms.market, deal: ob.id, commit: terms.commit, evidence: { ...ev, order: { ...ev.order, qty: 20 } } })[0]).toMatch(/не сходится с отпечатком/);
    expect((await arb.rule(ob.id as HashId, { amounts: { deposit: 0 }, forfeit: ['venue'], reason: findings.join('; ') })).ok).toBe(true);
    const [rb, rs] = await Promise.all([ob.done, os.done]);
    expect(rb).toEqual({ result: 'disputed', errors: ['исполнение в отметке — не по итогу'] });
    // продавец не виноват, что покупатель не заплатил: его покрытие назад, бумаги при нём
    expect(rs).toMatchObject({ result: 'filled', qty: 10, settled: true });
    await balanceIs(b, CUR, M); await balanceIs(b, C, 0);
    await balanceIs(s, CUR, 10_000_00); await balanceIs(s, C, 20);
    await ap.wallet.waitUntil(() => ap.wallet.balance(CUR) === a0 + 1_000);
    expect(ap.wallet.balance(CUR)).toBe(a0 + 1_000);
    expect(bad.venue.node.party!.wallet.balance(CUR)).toBe(v0 - 1_000);
  }, 300_000);

  test('перезапуск посреди периода: агент лежал в момент закрытия, площадка — в момент итога; оба продолжают с того же места', async () => {
    const D = 'TH0000BBB020';
    const x = await w.addVenue('Restart Exchange', { reveal_window_ms: 6_000, settle_ms: 15_000, margin_bp: 1_000, listings: [{ asset: D, name: 'Bay Energy' }] });
    const M = 1_000_000_00;
    const [b, s] = await Promise.all([w.addInvestor('rb', { money: M }), w.addInvestor('rs', { money: 10_000_00, shares: { [D]: 12 } })]);
    const closes = Date.now() + 20_000;
    x.venue.openPeriod(D, CUR, closes);
    const go = async (a: Agent, side: 'buy' | 'sell', qty: number, limit: number) => placeOrder(a, await quotePeriod(a, { venue: x.venue.did, url: x.url, asset: D }), { order: { side, qty, limit }, chain: w.chain, arbiters: w.arbiters });
    const [ob, os] = await Promise.all([go(b, 'buy', 12, 60_00), go(s, 'sell', 12, 60_00)]);
    // агент покупателя выключен до закрытия: раскрытие в срок не уйдёт; площадка лежит с закрытия до после окна раскрытия
    stopOrders(b);
    await Bun.sleep(Math.max(0, closes - Date.now() + 500));
    x.crash();
    expect(ob.id).toBeTruthy();
    // покупатель поднялся в окне раскрытия: раскрывает сразу
    await Bun.sleep(2_000);
    const again = resumeOrders(b);
    expect(Object.keys(again)).toEqual([ob.id]);
    expect(Object.keys(resumeOrders(b))).toEqual([]);   // повторный подъём не заводит заявку дважды
    const revealed = () => [ob.id, os.id].every(id => (b.party!.deal(id)?.facts ?? []).some(f => f.event === 'reveal') || (s.party!.deal(id)?.facts ?? []).some(f => f.event === 'reveal'));
    await new Promise<void>(r => { const offs = [b, s].map(a => a.party!.on(() => { if (revealed()) { offs.forEach(f => f()); r(); } })); if (revealed()) { offs.forEach(f => f()); r(); } });
    // срок итога прошёл, пока площадка лежала; поднялась — итог сразу по раскрытиям из сети
    await Bun.sleep(Math.max(0, closes + 6_000 + 3_000 - Date.now()));
    expect(b.party!.deal(ob.id)?.facts.some(f => f.event === 'filled')).toBe(false);
    await x.restart();
    const [rb, rs] = await Promise.all([again[ob.id]!, os.done]);
    expect(rb).toEqual({ result: 'filled', qty: 12, price: 60_00, settled: true });
    expect(rs).toEqual({ result: 'filled', qty: 12, price: 60_00, settled: true });
    await balanceIs(b, D, 12); await balanceIs(s, D, 0);
    await balanceIs(b, CUR, M - 12 * 60_00); await balanceIs(s, CUR, 10_000_00 + 12 * 60_00);
    stopOrders(b); stopOrders(s);
  }, 300_000);
});
