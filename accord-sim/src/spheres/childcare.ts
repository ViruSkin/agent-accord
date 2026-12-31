// A nursery (ADR 0172): the child is given only to those the parent has allowed, and only the days it was there are paid.
import { atTime, proximityPair, type HashId } from 'accord-core';
import { Carer } from '../../../accord-node/examples/childcare/carer-service.ts';
import { allow, comeFor, enroll, quoteCare, sayAbsent, watchCare, type Pass } from '../../../accord-agent/examples/childcare/childcare.ts';
import type { Agent } from '../../../accord-agent/src/index.ts';
import { closed, MINUTE, must, type StartSphere } from './site.ts';

export const childcare: StartSphere = async s => {
  let nursery!: Carer;
  const m = await s.member({ id: 'nursery', role: 'nursery', name: 'Little Turtles Nursery', from: s.notary, claims: { legal_name: 'Little Turtles Nursery', childcare_license: true }, where: { profile: { description: 'Children from 2 to 6, paid by the day' } },
    serve: n => { nursery = new Carer(n, { chains: [s.chain.did], arbiters: s.accepted, currency: s.currency, tariff: { day: 600_00, absent: 100_00, late_step: 50_00, late_ms: 15 * MINUTE, max_late: 200_00 }, notice_ms: 1_000, plan: { bill_ms: 5 * MINUTE, claim_ms: 30_000 }, places: 12, early_ms: MINUTE, trust: () => s.feed.view }); return { behavior: nursery.behavior(), extra: nursery.handlers() }; } });
  s.onStop(() => nursery.stop());
  const mother = await s.person({ id: 'nursery-mother', name: 'Ploy Srisai', from: s.notary, area: 'Rawai' }), granddad = await s.person({ id: 'nursery-granddad', name: 'Somsak Srisai', from: s.notary, area: 'Rawai' });
  const door = async (who: Agent, whose: HashId | Pass, kind: 'in' | 'out') => {
    const id = typeof whose === 'string' ? whose : whose.deal, [desk, phone] = proximityPair(), here = Promise.withResolvers<void>();
    // the nursery's tablet speaks when somebody has said they are at the door
    const token = comeFor(who, whose, kind, { send: f => phone.send(f), close: () => phone.close(), receive: ms => { here.resolve(); return phone.receive(ms); } });
    await Promise.race([here.promise, token]);
    const [r] = await Promise.all([nursery.handOver(id, desk), token]);
    must(r, kind === 'in' ? 'brought' : 'taken');
  };

  return { id: 'care', async story(t) {
    // a day takes 25 seconds here
    const start = Date.now() + 25_000, days = [0, 1].map(k => ({ from: new Date(start + k * 25_000).toISOString(), to: new Date(start + (k + 1) * 25_000).toISOString() }));
    const id = await enroll(mother, await quoteCare(mother, { did: m.did, url: m.url }, { days, max: 5_000_00, currency: s.currency, arbiters: s.arbiters }), { chain: s.chain, child: { name: 'Mali', born: '2023-02-11', notes: 'no peanuts' } });
    const stop = watchCare(mother, id, n => t.log(`nursery: ${n.kind === 'alarm' ? 'ALARM: ' : ''}${n.kind === 'in' ? 'the child is brought' : n.kind === 'out' ? `the child is taken by ${n.who === mother.did ? 'the mother' : 'the grandfather'}` : n.text}`));
    try {
      const pass = allow(mother, id, granddad.did, 60 * MINUTE), sick = t.r.chance(0.4);
      if (sick) { await sayAbsent(mother, id, 1); t.log('nursery: the second day at home, said in time'); }
      for (const k of sick ? [0] : [0, 1]) {
        await new Promise<void>(ok => atTime(start + k * 25_000, ok));      // the day begins
        await door(mother, id, 'in');
        await t.pause(6, 10);
        await (t.r.chance(0.5) ? door(granddad, pass.pass, 'out') : door(mother, id, 'out'));
      }
      await closed(mother.party!, id);
    } finally { stop(); }
  } };
};
