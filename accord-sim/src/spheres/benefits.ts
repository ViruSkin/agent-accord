// Payments from the state (ADR 0124): the right is a document, the person's agent comes by itself, one person gets a payment once; in money or in shares.
import { draftDocument, selectDisclosures, signDocument, type Json } from 'accord-core';
import { stocksRegistryPolicy } from '../../../accord-verifier/examples/stocks-registry/policy.ts';
import { BenefitsAgency } from '../../../accord-node/examples/benefits/agency-service.ts';
import { claimBenefit } from '../../../accord-agent/examples/benefits/benefits.ts';
import { periodAt, periodStart, type Program } from '../../../accord-node/examples/benefits/profile.ts';
import type { Agent } from '../../../accord-agent/src/index.ts';
import { closed, DAY, MINUTE, SHARES, type StartSphere } from './site.ts';

export const benefits: StartSphere = async s => {
  const registry = await s.registry('citizens-registry', 'Registry of Citizens', stocksRegistryPolicy(), ['person', 'organization']);
  const civil = await s.member({ id: 'civil-office', role: 'office', name: 'Civil Registry', from: s.notary, claims: { legal_name: 'Civil Registry', agency: 'civil' }, where: { profile: { description: 'Families and residents' } }, serve: () => ({}) });
  const program = (code: string, title: string, unit: string, amount: number, type: string, field: string): Program =>
    ({ code, title, unit, amount, from: new Date().toISOString(), period_ms: MINUTE, right: { type, issuers: [civil.did], fields: [field], match: { [field]: true } } });
  // a month takes a minute here
  const programs = [program('child', 'Child benefit', s.currency, 600_00, 'gov.family', 'children'), program('own-share', 'A share for everyone', SHARES[1]!, 3, 'gov.resident', 'resident')];
  let fund!: BenefitsAgency;
  const m = await s.member({ id: 'social-fund', role: 'office', name: 'Social Fund', from: s.notary, claims: { legal_name: 'Social Fund', agency: 'social' }, cash: { [s.currency]: 100_000_000, [SHARES[1]!]: 100_000 }, where: { profile: { description: 'Pays what the law promises' } },
    serve: n => { fund = new BenefitsAgency(n, { chains: [s.chain.did], trust: s.feed, programs }); return { behavior: fund.behavior() }; } });
  const paper = (to: Agent, type: string, fields: Record<string, Json>) => {
    const c = civil.node.credentialState()!, { document, disclosures } = draftDocument({ type, holder: to.did, fields, ttlMs: 365 * DAY, decoys: 2 });
    to.documents.add([{ document: signDocument(civil.node.keys, document), disclosures, signers: [{ credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['organization', 'legal_name', 'agency']) }] }]);
  };
  const people = await Promise.all(([['parent', 'Malee Jantra'], ['citizen', 'Anan Prasert']] as const).map(async ([id, name]) => {
    const a = await s.person({ id, name, from: registry, area: 'Thalang' });
    paper(a, 'gov.family', { children: true }); paper(a, 'gov.resident', { resident: true });
    return { a, name };
  }));
  const last = new Map<string, number>();

  return { id: 'benefits', async story(t) {
    const w = t.r.pick(people), p = t.r.pick(programs), key = `${w.a.did}|${p.code}`, k = last.get(key) ?? -1;
    if (periodAt(p, Date.now()) <= k) await Bun.sleep(periodStart(p, k + 1) + 2_000 - Date.now());   // the next month begins
    const r = await claimBenefit(w.a, { program: p, agency: fund.did, url: m.url, kind: 'social' }, { chain: s.chain });
    last.set(key, r.period);
    t.log(`benefits: ${p.title} for ${w.name}`);
    await closed(w.a.party!, r.id);
  } };
};
