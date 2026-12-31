// End-to-end "savings" scenarios (savings/v0, ADR 0171, ADR 0169): interest at the term, an early withdrawal, a bank that is gone — the fund pays by
// itself and takes its loss from the bank's reserve; a bank that has promised more than its reserve bears gets no more deposits.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import type { Party } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { startRegulator } from '../src/reserves.ts';
import { GuaranteeFund, SavingsBank } from '../../accord-node/examples/savings/savings-service.ts';
import { openDeposit, quoteDeposit, withdraw } from '../../accord-agent/examples/savings/savings.ts';

let w: World, bank: SavingsBank, fund: GuaranteeFund, at: { bank: string; fund: string }, reg: Awaited<ReturnType<typeof startRegulator>>;
const bal = (p: Party) => p.wallet.balance(CUR), waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const me = () => w.agent.party!, problems: string[] = [];
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/savings/', import.meta.url).pathname, buyerFunds: 2_000_000 });
  reg = await startRegulator(w, { min_bp: 1_000, every_ms: 60_000 });
  const b = await w.org('savings-bank', { legal_name: 'Harbor Savings', bank_license: true }, n => {
    bank = new SavingsBank(n, { chains: [w.chain.did], currency: CUR, min: 10_000, max: 1_000_000, rate_bp: 400, early_bp: 50, plan: { take_ms: 30_000, term_ms: 20_000, grace_ms: 6_000, fund_ms: 30_000 }, margin_ms: 8_000 });
    return { behavior: bank.behavior(), extra: bank.reserve.handlers() };
  });
  const f = await w.org('fund', { legal_name: 'Deposit Guarantee Fund', guarantee_fund: true }, n => {
    fund = new GuaranteeFund(n, { chains: [w.chain.did], currency: CUR, banks: [b.node.did], limit: 300_000 });
    return { behavior: fund.behavior(), extra: fund.reserve.handlers() };
  });
  at = { bank: b.url, fund: f.url };
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await Promise.all([w.mint(b.node.payTo(), 500_000), w.mint(f.node.payTo(), 1_000_000)]);
  await reg.lock(bank.reserve, 50_000);                                             // bears deposits of 500 000 in all
  await reg.lock(fund.reserve, 60_000);
}, 240_000);
afterAll(() => { bank?.stop(); fund?.stop(); w?.stop(); });

const quote = (amount: number, over: object = {}) => quoteDeposit(w.agent, { did: bank.did, url: at.bank }, { did: fund.did, url: at.fund }, { amount, currency: CUR, min_rate_bp: 400, reserves: { bank: reg.trust, fund: reg.trust }, ...over });
const open = async (amount: number) => openDeposit(w.agent, await quote(amount), { chain: w.chain, tell: (who, r) => problems.push(`${who}: ${r}`) });
const taken = (id: string) => new Promise<void>(ok => { let off = () => {}; const look = () => { if ((me().deal(id)?.lines ?? []).some(l => l?.payout === 0 && l.state !== 'locked')) { off(); ok(); } }; off = me().on(look); look(); });
const stated = (x: SavingsBank | GuaranteeFund) => w.chainNode.state.stakes[x.reserve.id]!.promised!.total;

describe('savings', () => {
  test('the money comes back with interest at the term, nobody has to ask; both promises were stated in full', async () => {
    await expect(quote(400_000)).rejects.toThrow('the fund guarantees only 300000');
    await expect(quote(600_000, { guaranteed: 100_000 })).rejects.toThrow('too small');
    await expect(quote(100_000, { min_rate_bp: 900 })).rejects.toThrow('interest');
    const a0 = bal(me()), d = await open(100_000);
    await taken(d.id);
    expect([stated(bank), stated(fund)]).toEqual([104_000, 104_000]);
    expect(await d.done).toBe('bank');
    await waitBal(me(), a0 + 4_000);
    expect(problems).toEqual([]);
  });
  test('withdrawn before the term: the lower interest', async () => {
    const a0 = bal(me()), d = await open(100_000);
    await taken(d.id);
    await withdraw(w.agent, d.id);
    expect(await d.done).toBe('early');
    await waitBal(me(), a0 + 500);
  });
  test('the bank is gone: the fund pays by itself and gets its loss from the reserve of the bank', async () => {
    const a0 = bal(me()), d = await open(200_000);
    await taken(d.id);
    bank.stop();
    expect(await d.done).toBe('fund');
    await waitBal(me(), a0 + 8_000);
    await reg.take(bank.reserve.id, 50_000, fund.did, 'the deposit was not returned');
    expect(w.openBal(fund.did)).toBe(50_000);
    await expect(quote(10_000)).rejects.toThrow('gone');
  });
});
