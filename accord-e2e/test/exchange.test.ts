// Сквозные сценарии сферы «обмен валют» (ADR 0087, профиль exchange/v0): поиск пары, лицензия обменника, лучший
// курс из котировок, обмен в одной сделке двух валют — обе строки освобождаются разом, когда залог обменника
// доказанно отвечает скрытому условию плана (валюта и сумма), без действий клиента;
// неверный залог или его нет — к сроку всё назад; перезапуск обменника; обменник не котирует больше, чем может выдать.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import type { HashId } from '../../accord-core/src/index.ts';
import type { ShieldedAddress } from '../../accord-chain/src/index.ts';
import { quoteExchange, bestExchange, exchange, type CheckedExchange } from '../../accord-agent/examples/exchange/exchange.ts';
import { Exchanger } from '../../accord-node/examples/exchange/exchanger-service.ts';
import type { ExchangeQuoteTerms, Money } from '../../accord-node/examples/exchange/profile.ts';
import { startExchangeWorld, type ExchangeWorld } from '../src/exchange-world.ts';

let w: ExchangeWorld, lena: Agent, siam: Exchanger, patong: Exchanger, beach: Exchanger;
const EUR_THB = (rate_e6: number) => ({ give: 'EUR', get: 'THB', rate_e6, min: 10_00, max: 5_000_00 });
const bal = (a: Agent) => ({ EUR: a.party!.wallet.balance('EUR'), THB: a.party!.wallet.balance('THB') });
const xbal = (x: Exchanger) => ({ EUR: x.node.party!.wallet.balance('EUR'), THB: x.node.party!.wallet.balance('THB') });

async function pairs(give: string, get: string): Promise<Hit[]> {
  const { hits } = await lena.searchEverywhere({ schema: 'exchange', type: 'exchange.pair', filters: [{ path: 'give', op: 'eq', value: give }, { path: 'get', op: 'eq', value: get }] });
  return hits;
}
const hitOf = async (x: Exchanger) => (await pairs('EUR', 'THB')).find(h => h.author === x.did)!;
/** Обменник, который вносит не то, что в котировке (без доказательства условия — с ним не построить), или ничего. */
const cheat = (out: (t: ExchangeQuoteTerms) => Money | null) => (node: Exchanger['node'], opts: Exchanger['opts']) =>
  new (class extends Exchanger {
    protected override putDeposit(id: HashId, t: ExchangeQuoteTerms, to: ShieldedAddress) {
      const m = out(t);
      return m ? this.node.deposit(id, 'exchanger', m.currency, [{ payout: 1, cap: m.amount, to }]) : null;
    }
  })(node, opts);

beforeAll(async () => {
  w = await startExchangeWorld({ dir: new URL('../.test-data/exchange/', import.meta.url).pathname });
  siam = await w.addExchanger('Siam Exchange', { pairs: [EUR_THB(38_200_000)], funds: { THB: 5_000_000 }, deposit_ms: 60_000 });
  patong = await w.addExchanger('Patong Money', { pairs: [EUR_THB(38_600_000)], funds: { THB: 5_000_000 }, deposit_ms: 60_000 });
  beach = await w.addExchanger('Beach FX', { pairs: [EUR_THB(40_000_000)], funds: { THB: 5_000_000 }, deposit_ms: 60_000, licensed: false });
  lena = await w.addClient('Лена', { EUR: 200_000 });
}, 300_000);
afterAll(() => { w?.stop(); });

describe('обмен валют', () => {
  test('пара найдена у трёх; без лицензии — не меняем; лучший курс; обе строки — разом по залогу обменника', async () => {
    const hits = await pairs('EUR', 'THB');
    expect(hits.map(h => h.author).sort()).toEqual([siam.did, patong.did, beach.did].sort());
    const give = { amount: 20_000, currency: 'EUR' };
    await expect(quoteExchange(lena, await hitOf(beach), { give, get: 'THB' })).rejects.toThrow('лицензии');
    const cs: CheckedExchange[] = [];
    for (const x of [siam, patong]) cs.push(await quoteExchange(lena, await hitOf(x), { give, get: 'THB' }));
    const best = bestExchange(cs)!;
    expect(best.exchanger).toBe(patong.did);
    expect(best.terms.get).toEqual({ amount: 772_000, currency: 'THB' });      // 200 € × 38,6 = 7 720 ฿
    // меньше, чем хочет клиент, агент не меняет
    await expect(quoteExchange(lena, await hitOf(siam), { give, get: 'THB', min_get: 770_000 })).rejects.toThrow('меньше');
    const m0 = bal(lena), x0 = xbal(patong);
    const { done } = await exchange(lena, best, { chain: w.chain });
    expect(await done).toEqual({ result: 'exchanged', got: { amount: 772_000, currency: 'THB' } });
    await lena.party!.wallet.waitBalance('THB', m0.THB + 772_000);
    await patong.node.party!.wallet.waitBalance('EUR', x0.EUR + 20_000);
    expect(bal(lena)).toEqual({ EUR: m0.EUR - 20_000, THB: m0.THB + 772_000 });
    expect(xbal(patong)).toEqual({ EUR: x0.EUR + 20_000, THB: x0.THB - 772_000 });
  });

  test('обменник внёс меньше — залог не отвечает условию плана: сеть не освобождает, к сроку каждому его внесённое назад', async () => {
    const short = await w.addExchanger('Karon Cash', { pairs: [EUR_THB(39_000_000)], funds: { THB: 5_000_000 }, deposit_ms: 15_000,
      make: cheat(t => ({ amount: t.get.amount - 10_000, currency: t.get.currency })) });
    const m0 = bal(lena), x0 = xbal(short);
    const c = await quoteExchange(lena, await hitOf(short), { give: { amount: 10_000, currency: 'EUR' }, get: 'THB' });
    const { done } = await exchange(lena, c, { chain: w.chain });
    const out = await done;
    expect(out.result).toBe('refunded');
    expect(out.result === 'refunded' && out.reason).toContain('вместо 390000 THB');
    await lena.party!.wallet.waitBalance('EUR', m0.EUR);
    await short.node.party!.wallet.waitBalance('THB', x0.THB);
    expect(bal(lena)).toEqual(m0);
    expect(xbal(short)).toEqual(x0);
  });

  test('обменник не внёс залог к сроку — всё назад', async () => {
    const silent = await w.addExchanger('Kata Change', { pairs: [EUR_THB(39_500_000)], funds: { THB: 5_000_000 }, deposit_ms: 15_000, make: cheat(() => null) });
    const m0 = bal(lena);
    const c = await quoteExchange(lena, await hitOf(silent), { give: { amount: 10_000, currency: 'EUR' }, get: 'THB' });
    const { done } = await exchange(lena, c, { chain: w.chain });
    expect(await done).toEqual({ result: 'refunded', reason: 'залог обменника не пришёл к сроку' });
    await lena.party!.wallet.waitBalance('EUR', m0.EUR);
    expect(bal(lena)).toEqual(m0);
  });

  test('обменник не котирует больше, чем может выдать', async () => {
    // у Siam 50 000 ฿; 2 000 € × 38,2 = 76 400 ฿ — больше, чем есть
    await expect(quoteExchange(lena, await hitOf(siam), { give: { amount: 200_000, currency: 'EUR' }, get: 'THB' })).rejects.toThrow('не можем выдать');
  });

  test('перезапуск обменника: оплата пришла без него — после подключения залог и обмен', async () => {
    const c = await quoteExchange(lena, await hitOf(siam), { give: { amount: 5_000, currency: 'EUR' }, get: 'THB' });
    const x0 = xbal(siam);
    siam.node.stopWatching();
    const { id, done } = await exchange(lena, c, { chain: w.chain });
    await lena.party!.idle();
    expect(lena.party!.deal(id)!.lines.filter(l => l?.funder === 'exchanger')).toHaveLength(0);
    await siam.node.connectChain(w.chain);
    expect(await done).toEqual({ result: 'exchanged', got: { amount: 191_000, currency: 'THB' } });
    await siam.node.party!.wallet.waitBalance('EUR', x0.EUR + 5_000);
    expect(xbal(siam)).toEqual({ EUR: x0.EUR + 5_000, THB: x0.THB - 191_000 });
  });
});
