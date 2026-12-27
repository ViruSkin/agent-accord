// Пример узла суда для обжалования отказов ведомств (ADR 0046, профиль gov/v0). Суд — роль в заявлении с самого начала:
// по закону он известен заранее, как и сроки (жалоба, решение, исполнение). Пошлину суд не держит и не получает.
// Решает человек-судья: оставить отказ в силе (upheld — пошлина назад) или отменить (annulled — ведомство обязано выдать
// к сроку, иначе пошлина назад, а неисполнение остаётся в сети). Материалы дела — заявление в соглашении и факты сети.
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, selectDisclosures, type Did, type Json, type HashId, type MessageHandler } from 'accord-core';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, AGENCY_CLAIM, COURT, govPlan, samePlan, type AppealRules, type CourtQuoteTerms, type AgencyQuoteTerms, type GovPayment } from './profile.ts';

export interface CourtOptions { chains: Did[]; rules: AppealRules; log?: (s: string) => void }
/** Дело: заявление, отказ ведомства и жалоба заявителя. */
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
        if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у суда нет паспорта');
        const terms: CourtQuoteTerms = { rules: this.opts.rules, credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', AGENCY_CLAIM]) },
          deal_key: this.node.dealKey(`quote:${req.id}`) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 30 * 60_000 };
      },
      // в заявление суд входит, только если план — с нашими правилами обжалования
      accept: async (offer, ctx) => {
        if (offer.profile !== PROFILE || !ctx.roles.includes(COURT) || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в заявлении только суд');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
        const p = (offer.terms as Record<string, Json>).payment as unknown as GovPayment | undefined;
        const aq = offer.quotes.find(x => x.issuer === offer.roles.agency)?.terms as unknown as AgencyQuoteTerms | undefined;
        if (!p || !this.opts.chains.includes(p.chain) || !aq) throw new AccordError('forbidden', 'заявление не по форме');
        if (aq.court?.did !== this.did) throw new AccordError('forbidden', 'ведомство обжалуется не у нас');
        if (!samePlan(p.plan, govPlan(aq.term_ms, this.opts.rules))) throw new AccordError('forbidden', 'план — не с нашими правилами обжалования');
        if (p.keys?.court !== (q.terms as unknown as CourtQuoteTerms).deal_key) throw new AccordError('forbidden', 'ключ суда — из котировки');
      },
    };
  }

  /** Жалоба gov.appeal { agreement }: заявитель этого заявления, отказ и жалоба уже в сети. */
  handlers(): Record<string, MessageHandler> {
    return {
      'gov.appeal': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.court !== this.did || d.agreement.offer.roles.applicant !== env.from) throw new AccordError('forbidden', 'это не ваше заявление или не наш суд');
        await this.node.party?.idle();
        const facts = this.node.party?.deal(id)?.facts ?? [];
        const refused = facts.find(f => f.event === 'refused' && f.role === 'agency'), appealed = facts.find(f => f.event === 'appealed' && f.role === 'applicant');
        if (!refused || !appealed) throw new AccordError('bad_request', 'в сети нет отказа или жалобы');
        const qt = d.agreement.offer.quotes.find(x => x.issuer === d.agreement.offer.roles.agency)!.terms as unknown as AgencyQuoteTerms;
        const c: AppealCase = { agreement: id, applicant: env.from, agency: d.agreement.offer.roles.agency!, service: qt.service,
          refusal: String((refused.data as { reason?: unknown }).reason ?? ''), appeal: String((appealed.data as { reason?: unknown }).reason ?? '') };
        this.save(c);
        this.opts.log?.(`жалоба по ${id}: «${c.appeal}» на отказ «${c.refusal}»`);
        return replyTo(this.node.keys, env, { type: 'gov.appeal', body: { accepted: true, decide_within_ms: this.opts.rules.court_ms } });
      },
    };
  }
  /** Решение судьи: отказ в силе — пошлина назад. */
  uphold(id: HashId, reason: string) { return this.decide(id, 'upheld', reason); }
  /** Решение судьи: отказ отменён — ведомство обязано выдать к сроку исполнения. */
  annul(id: HashId, reason: string) { return this.decide(id, 'annulled', reason); }
  private async decide(id: HashId, d: 'upheld' | 'annulled', reason: string) {
    const c = this.case(id);
    if (!c || c.decided) throw new Error('нет такого дела или уже решено');
    const r = await this.node.fact(id, d, { reason }, COURT);
    if (r.ok) this.save({ ...c, decided: d });
    return r;
  }
}
