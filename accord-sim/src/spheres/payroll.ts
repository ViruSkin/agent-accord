// Wages (ADR 0123): the pay of the whole month is locked on its first day, so the employer cannot be late with it; a part may come in shares.
import { stocksRegistryPolicy } from '../../../accord-verifier/examples/stocks-registry/policy.ts';
import { Payroll } from '../../../accord-node/examples/payroll/employer-payroll.ts';
import { claimPeriod, quoteJob, signJob } from '../../../accord-agent/examples/payroll/wages.ts';
import { closed, DAY, MINUTE, SHARES, type StartSphere } from './site.ts';

const STAFF = [['worker-cook', 'Ploy Suksai', 'Cook', 28_000], ['worker-waiter', 'Ben Harris', 'Waiter', 21_000], ['worker-manager', 'Aom Rattana', 'Manager', 45_000]] as const;

export const payroll: StartSphere = async s => {
  const registry = await s.registry('staff-registry', 'Registry of Working People', stocksRegistryPolicy(), ['person', 'organization']);
  let office!: Payroll;
  const m = await s.member({ id: 'employer', role: 'employer', name: 'Banyan Kitchen', from: registry, claims: { legal_name: 'Banyan Kitchen' }, cash: { [s.currency]: 1_000_000_000, [SHARES[0]!]: 100_000, [SHARES[1]!]: 100_000 }, where: { profile: { description: 'A restaurant that pays on time' } },
    serve: n => { office = new Payroll(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, price: a => s.prices.get(a) ?? null }); return { behavior: office.behavior(), extra: office.handlers() }; } });
  const staff = await Promise.all(STAFF.map(async ([id, name, position, thb]) => ({ a: await s.person({ id, name, from: registry, area: 'Rawai' }), name, position, thb })));

  return { id: 'payroll', async story(t) {
    const w = t.r.pick(staff), price = t.r.pick([...s.prices.values(), null]);
    // a month takes a minute here
    office.offer(w.a.did, { position: w.position, from: new Date().toISOString(), period_ms: MINUTE, salary: { amount: w.thb * 100, currency: s.currency }, advance_bp: 4_000, leave_days: 24, periods_per_year: 12, period_days: 30, notice_periods: 1, severance_periods: 2,
      ...(price ? { shares: { asset: price.asset, venue: price.organizer, max_bp: 2_000, price_age_ms: 30 * DAY } } : {}) });
    const id = await signJob(w.a, await quoteJob(w.a, { did: office.did, url: m.url }), { chain: s.chain, shares_bp: price ? 1_000 : 0 }), p = await claimPeriod(w.a, id, 0, { arbiters: s.arbiters });
    await p.secured;
    t.log(`payroll: the month of ${w.name} is locked from its first day${p.pay.shares ? `, ${p.pay.shares.units} shares in it` : ''}`);
    await p.done;
    await closed(w.a.party!, p.id);
  } };
};
