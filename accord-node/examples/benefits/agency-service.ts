// Example of an agency that pays benefits (ADR 0124, profile benefits/v0). The right is checked for every period: the document is signed by an
// accepted issuer, belongs to this person, fits the program and is not revoked in the network at this moment. One person is recognized by the
// anchor of the passport, so a second account gives nothing. After a period — a public total without people.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, offerId, selectDisclosures, unseal, verifyCredentialBundle, verifyDocumentPresentation, writeJson, type Did, type HashId, type Json, type TrustFeed } from 'accord-core';
import { documentRevocation } from '../../../accord-chain/src/index.ts';
import { acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, REPORT, benefitPlan, periodAt, sameJson, type BenefitPayment, type BenefitTerms, type Claim, type Program, type Report } from './profile.ts';

export interface AgencyOptions { chains: Did[]; trust: TrustFeed; programs: Program[]; log?: (s: string) => void }
/** A payment of a period: whose (the anchor), by which deal; until — accepted but not concluded yet. */
interface Paid { deal: string; until?: number }

export class BenefitsAgency {
  private readonly locking = new Set<string>();
  constructor(readonly node: Node, readonly opts: AgencyOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'benefits'); }
  private path(code: string, k: number) { return join(this.dir, `${encodeURIComponent(code)}@${k}.json`); }
  private paid(code: string, k: number): Record<string, Paid> { return existsSync(this.path(code, k)) ? JSON.parse(readFileSync(this.path(code, k), 'utf8')) : {}; }
  private mark(code: string, k: number, anchor: string, x: Paid) { writeJson(this.path(code, k), { ...this.paid(code, k), [anchor]: x }); }
  private program(code: unknown): Program {
    const p = this.opts.programs.find(x => x.code === code);
    if (!p) throw new AccordError('not_found', 'no such program');
    return p;
  }

  /** The right of this person at this moment; returns the anchor. A refusal names the reason. */
  private async check(p: Program, person: Did, sealed: unknown): Promise<string> {
    const no = (m: string) => new AccordError('forbidden', m), view = this.opts.trust.view;
    const claim = await unseal(sealed as never, this.node.keys).catch(() => null) as unknown as Claim | null;
    const c = verifyCredentialBundle(claim?.credential, person, view);
    if (!c.ok || c.claims.human !== true || typeof c.claims.anchor !== 'string') throw no('a personal passport with an anchor is required');
    const d = verifyDocumentPresentation(claim!.right, person, view);
    if (!d.ok) throw no(`the document does not verify: ${d.errors.join('; ')}`);
    if (d.document.type !== p.right.type || !d.document.sigs.some(s => p.right.issuers.includes(s.by))) throw no(`a document ${p.right.type} of an accepted issuer is required`);
    const bad = Object.entries(p.right.match).find(([k, v]) => d.fields[k] !== v);
    if (bad) throw no(`${bad[0]}: the document does not give the right to this program`);
    if (!this.node.party) throw new AccordError('unavailable', 'the node is not connected to the Accord network');
    if (await documentRevocation(this.node.party.client, d.document)) throw no('the document is revoked');
    return c.claims.anchor;
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { program?: unknown; period?: unknown }, p = this.program(b.program), k = Number(b.period);
        if (!Number.isSafeInteger(k) || k < 0 || k !== periodAt(p, Date.now())) throw new AccordError('conflict', 'the payment is only for the current period');
        const c = this.node.credentialState();
        if (!c?.credential || !c.disclosures) throw new AccordError('unavailable', 'the agency has no passport');
        const terms: BenefitTerms = { program: p, period: k, credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['organization', 'legal_name', 'agency']) } as unknown as Json,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 5 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const no = (m: string) => new AccordError('forbidden', m), q = ctx.myQuotes[0], qt = q?.terms as unknown as BenefitTerms, t = offer.terms as Record<string, Json>;
        if (!q || Object.keys(offer.roles).sort().join(',') !== 'agency,person' || ctx.roles.join() !== 'agency') throw no('roles: agency and person, with our quote');
        const p = this.program(qt.program.code), pay = t.payment as unknown as BenefitPayment | undefined;
        if (!sameJson(p, qt.program)) throw new AccordError('conflict', 'the program has changed, ask for a new quote');
        if (!pay || pay.mode !== 'chain-escrow' || !this.opts.chains.includes(pay.chain) || pay.currency !== p.unit) throw no('payment must go through a trusted Accord network in the unit of the program');
        if (!sameJson(pay.plan, benefitPlan()) || pay.keys?.agency !== qt.deal_key || !pay.keys.person || !pay.pay_to?.person) throw no(`the payment does not follow profile ${PROFILE}`);
        const anchor = await this.check(p, offer.roles.person!, t.claim), id = offerId(offer);
        // the anchor is one per person whatever the account: the period is taken before the answer, so two requests at once give one payment
        const x = this.paid(p.code, qt.period)[anchor];
        if (x && (x.until === undefined || x.until > Date.now())) throw new AccordError('conflict', 'this person has already received the payment for this period');
        if ((this.node.party?.wallet.balance(p.unit) ?? 0) < p.amount) throw new AccordError('unavailable', 'the program has no funds right now');
        this.mark(p.code, qt.period, anchor, { deal: id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const id = offerId(a.offer), qt = a.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as BenefitTerms;
        const mine = Object.entries(this.paid(qt.program.code, qt.period)).find(([, x]) => x.deal === id);
        if (!mine) return;
        this.mark(qt.program.code, qt.period, mine[0], { deal: id });
        void this.pay(id).catch(e => this.opts.log?.(`benefit ${id}: ${(e as Error).message}`));
      },
    };
  }
  /** Lock the payment; it goes to the person in the same block. Repeating is harmless: one deal is opened once. */
  private async pay(id: HashId) {
    const d = this.node.deals().deal(id), party = this.node.party;
    if (!d || d.status !== 'concluded' || !party || party.deal(id) || this.node.closure(id) || this.locking.has(id)) return;
    this.locking.add(id);
    try {
      const p = (d.agreement.offer.terms as Record<string, Json>).payment as unknown as BenefitPayment, t = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as BenefitTerms;
      const r = await party.lock(id, { plan: p.plan, keys: p.keys, currency: p.currency, lines: [{ cap: t.program.amount, to: p.pay_to.person! }] });
      if (!r.ok) throw new Error(r.error ?? 'not locked');
    } finally { this.locking.delete(id); }
  }
  /** After a restart: pay what was promised but not paid. */
  async resume() {
    for (const n of readdirSync(this.dir)) for (const x of Object.values(JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as Record<string, Paid>)) if (x.until === undefined) await this.pay(x.deal as HashId).catch(e => this.opts.log?.((e as Error).message));
  }
  /** The public total of a finished period: how many payments and how much. No people, no anchors. */
  async report(code: string, k: number): Promise<Report> {
    const p = this.program(code);
    if (k >= periodAt(p, Date.now())) throw new Error('the period is not over');
    const payments = Object.values(this.paid(code, k)).filter(x => x.until === undefined).length;
    const r: Report = { program: code, period: k, unit: p.unit, payments, total: payments * p.amount };
    await this.node.note(REPORT, r as unknown as Json);
    return r;
  }
}
