// Mobile (ADR 0075): unlimited at a guaranteed speed. Both sides measure; an hour below the guarantee is paid back by itself.
import type { HashId } from 'accord-core';
import { telecomRegistryPolicy } from '../../../accord-verifier/examples/telecom-registry/policy.ts';
import { Operator, publishPlans } from '../../../accord-node/examples/telecom/operator-service.ts';
import type { TelecomPlan } from '../../../accord-node/examples/telecom/profile.ts';
import { endService, measure, onTelecom, quotePlan, signPlan, simOf, stopTelecom, type TelecomNotice } from '../../../accord-agent/examples/telecom/telecom.ts';
import { closed, MINUTE, type StartSphere } from './site.ts';

export const telecom: StartSphere = async s => {
  const registry = await s.registry('telecom-registry', 'Telecom Registry', telecomRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-telecom', 'Mobile Plans Index', 'telecom-indexer', { require_credential: ['organization', 'person'] });
  // a month takes a minute here, an hour of the guarantee takes two seconds
  const plan = (code: string, thb: number, down: number, min: number): TelecomPlan => ({ code, kind: 'mobile', zone: 'TH-83', period_ms: MINUTE, fee: { amount: thb * 100, currency: s.currency }, speed: { down_mbps: down, up_mbps: Math.round(down / 5) }, priority: 'standard',
    guarantee: { min_down_mbps: min, min_up_mbps: 5, min_signal: -105, free_hours: 0, per_hour: { amount: 15_00, currency: s.currency } } });
  const operators: Operator[] = [];
  for (const [id, name, plans] of [['mobile-1', 'Longtail Mobile', [plan('Unlimited 300', 399, 300, 50)]], ['mobile-2', 'Seabreeze Mobile', [plan('Unlimited 100', 249, 100, 20)]]] as const) {
    let op!: Operator;
    await s.member({ id, role: 'operator', name, from: registry, claims: { legal_name: name, telecom_license: true }, where: { profile: { description: 'Unlimited, with a guaranteed speed' } },
      serve: n => { op = new Operator(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, timing: { activate_ms: 5 * MINUTE, claim_ms: 10_000, hour_ms: 2_000 }, plans: [...plans] }); return { behavior: op.behavior(), extra: op.handlers(), streams: op.streams() }; } });
    s.onStop(() => op.stop());
    await op.node.fetchSchemas(ix.did, ix.url);
    await publishPlans(op, ix.did, { name, country: 'TH', kind: 'mobile' });
    await op.node.register(ix.did, ['organization', 'legal_name']);
    operators.push(op);
  }
  const me = await s.person({ id: 'caller', name: 'Aisha Khan', from: registry, area: 'Patong', indexers: [ix] });
  s.onStop(() => stopTelecom(me));
  const notice = (ok: (n: TelecomNotice) => boolean) => new Promise<TelecomNotice>(res => { const off = onTelecom(n => { if (ok(n)) { off(); res(n); } }); });

  return { id: 'telecom', async story(t) {
    const { hits } = await me.searchEverywhere({ schema: 'telecom', type: 'telecom.plan', filters: [{ path: 'zone', op: 'eq', value: 'TH-83' }] });
    if (!hits.length) return t.log('telecom: no plans');
    const hit = t.r.pick(hits), op = operators.find(o => o.node.did === hit.author)!, area = 'PKT-PATONG', sim = notice(n => n.kind === 'sim');
    const id: HashId = await signPlan(me, await quotePlan(me, hit, { area, arbiters: s.arbiters }), { chain: s.chain, autopay: true });
    if (!simOf(me, id)) await sim;
    t.log(`telecom: ${(hit.record.body as { code: string }).code} is on`);
    for (let i = t.r.int(1, 3); i > 0; i--) {
      if (t.r.chance(0.65)) op.setNetwork(area, { down_mbps: t.r.int(3, 15), signal: -80 });   // the cell is overloaded
      await t.pause(3, 5);
      await measure(me, id, 'down');
      op.setNetwork(area, null);
    }
    const act = notice(n => n.agreement === id && n.kind === 'closing');
    await endService(me, id);
    t.log(`telecom: ${(await act).detail}`);
    await closed(me.party!, id);
  } };
};
