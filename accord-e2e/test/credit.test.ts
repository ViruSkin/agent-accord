// Сквозные сценарии «кредит под залог» (credit/v0, ADR 0101): банк с лицензией, заёмщик со своим агентом. Залог,
// выдача, взносы и возврат или взыскание залога решает сеть по плану сделки; взносы агент вносит сам разовым триггером.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { startWorld, CUR, type World } from '../src/world.ts';
import { Lender } from '../../accord-node/examples/lender/lender-service.ts';
import { quoteCredit, takeCredit, stopCredits } from '../../accord-agent/examples/credit/credit.ts';

let w: World, lender: Lender, bank: { did: string; url: string };
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/credit/', import.meta.url).pathname });
  const org = await w.org('Банк', { legal_name: 'Банк Пример', organization: true, lender_license: true }, n => {
    lender = new Lender(n, { chains: [w.chain.did], currency: CUR, min: 10_000, max: 1_000_000, rate_bp: 1000, collateral_pct: 120, period_ms: 25_000, grace_ms: 5_000, fund_ms: 20_000 });
    return { behavior: lender.behavior() };
  });
  bank = { did: org.node.did, url: org.url };
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);              // кому доверяет заёмщик: паспорт банка — по нему
  await w.mint(org.node.payTo(), 1_000_000); await org.node.party!.wallet.waitBalance(CUR, 1_000_000);
}, 240_000);
afterAll(() => { stopCredits(w.agent); w?.stop(); });

const bal = () => w.agent.party!.wallet.balance(CUR);
const bankBal = () => lender.node.party!.wallet.balance(CUR);

describe('кредит под залог', () => {
  test('выдача, два взноса сами в срок, залог вернулся; сверх лимита — нет', async () => {
    await expect(quoteCredit(w.agent, bank as never, { amount: { amount: 5_000_000, currency: CUR }, installments: 2 })).rejects.toThrow('сумма');
    const c = await quoteCredit(w.agent, bank as never, { amount: { amount: 100_000, currency: CUR }, installments: 2, max_total: 120_000 });
    expect(c.terms.schedule.installments).toEqual([55_000, 55_000]);
    expect(c.terms.collateral.amount).toBe(120_000);
    const b0 = bal(), k0 = bankBal();
    const r = await takeCredit(w.agent, c, { chain: w.chain, margin_ms: 12_000 });
    await w.agent.party!.wallet.waitUntil(() => bal() === b0 - 120_000 + 100_000);      // залог ушёл, кредит пришёл
    expect(await r.done).toBe('repaid');
    await w.agent.party!.wallet.waitUntil(() => bal() === b0 - 10_000);                 // вернули 110 000, залог назад
    await lender.node.party!.wallet.waitUntil(() => bankBal() === k0 + 10_000);
  });

  test('взнос не внесён к сроку с отсрочкой — залог банку, сеть решает сама', async () => {
    const c = await quoteCredit(w.agent, bank as never, { amount: { amount: 50_000, currency: CUR }, installments: 3 });
    const b0 = bal(), k0 = bankBal();
    const r = await takeCredit(w.agent, c, { chain: w.chain, autopay: false });
    expect(await r.done).toBe('collateral_taken');
    await lender.node.party!.wallet.waitUntil(() => bankBal() === k0 - 50_000 + 60_000);
    expect(bal()).toBe(b0 - 60_000 + 50_000);
  });
});
