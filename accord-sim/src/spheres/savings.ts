// A deposit in a bank (ADR 0171, 0169): it comes back with interest by itself; the bank cannot pay — the guarantee fund does.
import { GuaranteeFund, SavingsBank } from '../../../accord-node/examples/savings/savings-service.ts';
import { openDeposit, quoteDeposit, withdraw } from '../../../accord-agent/examples/savings/savings.ts';
import { closed, until, type StartSphere } from './site.ts';

export const savings: StartSphere = async s => {
  let bank!: SavingsBank, fund!: GuaranteeFund, frozen = false;
  // a year takes a minute here
  const b = await s.member({ id: 'savings-bank', role: 'lender', name: 'Coral Savings Bank', from: s.notary, claims: { legal_name: 'Coral Savings Bank', bank_license: true }, where: { profile: { description: 'Deposits at 3 % a year; half a percent if taken early' } }, cash: { [s.currency]: 1_000_000_00 },
    serve: n => { bank = new SavingsBank(n, { chains: [s.chain.did], currency: s.currency, min: 1_000_00, max: 1_000_000_00, rate_bp: 300, early_bp: 50, plan: { take_ms: 60_000, term_ms: 60_000, grace_ms: 15_000, fund_ms: 120_000 }, margin_ms: 20_000, frozen: () => frozen }); return { behavior: bank.behavior(), extra: bank.reserve.handlers() }; } });
  const f = await s.member({ id: 'guarantee-fund', role: 'insurer', name: 'Deposit Guarantee Fund', from: s.notary, claims: { legal_name: 'Deposit Guarantee Fund', guarantee_fund: true }, where: { profile: { description: 'Returns deposits of its banks up to ฿100,000 if a bank does not' } }, cash: { [s.currency]: 3_000_000_00 },
    serve: n => { fund = new GuaranteeFund(n, { chains: [s.chain.did], currency: s.currency, banks: [b.did], limit: 100_000_00 }); return { behavior: fund.behavior(), extra: fund.reserve.handlers() }; } });
  await s.supervision.back(bank.reserve, 100_000_00); await s.supervision.back(fund.reserve, 100_000_00);
  s.onStop(() => { bank.stop(); fund.stop(); });
  const me = await s.person({ id: 'saver', name: 'Prasert Chaiyo', from: s.notary, area: 'Phuket Town' });

  return { id: 'savings', async story(t) {
    const amount = t.r.int(10, 60) * 1_000_00, c = await quoteDeposit(me, { did: b.did, url: b.url }, { did: f.did, url: f.url }, { amount, currency: s.currency, min_rate_bp: 200, reserves: { bank: s.supervision.trust, fund: s.supervision.trust } });
    const d = await openDeposit(me, c, { chain: s.chain, tell: (who, r) => t.log(`savings: the ${who}: ${r}`) });
    t.log(`savings: ฿${amount / 100} for a year, ฿${c.terms.full / 100} must come back`);
    await until(me.party!, d.id, x => !!x.closed || x.lines.some(l => l?.payout === 0 && l.state !== 'locked'));
    frozen = t.r.chance(0.2);
    try {
      if (!frozen && t.r.chance(0.3)) { await t.pause(5, 15); await withdraw(me, d.id); }
      t.log({ bank: 'savings: returned with interest', early: 'savings: taken early, the lower interest', fund: 'savings: the bank did not pay, the fund did', not_taken: 'savings: the bank did not take the money, it is back', lost: 'savings: nobody has returned the money' }[await d.done]);
      await closed(me.party!, d.id);
    } finally { frozen = false; }
  } };
};
