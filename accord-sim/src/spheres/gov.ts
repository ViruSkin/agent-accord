// State services (ADR 0039): a paper is issued against the fee, the next office reads only the fields it needs, and a revoked paper is known to everybody at once.
import type { HashId } from 'accord-core';
import { govRegistryPolicy } from '../../../accord-verifier/examples/gov-registry/policy.ts';
import { Agency, publishServices, type Compose } from '../../../accord-node/examples/gov/agency-service.ts';
import type { GovService } from '../../../accord-node/examples/gov/profile.ts';
import { apply, collect, issuedDigest, quoteService } from '../../../accord-agent/examples/gov/apply.ts';
import { closed, DAY, MINUTE, must, until, type StartSphere } from './site.ts';

export const gov: StartSphere = async s => {
  const registry = await s.registry('state-registry', 'State Registry', govRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-gov', 'State Services Index', 'gov-indexer', { require_credential: ['organization', 'person'] });
  const service = (code: string, title: string, doc_type: string, thb: number, days: number, requires: GovService['requires'] = []): GovService => ({ code, title, doc_type, fee: { amount: thb * 100, currency: s.currency }, term_ms: 10 * MINUTE, ttl_ms: days * DAY, requires });
  const office = async (id: string, name: string, kind: string, auto: boolean, x: GovService, compose: Compose) => {
    let a!: Agency;
    const m = await s.member({ id, role: 'office', name, from: registry, claims: { legal_name: name, agency: kind }, where: { profile: { description: x.title } },
      serve: n => { a = new Agency(n, { chains: [s.chain.did], kind, services: [x], trust: s.feed, compose, auto }); return { behavior: a.behavior(), extra: a.handlers() }; } });
    a.watch();
    await m.node.fetchSchemas(ix.did, ix.url);
    await publishServices(a, ix.did, { name, region: 'Phuket' });
    await m.node.register(ix.did, ['organization', 'legal_name']);
    return { a, url: m.url, service: x, kind, auto };
  };
  const steps = [
    await office('office-business', 'Business Register Office', 'business', true, service('business-extract', 'Extract from the company register', 'gov.extract.business', 100, 90), () => ({ company: 'Kata Noodles Co., Ltd.' })),
    await office('office-fire', 'Fire Safety Office', 'fire', false, service('fire-inspection', 'Fire inspection of premises', 'gov.act.fire', 500, 365), () => ({ premises: 'Kata Rd 12, ground floor', result: 'passed' })),
    await office('office-health', 'Public Health Office', 'health', true, service('food-permit', 'Food service permit', 'gov.permit.food', 1_000, 365, [{ type: 'gov.extract.business', agency: 'business', fields: ['company'] }, { type: 'gov.act.fire', agency: 'fire', fields: ['premises', 'result'] }]),
      (_x, a) => ({ company: a.documents['gov.extract.business']!.company!, premises: a.documents['gov.act.fire']!.premises!, kind: 'restaurant' })),
  ];
  const me = await s.person({ id: 'entrepreneur', name: 'Krit Boonmee', from: registry, area: 'Kata', indexers: [ix] }), phone = me.party!;

  return { id: 'gov', async story(t) {
    const issued: string[] = [];
    for (const o of steps) {
      const c = await quoteService(me, { author: o.a.did, url: o.url }, { service: o.service.code, agency: o.kind, fee: o.service.fee }), id: HashId = await apply(me, c, { chain: s.chain });
      if (!o.auto) {   // a person looks at the premises first
        await until(o.a.node.party!, id, d => d.lines.some(l => l?.payout === 0));
        await t.pause(6, 12);
        await o.a.issue(id);
      }
      await until(phone, id, () => !!issuedDigest(me, id));
      issued.push((await collect(me, c, id)).document.id);
      await closed(phone, id);
      t.log(`gov: ${o.service.title}`);
      await t.pause(2, 5);
    }
    if (!t.r.chance(0.3)) return;
    must(await steps[1]!.a.revoke(issued[1]!, 'violations found') as { ok: boolean; error?: string }, 'revoked');   // the permit given on its basis falls too
    t.log('gov: the inspection act is revoked, the permit with it');
  } };
};
