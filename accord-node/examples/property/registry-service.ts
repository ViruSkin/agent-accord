// Example of a title registry node (ADR 0078, profile property/v0): records the owners of homes, land, cars and boats and
// issues title documents. In a transfer deal it is a role: a quote with a statement (owner, encumbrances),
// a state fee and a charge; acceptance only if the seller is the owner by the registry and there are no encumbrances; registration when
// the seller has confirmed that the price is locked, and the state fee and charge are in escrow: the old document is revoked in the network, the new one
// is with the buyer, the fact registered has its digest. Encumbrances: a pledge — on the lender's application, an arrest — on a warrant.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyCredentialBundle, draftDocument, signDocument, selectDisclosures, replyTo, documentDigest,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, verifyWarrant, type Offer, type Quote, type Did, type Json, type HashId, type TrustFeed, type MessageHandler, type HeldDocument } from 'accord-core';
import { documentRevokeBody, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, TITLE_TYPE, REGISTRY_CLAIM, LINE, FLINE, FORECLOSE, PAYOFF_LOCKED, salePlan, foreclosureSalePlan, samePlan, saleRoles, type ForeclosureQuoteTerms,
  type Kind, type Money, type BundleT, type Encumbrance, type Statement, type RegistryQuoteTerms, type SellerQuoteTerms, type SalePayment } from './profile.ts';

export interface RegistryOptions {
  chains: Did[];
  trust: TrustFeed;
  /** Registry charge and state fee (a share of the price, basis points) by law; registration term. */
  fee: Money; duty_bp: number; term_ms: number;
  /** What to disclose about the buyer for the record (passport fields). */
  requires?: string[];
  /** Register right on the seller's application (cars) or after a human check (register manually). */
  auto?: boolean;
  /** Courts whose warrants the registry executes (foreclosure, ADR 0083). */
  courts?: Did[];
  log?: (s: string) => void;
}
/** Registry record: object, owner, valid document, encumbrances. */
interface Rec { property: string; kind: Kind; description: string; owner: Did; title: HeldDocument; encumbrances: Encumbrance[]; history: { owner: Did; at: string; deal?: string }[] }
/** Transfer case: object, parties, what is paid in, the seller's application. */
interface Case { property: string; seller: Did; buyer: Did; buyer_claims: Record<string, Json>; fee: boolean; duty: boolean; requested: boolean; done?: 'registered' | 'refused';
  /** Lender bank (ADR 0080): its pledge is lifted by the same action that records the transfer — when the payoff is locked. */
  lender?: Did; payoff?: boolean;
  /** The buyer's bank (ADR 0081): its pledge is recorded at the same registration. */
  creditor?: Did;
  /** Seller installments (ADR 0085): the seller's pledge is recorded at the same registration. */
  seller_pledge?: boolean;
  /** Foreclosure sale (ADR 0083): the bank sells; how much the buyer has provably deposited and how much is needed. */
  foreclosure?: { deposited: number; need: number } }

export class Registry {
  private readonly readyFns: ((id: HashId) => void)[] = [];
  /** The case is ready for registration (everything is paid in, the seller's application is there) — for a human check. */
  onReady(fn: (id: HashId) => void) { this.readyFns.push(fn); return () => { const i = this.readyFns.indexOf(fn); if (i >= 0) this.readyFns.splice(i, 1); }; }
  constructor(readonly node: Node, readonly opts: RegistryOptions) { mkdirSync(join(this.dir, 'cases'), { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'property'); }
  private get recFile() { return join(this.dir, 'records.json'); }
  private records(): Record<string, Rec> { return existsSync(this.recFile) ? JSON.parse(readFileSync(this.recFile, 'utf8')) : {}; }
  private saveRec(r: Rec) { writeFileSync(this.recFile, JSON.stringify({ ...this.records(), [r.property]: r }, null, 2)); }
  record(property: string): Rec | null { return this.records()[property] ?? null; }
  private caseFile(id: string) { return join(this.dir, 'cases', `${id.replace(':', '-')}.json`); }
  private case(id: string): Case | null { return existsSync(this.caseFile(id)) ? JSON.parse(readFileSync(this.caseFile(id), 'utf8')) as Case : null; }
  /** Case of a deal: at acceptance it is recorded by the offer, later — by the deal. */
  private caseFor(id: string): Case | null {
    const c = this.case(id);
    if (c) return c;
    const d = this.node.deals().deal(id as HashId), oc = d ? this.case(d.agreement.offer.id) : null;
    if (oc) this.saveCase(id, oc);
    return oc;
  }
  private saveCase(id: string, c: Case) { writeFileSync(this.caseFile(id), JSON.stringify(c, null, 2) + '\n'); }
  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the registry has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', REGISTRY_CLAIM]) };
  }
  private issue(owner: Did, r: { property: string; kind: Kind; description: string }): HeldDocument {
    const { document, disclosures } = draftDocument({ type: TITLE_TYPE, holder: owner, fields: { property: r.property, kind: r.kind, description: r.description }, ttlMs: 50 * 365 * 86_400_000, decoys: 2 });
    return { document: signDocument(this.node.keys, document), disclosures, signers: [this.passport()] };
  }

  /** First record: object and owner (a new building, a new car). The document goes to the owner. */
  enroll(owner: Did, r: { property: string; kind: Kind; description: string }): HeldDocument {
    if (this.record(r.property)) throw new Error('the object is already recorded');
    const title = this.issue(owner, r);
    this.saveRec({ ...r, owner, title, encumbrances: [], history: [{ owner, at: new Date().toISOString() }] });
    return title;
  }
  /** Record an encumbrance: a pledge — on the lender's application, an arrest — on a court warrant (checking the warrant is outside the example). */
  encumber(property: string, e: Omit<Encumbrance, 'at'>) {
    const r = this.record(property);
    if (!r) throw new Error('no such object');
    this.saveRec({ ...r, encumbrances: [...r.encumbrances, { ...e, at: new Date().toISOString() }] });
  }
  /** Lift an encumbrance — by the one who recorded it. */
  lift(property: string, kind: Encumbrance['kind'], by: Did) {
    const r = this.record(property);
    if (!r) throw new Error('no such object');
    this.saveRec({ ...r, encumbrances: r.encumbrances.filter(x => !(x.kind === kind && x.by === by)) });
  }
  statement(property: string): Statement {
    const r = this.record(property);
    if (!r) throw new AccordError('not_found', 'the registry has no such object');
    return { property: r.property, kind: r.kind, description: r.description, owner: r.owner, title: documentDigest(r.title.document), encumbrances: r.encumbrances, at: new Date().toISOString() };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { property?: unknown; price?: Money };
        const st = this.statement(String(b.property ?? ''));
        const price = b.price;
        if (!price || !Number.isSafeInteger(price.amount) || price.amount <= 0 || price.currency !== this.opts.fee.currency) throw new AccordError('bad_request', `price — an amount in ${this.opts.fee.currency}`);
        const terms: RegistryQuoteTerms = { statement: st, price, fee: this.opts.fee, duty: { amount: Math.floor(price.amount * this.opts.duty_bp / 10_000), currency: price.currency },
          term_ms: this.opts.term_ms, requires: { fields: this.opts.requires ?? ['human', 'anchor'] }, credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const sq0 = offer.quotes.find(x => x.issuer === offer.roles.seller)?.terms as Record<string, Json> | undefined;
        if (sq0?.warrant !== undefined) return this.acceptForeclosure(offer, ctx.myQuotes[0]);
        const lender = offer.roles.lender;
        const creditor = offer.roles.creditor;
        const want = saleRoles({ lender: !!lender, creditor: !!creditor });
        if (Object.keys(offer.roles).sort().join(',') !== want || offer.roles.registry !== this.did) throw new AccordError('forbidden', `roles: ${want}`);
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is missing');
        const qt = q.terms as unknown as RegistryQuoteTerms;
        const sq = offer.quotes.find(x => x.issuer === offer.roles.seller);
        if (!sq) throw new AccordError('forbidden', 'no seller quote');
        const st = sq.terms as unknown as SellerQuoteTerms;
        // the seller is the owner by the registry, right now; there are no encumbrances
        const r = this.record(qt.statement.property);
        if (!r || st.property !== r.property) throw new AccordError('forbidden', 'wrong object');
        if (r.owner !== offer.roles.seller) throw new AccordError('forbidden', 'the seller is not the owner by the registry');
        // the pledge of the bank whose debt is paid off from the price does not stop the transfer; any other encumbrance does
        if (lender && st.payoff?.lender !== lender) throw new AccordError('forbidden', 'the lender is not the one named by the seller');
        const blocking = r.encumbrances.filter(e => !(lender && e.kind === 'pledge' && e.by === lender));
        if (blocking.length) throw new AccordError('forbidden', `encumbrance: ${blocking.map(e => e.kind).join(', ')}`);
        if (lender && !r.encumbrances.some(e => e.kind === 'pledge' && e.by === lender)) throw new AccordError('forbidden', 'this bank has no pledge');
        if (st.price.amount !== qt.price.amount || st.price.currency !== qt.price.currency) throw new AccordError('forbidden', 'the price is not the one the state fee was calculated from');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (!samePlan(p.plan, salePlan(st, qt, !!creditor))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.registry !== qt.deal_key || JSON.stringify(p.pay_to?.registry) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'the registry key and address must be from the quote');
        // buyer — only the fields for the record, sealed for us
        const cred = await unseal(t.buyer_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        const v = verifyCredentialBundle(cred, offer.roles.buyer!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `buyer passport: ${v.errors.join('; ')}`);
        for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `the record needs the field ${f}`);
        this.saveCase(offer.id, { property: r.property, seller: offer.roles.seller!, buyer: offer.roles.buyer!, buyer_claims: Object.fromEntries(qt.requires.fields.map(f => [f, v.claims[f]!])), fee: false, duty: false, requested: false, ...(lender ? { lender, payoff: false } : {}), ...(creditor ? { creditor } : {}), ...(st.installments ? { seller_pledge: true } : {}) });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        // foreclosure sale: the proved amount of the buyer's deposit (the network checked the lower bound)
        if (e.kind === 'deposit' && e.change.role === 'buyer') {
          const c = this.caseFor(e.escrow);
          if (!c?.foreclosure) return;
          // the amount is over all of the buyer's deposits in the deal (not an increment): a repeated event after connecting does not double it
          const deposited = (this.node.party?.deal(e.escrow)?.deposits ?? []).filter(x => x.role === 'buyer').reduce((s, x) => s + x.min, 0);
          this.saveCase(e.escrow, { ...c, foreclosure: { ...c.foreclosure, deposited } });
          await this.maybe(e.escrow as HashId);
          return;
        }
        if (e.kind === 'fact') {
          const fc = e.change.fact as { event?: string; role?: string } | null;
          const c = fc?.event === PAYOFF_LOCKED ? this.caseFor(e.escrow) : null;
          if (!c?.lender || c.payoff || fc?.role !== 'lender') return;
          this.saveCase(e.escrow, { ...c, payoff: true });
          await this.maybe(e.escrow as HashId);
          return;
        }
        if (e.kind !== 'line' || e.line?.opening?.recipient.owner !== this.node.payTo().owner) return;
        const c = this.caseFor(e.escrow), d = this.node.deals().deal(e.escrow as HashId);
        if (!c || !d) return;
        const qt = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as RegistryQuoteTerms;
        const L = c.foreclosure ? FLINE : LINE;
        if (e.line.payout === L.fee && e.line.opening.cap === qt.fee.amount) c.fee = true;
        else if (e.line.payout === L.duty && e.line.opening.cap === qt.duty.amount) c.duty = true;
        else { this.opts.log?.(`transfer ${e.escrow}: the line has a wrong amount`); return; }
        this.saveCase(e.escrow, c);
        await this.maybe(e.escrow as HashId);
      },
    };
  }

  /** The owner's address and key — from the deal by which the object was recorded to them (the registry was a party to it). */
  ownerOf(property: string): { did: Did; pay_to: unknown } | null {
    const r = this.record(property), deal = r ? [...r.history].reverse().find(h => h.owner === r.owner)?.deal : undefined;
    const a = deal ? this.node.deals().deal(deal as HashId)?.agreement : undefined;
    const p = (a?.offer.terms as Record<string, Json> | undefined)?.payment as unknown as SalePayment | undefined;
    return a && p ? { did: a.offer.roles.buyer!, pay_to: p.pay_to.buyer } : null;
  }
  /** Foreclosure sale: the seller is a bank with a warrant in the registry; the remainder goes to the owner at their address from the purchase deal. */
  private async acceptForeclosure(offer: Offer, q: Quote | undefined) {
    if (Object.keys(offer.roles).sort().join(',') !== 'buyer,registry,seller' || offer.roles.registry !== this.did) throw new AccordError('forbidden', 'roles: seller, buyer, registry');
    if (!q) throw new AccordError('forbidden', 'our quote is missing');
    const qt = q.terms as unknown as RegistryQuoteTerms;
    const ft = offer.quotes.find(x => x.issuer === offer.roles.seller)!.terms as unknown as ForeclosureQuoteTerms;
    const r = this.record(qt.statement.property);
    if (!r || ft.property !== r.property) throw new AccordError('forbidden', 'wrong object');
    if (!r.encumbrances.some(e => e.kind === 'foreclosure' && e.by === offer.roles.seller)) throw new AccordError('forbidden', 'the seller has no right to sell by warrant');
    const other = r.encumbrances.filter(e => e.by !== offer.roles.seller);
    if (other.length) throw new AccordError('forbidden', `encumbrance: ${other.map(e => e.kind).join(', ')}`);
    if (ft.price.amount !== qt.price.amount) throw new AccordError('forbidden', 'the price is not the one the state fee was calculated from');
    const own = this.ownerOf(r.property), t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment | undefined;
    if (!own || own.did !== r.owner || ft.owner !== r.owner || JSON.stringify(own.pay_to) !== JSON.stringify(ft.owner_pay_to)) throw new AccordError('forbidden', 'the remainder does not go to the owner\'s address');
    if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
    if (!samePlan(p.plan, foreclosureSalePlan(ft, qt))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
    if (p.keys?.registry !== qt.deal_key || p.keys?.owner !== r.owner || JSON.stringify(p.pay_to?.registry) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
    const cred = await unseal(t.buyer_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
    const v = verifyCredentialBundle(cred, offer.roles.buyer!, this.opts.trust.view);
    if (!v.ok) throw new AccordError('forbidden', `buyer passport: ${v.errors.join('; ')}`);
    for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `the record needs the field ${f}`);
    this.saveCase(offer.id, { property: r.property, seller: offer.roles.seller!, buyer: offer.roles.buyer!, buyer_claims: Object.fromEntries(qt.requires.fields.map(f => [f, v.claims[f]!])),
      fee: false, duty: false, requested: false, foreclosure: { deposited: 0, need: ft.price.amount - (ft.credit?.amount ?? 0) + qt.duty.amount } });
  }

  /** The state fee and charge are paid in and the seller has applied — register at once (auto) or wait for a human check. */
  private async maybe(id: HashId) {
    const c = this.case(id);
    if (!c || !c.fee || !c.duty || !c.requested || c.done || (c.lender && !c.payoff)) return;
    if (c.foreclosure && c.foreclosure.deposited < c.foreclosure.need) return;
    this.opts.log?.(`transfer ${id}: everything is paid in, the seller has applied`);
    for (const fn of [...this.readyFns]) { try { fn(id); } catch { /* */ } }
    if (this.opts.auto) await this.register(id).catch(err => this.opts.log?.(`registration: ${(err as Error).message}`));
  }
  /** Ready for registration: state fee, charge and the seller's application. */
  ready(id: HashId): boolean { const c = this.case(id); return !!c && c.fee && c.duty && c.requested && !c.done && (!c.lender || !!c.payoff) && (!c.foreclosure || c.foreclosure.deposited >= c.foreclosure.need); }

  /**
   * Register the transfer: encumbrances are checked once more (any appeared — refusal), the old document is revoked in the network,
   * the new one is with the buyer, the fact registered has the digest of the new document.
   */
  async register(id: HashId) {
    const c = this.case(id);
    if (!c || !c.fee || !c.duty || !c.requested || (c.lender && !c.payoff) || (c.foreclosure && c.foreclosure.deposited < c.foreclosure.need)) throw new Error('not everything is paid in, or the seller\'s application or the pledge payoff is missing');
    if (c.done) throw new Error('already decided');
    const r = this.record(c.property)!;
    // in a foreclosure the bank sells: the owner is the borrower, the right to sell is the court warrant in the registry
    if (c.foreclosure ? !r.encumbrances.some(e => e.kind === 'foreclosure' && e.by === c.seller) : r.owner !== c.seller) return this.refuse(id, 'the seller is no longer the owner');
    // the bank's pledge is lifted right here — the payoff is locked and goes to the bank by this same fact
    const lifted = r.encumbrances.filter(e => !(c.lender && e.kind === 'pledge' && e.by === c.lender) && !(c.foreclosure && (e.kind === 'pledge' || e.kind === 'foreclosure') && e.by === c.seller));
    if (lifted.length) return this.refuse(id, `encumbrance: ${lifted.map(e => `${e.kind} — ${e.note}`).join('; ')}`);
    const rv = await this.node.party!.client.send('document.revoke', documentRevokeBody(r.title.document));
    if (!rv.ok) throw new Error(`revocation of the previous document: ${rv.error}`);
    const title = this.issue(c.buyer, r);
    // purchase on credit: the pledge of the buyer's bank — by the same record
    const pledged = [...(c.creditor ? [{ kind: 'pledge' as const, by: c.creditor, note: 'purchase credit', at: new Date().toISOString() }] : []),
      ...(c.seller_pledge ? [{ kind: 'pledge' as const, by: c.seller, note: 'seller installments', at: new Date().toISOString() }] : [])];
    this.saveRec({ ...r, owner: c.buyer, title, encumbrances: pledged, history: [...r.history, { owner: c.buyer, at: new Date().toISOString(), deal: id }] });
    const f = await this.node.fact(id, 'registered', { about: documentDigest(title.document) }, 'registry');
    this.saveCase(id, { ...c, done: 'registered' });
    this.opts.log?.(f.ok ? `transfer ${id}: ${c.property} recorded to the buyer` : `registration fact: ${f.error}`);
    return f;
  }
  /** Refuse with a reason: everything goes back to the buyer. */
  async refuse(id: HashId, reason: string) {
    const c = this.case(id);
    if (c) this.saveCase(id, { ...c, done: 'refused' });
    this.opts.log?.(`transfer ${id}: refused — ${reason}`);
    return this.node.fact(id, 'refused', { reason }, 'registry');
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // the seller's application: the price is locked (only the seller sees its amount), asks to record the transfer
      'property.register': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const c = this.caseFor(id);
        if (!c || c.seller !== env.from) throw new AccordError('forbidden', 'the application must come from the seller in this deal');
        this.saveCase(id, { ...c, requested: true });
        void this.maybe(id);
        return replyTo(this.node.keys, env, { type: 'property.register', body: { accepted: true, term_ms: this.opts.term_ms } });
      },
      // court warrant for foreclosure (ADR 0083): the lender may sell the item itself
      'property.foreclose': async env => {
        const v = verifyWarrant((env.body as { warrant?: unknown } | null)?.warrant);
        if (!v.ok) throw new AccordError('forbidden', v.errors.join('; '));
        const w = v.warrant, o = w.scope.order;
        if (!(this.opts.courts ?? []).includes(w.issuer) || w.to !== this.did) throw new AccordError('forbidden', 'the warrant is not for us or not from a court we answer to');
        if (o?.action !== FORECLOSE || o.for !== env.from) throw new AccordError('forbidden', 'the warrant is not for a foreclosure in favour of the sender');
        const r = this.record(o.object);
        if (!r || !r.encumbrances.some(e => e.kind === 'pledge' && e.by === env.from)) throw new AccordError('forbidden', 'the sender has no pledge on this object');
        if (!r.encumbrances.some(e => e.kind === 'foreclosure' && e.by === env.from)) this.encumber(r.property, { kind: 'foreclosure', by: env.from, note: `warrant ${v.id}` });
        this.opts.log?.(`${r.property}: foreclosure by warrant ${v.id}`);
        return replyTo(this.node.keys, env, { type: 'property.foreclose', body: { accepted: true, warrant: v.id, statement: this.statement(r.property) as unknown as Json } });
      },
      // the lender lifts its pledge (the loan is repaid): only the sender's pledge is lifted
      'property.lift': async env => {
        const b = (env.body ?? {}) as { property?: unknown; kind?: unknown };
        const r = this.record(String(b.property ?? ''));
        if (!r || b.kind !== 'pledge' || !r.encumbrances.some(e => e.kind === 'pledge' && e.by === env.from)) throw new AccordError('forbidden', 'you have no pledge on this object');
        this.lift(r.property, 'pledge', env.from);
        return replyTo(this.node.keys, env, { type: 'property.lift', body: { lifted: true } });
      },
      // the owner collects their title document
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: Object.values(this.records()).filter(r => r.owner === env.from).map(r => r.title) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}
