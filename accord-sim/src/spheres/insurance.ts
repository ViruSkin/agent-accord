// Insurance (ADR 0170, 0169): a policy under a reserve everybody can check. A late flight is paid by itself, damage — by the document of an assessor.
import { postedTopic, type Json } from 'accord-core';
import { PolicyInsurer, assess } from '../../../accord-insurer/examples/policy/policy-insurer.ts';
import { claim, giveUp, insure, quotePolicy, watchPolicy } from '../../../accord-agent/examples/insurance/insurance.ts';
import { closed, must, type StartSphere } from './site.ts';

const THINGS = [{ object: 'a scooter', value: 45_000_00 }, { object: 'the things at home', value: 120_000_00 }, { object: 'a car', value: 380_000_00 }];
const landed = (flight: string) => postedTopic({ flight } as Json);
export const insurance: StartSphere = async s => {
  const board = await s.member({ id: 'flight-board', role: 'station', name: 'Airport Arrivals Board', from: s.notary, claims: { legal_name: 'Airport Arrivals Board' }, where: { profile: { description: 'Says when a flight has landed; sells nothing' } }, serve: () => ({ behavior: {} }) });
  must(await board.node.bindPassport(), 'arrivals board');
  const assessor = await s.member({ id: 'assessor', role: 'assessor', name: 'Fair View Assessors', from: s.notary, claims: { legal_name: 'Fair View Assessors' }, where: { profile: { description: 'Values damage for both sides; works for no insurer' } }, serve: () => ({ behavior: {} }) });
  let ins!: PolicyInsurer;
  const m = await s.member({ id: 'policy-insurer', role: 'insurer', name: 'Banyan Insurance', from: s.notary, claims: { legal_name: 'Banyan Insurance', insurance_license: true }, where: { profile: { description: 'Things, homes and trips; a late flight is paid by itself' } }, cash: { [s.currency]: 5_000_000_00 },
    serve: n => { ins = new PolicyInsurer(n, { chains: [s.chain.did], arbiters: s.accepted, currency: s.currency, trust: () => s.feed.view, products: [
      { code: 'flight', offer: a => ({ object: `flight ${a.flight}`, rules: [{ kind: 'delay', posted: { by: board.did, topic: landed(String(a.flight)), field: 'late_min', min: 120 }, pays: 3_000_00 }], limit: 3_000_00, premium: 150_00, plan: { parts: 1, period_ms: 60_000, cover_ms: 60_000, claim_ms: 20_000 } }) },
      { code: 'thing', offer: a => ({ object: String(a.object), rules: [{ kind: 'damage', assessors: [assessor.did], deductible: 2_000_00 }], limit: Number(a.value), premium: Math.ceil(Number(a.value) / 200), plan: { parts: 3, period_ms: 30_000, cover_ms: 60_000, claim_ms: 20_000 } }) }] });
      return { behavior: ins.behavior(), extra: ins.reserve.handlers() }; } });
  await s.supervision.back(ins.reserve, 500_000_00);
  s.onStop(() => ins.stop());
  const me = await s.person({ id: 'insured', name: 'Nina Weber', from: s.notary, area: 'Kata' });
  const quote = (product: string, ask: Record<string, Json>, kind: string) => quotePolicy(me, { did: m.did, url: m.url }, { product, ask, kinds: [kind], min_limit: 1, max_premium: 10_000_00, witnesses: [board.did, assessor.did], reserves: s.supervision.trust, arbiters: s.arbiters });

  return { id: 'insurance', async story(t) {
    if (t.r.chance(0.5)) {
      const flight = `MA${t.r.int(100, 999)}/${Date.now()}`, id = await insure(me, await quote('flight', { flight }, 'delay'), { chain: s.chain }), late = t.r.chance(0.5) ? t.r.int(125, 300) : t.r.int(0, 60);
      t.log(`insurance: a delay of ${flight.split('/')[0]} is insured`);
      const news = Promise.withResolvers<string>(), stop = watchPolicy(me, id, { chain: s.chain }, n => news.resolve(n.text));
      await t.pause(5, 10);
      must(await board.node.party!.post(landed(flight), { late_min: late }), 'landed');
      if (late >= 120) t.log(`insurance: ${late} minutes late — ${await news.promise}`); else t.log('insurance: landed in time, nothing to pay');
      await closed(me.party!, id).finally(stop);
      return;
    }
    const thing = t.r.pick(THINGS), id = await insure(me, await quote('thing', thing, 'damage'), { chain: s.chain }), stop = watchPolicy(me, id, { chain: s.chain }, n => t.log(`insurance: ${n.text}`));
    t.log(`insurance: ${thing.object} is insured for ฿${thing.value / 100}`);
    await t.pause(5, 10);
    if (t.r.chance(0.7)) {
      const d = assess(assessor.node, me.did, { policy: id, kind: 'damage', at: new Date().toISOString(), damage: { amount: t.r.int(50, 200) * 100_00, currency: s.currency } });
      me.documents.add([d]);
      const r = await claim(me, id, 'damage', { chain: s.chain, document: d.document.id });
      t.log(r.ok ? `insurance: the damage is paid at once, ฿${r.amount / 100}` : `insurance: refused: ${r.reason}`);
    } else { await giveUp(me, id); t.log('insurance: the policy is given up, the rest of the premium is back'); }
    await closed(me.party!, id).finally(stop);
  } };
};
