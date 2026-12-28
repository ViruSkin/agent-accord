// State payments (ADR 0124, profile benefits/v0): the right by a document, money or shares, one person — one payment per period even from
// another account; a revoked document stops the payments; documents are shown only to a real agency; a public total without people.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { draftDocument, signDocument, selectDisclosures, type Did, type HeldDocument, type Json } from '../../accord-core/src/index.ts';
import { documentRevokeBody, shutdownZk } from '../../accord-chain/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import type { Node } from '../../accord-node/src/index.ts';
import { claimBenefit, watchBenefit, type ProgramAt } from '../../accord-agent/examples/benefits/benefits.ts';
import { periodAt, type Program } from '../../accord-node/examples/benefits/profile.ts';
import type { BenefitsAgency } from '../../accord-node/examples/benefits/agency-service.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';

const FUND = 'TH0000AAA018', DAY = 86_400_000;
let w: StocksWorld, civil: Node, a: { agency: BenefitsAgency; url: string }, child: Program, own: Program, quick: Program;
beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/benefits/', import.meta.url).pathname, assets: [FUND] });
  civil = await w.addOffice('Civil Registry', 'civil');
  const right = { type: 'gov.family', issuers: [civil.did], fields: ['children'], match: { children: true } }, from = new Date(Date.now() - DAY).toISOString();
  child = { code: 'child', title: 'Child benefit', unit: CUR, amount: 60_000, from, period_ms: 30 * DAY, right };
  own = { code: 'own-share', title: 'A share for everyone', unit: FUND, amount: 3, from, period_ms: 30 * DAY, right: { type: 'gov.resident', issuers: [civil.did], fields: ['resident'], match: { resident: true } } };
  quick = { ...child, code: 'quick', from: new Date().toISOString(), period_ms: 20_000 };
  a = await w.addAgency('Social Fund', 'social', { programs: [child, own, quick], funds: { [CUR]: 10_000_000, [FUND]: 1_000 } });
}, 240_000);
afterAll(async () => { w?.stop(); await shutdownZk(); });

function issue(to: Agent, type: string, fields: Record<string, Json>, by = civil): HeldDocument {
  const c = by.credentialState()!, { document, disclosures } = draftDocument({ type, holder: to.did, fields, ttlMs: 365 * DAY, decoys: 2 });
  const h = { document: signDocument(by.keys, document), disclosures, signers: [{ credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['organization', 'legal_name', 'agency']) }] };
  to.documents.add([h]);
  return h;
}
const at = (program: Program, x: { did?: Did; url?: string; kind?: string } = {}): ProgramAt => ({ program, agency: x.did ?? a.agency.did, url: x.url ?? a.url, kind: x.kind ?? 'social' });
const claim = (p: Agent, program: Program) => claimBenefit(p, at(program), { chain: w.chain });
const has = async (p: Agent, unit: string, n: number) => { await Promise.race([p.party!.wallet.waitUntil(() => p.party!.wallet.balance(unit) === n), Bun.sleep(60_000)]); expect(p.party!.wallet.balance(unit)).toBe(n); };

describe('state payments', () => {
  test('money and shares by a document; the second time and from another account of the same person — no', async () => {
    const [ann, twin] = await Promise.all([w.addInvestor('ann', { number: 'N-1' }), w.addInvestor('ann-second', { number: 'N-1' })]);
    await expect(claim(ann, child)).rejects.toThrow('gov.family is required');
    for (const p of [ann, twin]) { issue(p, 'gov.family', { children: true, names: ['Lek'] }); issue(p, 'gov.resident', { resident: true }); }
    const both = await Promise.allSettled([claim(ann, child), claim(twin, child)]);          // at the same moment
    expect(both.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(claim(ann, child)).rejects.toThrow('already received');
    await claim(ann, own);
    await has(ann, FUND, 3);
    expect(ann.party!.wallet.balance(CUR) + twin.party!.wallet.balance(CUR)).toBe(60_000);
  });

  test('no right, a document of another issuer, a pretend agency — nothing is paid and no document is shown', async () => {
    const [bob, eve] = await Promise.all([w.addInvestor('bob', {}), w.addInvestor('eve', {})]);
    issue(bob, 'gov.family', { children: false });
    await expect(claim(bob, child)).rejects.toThrow('does not give the right');
    const other = await w.addOffice('Village Office', 'village');
    issue(eve, 'gov.family', { children: true }, other);
    await expect(claim(eve, child)).rejects.toThrow('gov.family is required');
    const fake = await w.addAgency('Quick Benefits Ltd.', 'village', { programs: [child], funds: {} });
    await expect(claimBenefit(bob, at(child, { did: fake.agency.did, url: fake.url }), { chain: w.chain })).rejects.toThrow('not the agency');
  });

  test('every period by itself; the document is revoked — the next payment does not come and the person knows why; the public total', async () => {
    const cat = await w.addInvestor('cat', {}), h = issue(cat, 'gov.family', { children: true });
    const paid: number[] = [], bad: string[] = [];
    let wake = () => {};
    const until = (f: () => boolean) => new Promise<void>(r => { wake = () => { if (f()) r(); }; wake(); });
    const stop = watchBenefit(cat, at(quick), { chain: w.chain, onPaid: k => { paid.push(k); wake(); }, onProblem: (_k, r) => { bad.push(r); wake(); } });
    await until(() => paid.length === 2);
    expect(paid[1]).toBe(paid[0]! + 1);
    expect((await civil.party!.client.send('document.revoke', documentRevokeBody(h.document))).ok).toBe(true);
    await until(() => bad.length === 1);
    stop();
    expect(bad[0]).toContain('revoked');
    await has(cat, CUR, 120_000);
    await expect(a.agency.report('quick', periodAt(quick, Date.now()))).rejects.toThrow('not over');
    expect(await a.agency.report('quick', paid[0]!)).toEqual({ program: 'quick', period: paid[0]!, unit: CUR, payments: 1, total: 60_000 });
    expect(JSON.stringify((await a.agency.node.log.list()).at(-1)!.body)).not.toContain(cat.did);
  });
});
