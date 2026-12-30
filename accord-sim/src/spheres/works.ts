// Works at home (ADR 0036): an estimate by stages, the whole sum is locked at once, each stage is paid when it is accepted or when the client stays silent.
import type { HashId } from 'accord-core';
import { worksRegistryPolicy } from '../../../accord-verifier/examples/works-registry/policy.ts';
import { Contractor, publishServices, type Estimate } from '../../../accord-node/examples/works/contractor-service.ts';
import type { Trade } from '../../../accord-node/examples/works/profile.ts';
import { acceptStage, orderWorks, quoteWorks, reported } from '../../../accord-agent/examples/works/order.ts';
import { areaByName } from '../phuket.ts';
import { closed, deposited, must, photos, until, type StartSphere } from './site.ts';

const CREWS: { id: string; name: string; area: string; trade: Trade; permits: string[]; title: string; from: number; job: string; stages: [string, number, number][] }[] = [
  { id: 'crew-tiles', name: 'Baan Repair Crew', area: 'Chalong', trade: 'tiling', permits: [], title: 'Bathrooms and tiling', from: 3_000, job: 'Bathroom 4 m²: new tiles', stages: [['Removing the old tiles', 2_500, 1], ['Laying the new tiles', 7_500, 3]] },
  { id: 'crew-volt', name: 'Volt Electric', area: 'Kathu', trade: 'electric', permits: ['electric'], title: 'Electrical work, with a permit', from: 1_500, job: 'New wiring in the kitchen', stages: [['Wiring', 4_000, 1], ['Electrical panel', 3_000, 1]] },
];

export const works: StartSphere = async s => {
  const registry = await s.registry('works-registry', 'Registry of Tradespeople', worksRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-works', 'Works Index', 'works-indexer', { require_credential: ['organization', 'person'] });
  const money = (thb: number) => ({ amount: thb * 100, currency: s.currency }), crews: Contractor[] = [];
  for (const c of CREWS) {
    const estimate: Estimate = r => r.trade === c.trade ? c.stages.map(([title, price, days]) => ({ title, price: money(price), days })) : null;
    let x!: Contractor;
    await s.member({ id: c.id, role: 'contractor', name: c.name, from: registry, claims: { legal_name: c.name, permits: c.permits }, where: { profile: { description: c.title } },
      serve: n => { x = new Contractor(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, trades: [c.trade], estimate, accept_ms: 20_000 }); return { behavior: x.behavior(), extra: x.handlers() }; } });
    await x.node.fetchSchemas(ix.did, ix.url);
    await publishServices(x, ix.did, { name: c.name, kind: 'company' }, [{ trade: c.trade, title: c.title, price_from: money(c.from), location: areaByName(c.area).geo, radius_m: 30_000, remote: false }]);
    await x.node.register(ix.did, ['organization', 'legal_name']);
    crews.push(x);
  }
  const me = await s.person({ id: 'homeowner', name: 'Nina Berg', from: registry, area: 'Chalong', indexers: [ix] }), phone = me.party!;

  return { id: 'works', async story(t) {
    const want = t.r.pick(CREWS);
    const { hits } = await me.searchEverywhere({ schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: want.trade }], near: { ...areaByName('Chalong').geo, radius_m: 30_000 } });
    if (!hits[0]) return t.log('works: nobody nearby');
    const x = crews.find(c => c.did === hits[0]!.author)!, q = await quoteWorks(me, hits[0], { trade: want.trade, job: want.job, arbiters: s.arbiters });
    const id: HashId = await orderWorks(me, q, { chain: s.chain });
    t.log(`works: ${want.job}, ฿${q.price.total.amount / 100}`);
    await deposited(x.node.party!, id, 'contractor');
    await x.whenFunded(id);
    for (let k = 0; k < q.terms.stages.length; k++) {
      await t.pause(6, 12);
      x.stageAct(id, k, { summary: 'done as agreed', photos: photos(t.r, 2) });
      must(await x.report(id, k), 'the stage is reported');
      await until(phone, id, () => !!reported(me, id, k));
      if (t.r.chance(0.75)) { await t.pause(3, 6); await acceptStage(me, id, k); }   // otherwise silence means consent when the time is out
      await until(phone, id, d => d.lines.some(l => l?.payout === k && l.state !== 'locked'));
    }
    await closed(phone, id);
  } };
};
