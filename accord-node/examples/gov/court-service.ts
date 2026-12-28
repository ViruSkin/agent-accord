// Example of a court node for appeals of agency refusals (ADR 0046, profile gov/v0). The court is a role in the application from the start:
// by law it is known in advance, as are the terms (appeal, decision, compliance). The court neither holds nor receives the state fee.
// A human judge decides: uphold the refusal (upheld — the fee goes back) or overturn it (annulled — the agency must issue
// in time, otherwise the fee goes back and the failure to comply stays in the network). The case materials are the application in the agreement and the network facts.
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, selectDisclosures, type Did, type Json, type HashId, type MessageHandler } from 'accord-core';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, AGENCY_CLAIM, COURT, govPlan, samePlan, type AppealRules, type CourtQuoteTerms, type AgencyQuoteTerms, type GovPayment } from './profile.ts';

export interface CourtOptions { chains: Did[]; rules: AppealRules; log?: (s: string) => void }
/** Case: the application, the agency's refusal and the applicant's appeal. */
export interface AppealCase { agreement: HashId; applicant: Did; agency: Did; service: string; refusal: string; appeal: string; decided?: 'upheld' | 'annulled' }

export class Court {
  constructor(readonly node: Node, readonly opts: CourtOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'appeals'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  case(id: string): AppealCase | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as AppealCase : null; }
  cases(): AppealCase[] { return readdirSync(this.dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as AppealCase); }
  private save(c: AppealCase) { writeFileSync(this.file(c.agreement), JSON.stringify(c, null, 2) + '\n'); }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const c = this.node.credentialState();
        if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the court has no passport');
        const terms: CourtQuoteTerms = { rules: this.opts.rules, credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', AGENCY_CLAIM]) },
          deal_key: this.node.dealKey(`quote:${req.id}`) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 30 * 60_000 };
      },
      // the court joins an application only if the plan has our appeal rules
      accept: async (offer, ctx) => {
        if (offer.profile !== PROFILE || !ctx.roles.includes(COURT) || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the court in an application');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is missing');
        const p = (offer.terms as Record<string, Json>).payment as unknown as GovPayment | undefined;
        const aq = offer.quotes.find(x => x.issuer === offer.roles.agency)?.terms as unknown as AgencyQuoteTerms | undefined;
        if (!p || !this.opts.chains.includes(p.chain) || !aq) throw new AccordError('forbidden', 'the application is not in proper form');
        if (aq.court?.did !== this.did) throw new AccordError('forbidden', 'appeals against this agency do not go to us');
        if (!samePlan(p.plan, govPlan(aq.term_ms, this.opts.rules))) throw new AccordError('forbidden', 'the plan does not have our appeal rules');
        if (p.keys?.court !== (q.terms as unknown as CourtQuoteTerms).deal_key) throw new AccordError('forbidden', 'the court key must be from the quote');
      },
    };
  }

  /** Appeal gov.appeal { agreement }: the applicant of this application, the refusal and the appeal are already in the network. */
  handlers(): Record<string, MessageHandler> {
    return {
      'gov.appeal': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.court !== this.did || d.agreement.offer.roles.applicant !== env.from) throw new AccordError('forbidden', 'this is not your application or not our court');
        await this.node.party?.idle();
        const facts = this.node.party?.deal(id)?.facts ?? [];
        const refused = facts.find(f => f.event === 'refused' && f.role === 'agency'), appealed = facts.find(f => f.event === 'appealed' && f.role === 'applicant');
        if (!refused || !appealed) throw new AccordError('bad_request', 'the network has no refusal or no appeal');
        const qt = d.agreement.offer.quotes.find(x => x.issuer === d.agreement.offer.roles.agency)!.terms as unknown as AgencyQuoteTerms;
        const c: AppealCase = { agreement: id, applicant: env.from, agency: d.agreement.offer.roles.agency!, service: qt.service,
          refusal: String((refused.data as { reason?: unknown }).reason ?? ''), appeal: String((appealed.data as { reason?: unknown }).reason ?? '') };
        this.save(c);
        this.opts.log?.(`appeal for ${id}: "${c.appeal}" against the refusal "${c.refusal}"`);
        return replyTo(this.node.keys, env, { type: 'gov.appeal', body: { accepted: true, decide_within_ms: this.opts.rules.court_ms } });
      },
    };
  }
  /** The judge's decision: the refusal stands — the state fee goes back. */
  uphold(id: HashId, reason: string) { return this.decide(id, 'upheld', reason); }
  /** The judge's decision: the refusal is overturned — the agency must issue within the compliance term. */
  annul(id: HashId, reason: string) { return this.decide(id, 'annulled', reason); }
  private async decide(id: HashId, d: 'upheld' | 'annulled', reason: string) {
    const c = this.case(id);
    if (!c || c.decided) throw new Error('no such case or it is already decided');
    const r = await this.node.fact(id, d, { reason }, COURT);
    if (r.ok) this.save({ ...c, decided: d });
    return r;
  }
}
