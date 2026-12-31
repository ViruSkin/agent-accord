// Example: an insurer of things, homes and trips (profile insurance/v0, ADR 0170). A policy starts only when the statement of promises with it has
// been accepted by the network: more than the reserve can bear cannot be sold. A claim is decided at once by the rules of the policy and paid by a
// deal of its own; a refusal has a reason, and in a dispute the insurer puts up what is left of the limit.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, draftDocument, offerId, selectDisclosures, signDocument, unseal, verifyDocumentPresentation, withoutSeat, writeJson, type Did, type HashId, type HeldDocument, type Json, type PresentationBody, type TrustView } from 'accord-core';
import { documentRevocation, seatOf, type DealEvent, type Owed } from '../../../accord-chain/src/index.ts';
import { Reserve, acceptedUntil, type DealBehavior, type Node } from '../../../accord-node/src/index.ts';
import { DAMAGE_DOC, DEFAULT_FEE_CAP, INSURER_CLAIM, MAX_PARTS, PAYOUT, PROFILE, checkArbiter, coverOf, owed, payoutPlan, policyPlan, rulesError, same, type Claim, type DamageFields, type Money, type Payment, type PayoutTerms, type PlanParams, type PolicyTerms, type Rule } from './profile.ts';

/** A product: what may be insured by it and on what terms. ask — what the insured wants (the object, the trip); null — we do not insure it. */
export interface Product { code: string; offer(ask: Record<string, Json>): { object: string; rules: Rule[]; limit: number; premium: number; plan: PlanParams } | null }
export interface InsurerOptions { chains: Did[]; arbiters: Did[]; currency: string; products: Product[]; trust: () => TrustView; log?: (s: string) => void }
interface Policy { insured: Did; terms: PolicyTerms; funded_at: number; covered_at?: number; cancelled?: number;
  /** Paid and promised claims by what proves them: one event is paid once. until — accepted, but not concluded yet. */ claims: Record<string, { amount: number; deal: string; until?: number }> }

export class PolicyInsurer {
  readonly reserve: Reserve;
  private busy = new Set<string>();
  constructor(readonly node: Node, readonly opts: InsurerOptions) {
    mkdirSync(this.dir, { recursive: true });
    this.reserve = new Reserve(node, () => this.promises(), s => opts.log?.(s));
  }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'policies'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  policy(id: string): Policy | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Policy : null; }
  private save(id: string, p: Policy) { writeJson(this.file(id), p); }
  private paid(p: Policy, except?: string) { return Object.entries(p.claims).filter(([k, c]) => k !== except && (c.until === undefined || c.until > Date.now())).reduce((s, [, c]) => s + c.amount, 0); }
  private cover(p: Policy) { return coverOf(p.terms.plan, p.funded_at, p.covered_at ?? Infinity, p.cancelled); }
  /** What is left of the limit of every policy, until nothing can be claimed under it. */
  private promises(): Owed[] {
    return readdirSync(this.dir).map(n => ({ id: n.replace(/\.json$/, '').replace('-', ':'), p: JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as Policy }))
      .filter(({ id, p }) => !this.node.closure(id) && coverOf(p.terms.plan, p.funded_at, 0, p.cancelled).until + p.terms.plan.claim_ms > Date.now())
      .map(({ id, p }) => ({ deal: id as HashId, amount: Math.max(0, p.terms.limit.amount - Object.values(p.claims).filter(c => c.until === undefined).reduce((s, c) => s + c.amount, 0)) }));
  }
  private passport(): Json {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('unavailable', 'the insurer has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['organization', 'legal_name', INSURER_CLAIM]) } as unknown as Json;
  }

  /** The decision on a claim by the rules of the policy: how much, and by what it is recognized the second time. */
  private async decide(from: Did, claim: Claim): Promise<{ policy: Policy; ref: string; amount: number }> {
    const no = (m: string) => new AccordError('refused', m), p = this.policy(String(claim?.policy));
    if (!p || p.insured !== from || !p.covered_at || this.node.closure(claim.policy)) throw no('there is no such policy');
    const rule = p.terms.rules.find(r => r.kind === claim.kind);
    if (!rule) throw no('the policy does not insure against this');
    let proof: { at: number; value: number }, ref: string;
    if ('posted' in rule) {
      const f = await this.node.party!.client.proven(['posted', rule.posted.by, rule.posted.topic]) as unknown as { values: Record<string, number>; at: number } | null;
      if (!f) throw no('nothing has been posted yet');
      proof = { at: f.at, value: f.values[rule.posted.field] ?? 0 }; ref = rule.posted.topic;
    } else {
      const d = verifyDocumentPresentation(claim.document, from, this.opts.trust());
      if (!d.ok) throw no(`the document: ${d.errors.join('; ')}`);
      const f = d.fields as unknown as DamageFields;
      if (d.document.type !== DAMAGE_DOC || !d.document.sigs.some(s => rule.assessors.includes(s.by))) throw no('a document of an assessor named in the policy is needed');
      if (f.policy !== claim.policy || f.kind !== rule.kind || f.damage?.currency !== p.terms.limit.currency || !Number.isSafeInteger(f.damage.amount)) throw no('the document is not about this policy');
      if (await documentRevocation(this.node.party!.client, d.document)) throw no('the document is revoked');
      proof = { at: Date.parse(f.at), value: f.damage.amount }; ref = d.document.id;
    }
    const before = p.claims[ref];
    if (before && (before.until === undefined || before.until > Date.now())) throw no('this has already been paid');
    const x = owed(p.terms, rule, proof, this.cover(p), this.paid(p, ref));
    if (!x.amount) throw no(x.reason!);
    return { policy: p, ref, amount: x.amount };
  }

  behavior(): DealBehavior {
    const o = this.opts, m = (amount: number): Money => ({ amount, currency: o.currency });
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { product?: unknown; ask?: Record<string, Json>; claim?: unknown }, mine = { deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        if (b.claim !== undefined) {
          const claim = await unseal(b.claim as never, this.node.keys).catch(() => null) as unknown as Claim | null, d = await this.decide(req.from, claim!);
          return { profile: PROFILE, terms: { what: 'payout', policy: claim!.policy, ref: d.ref, amount: m(d.amount), ...mine } satisfies PayoutTerms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        const x = o.products.find(p => p.code === b.product)?.offer(b.ask ?? {});
        if (!x) throw new AccordError('not_offered', 'we do not insure this');
        if (rulesError(x.rules) || x.plan.parts < 1 || x.plan.parts > MAX_PARTS) throw new AccordError('unavailable', 'the product is set up wrong');
        const terms: PolicyTerms = { what: 'policy', object: x.object, rules: x.rules, limit: m(x.limit), premium: m(x.premium), plan: x.plan, reserve: this.reserve.id, credential: this.passport(),
          arbiters: [...o.arbiters], arbiter_fee_cap: DEFAULT_FEE_CAP, require_arbiter: true, ...mine };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const no = (s: string) => new AccordError('forbidden', s), q = ctx.myQuotes[0], qt = q?.terms as unknown as PolicyTerms | PayoutTerms | undefined, p = (offer.terms as unknown as { payment?: Payment }).payment;
        if (!q || !qt || ctx.roles.join() !== 'insurer' || Object.keys(offer.roles).sort().join() !== 'insured,insurer') throw no('roles: insured and insurer, with our quote');
        if (!p || p.mode !== 'chain-escrow' || !o.chains.includes(p.chain) || p.currency !== o.currency || p.keys?.insurer !== qt.deal_key || !p.keys.insured || !p.pay_to?.insured || !same(p.pay_to.insurer, qt.pay_to)) throw no('the payment is not by the quote');
        if (qt.what === 'policy') {
          try { checkArbiter(offer, q, o.arbiters); } catch (e) { throw no((e as Error).message); }
          if (!same(withoutSeat(p.plan), policyPlan(qt.plan))) throw no(`the payment plan does not follow profile ${PROFILE}`);
          return;
        }
        if (!same(p.plan, payoutPlan())) throw no(`the payment plan does not follow profile ${PROFILE}`);
        const pol = this.policy(qt.policy), before = pol?.claims[qt.ref];
        if (!pol || pol.insured !== offer.roles.insured) throw no('there is no such policy');
        // two offers for one event: the first one takes it
        if ((before && (before.until === undefined || before.until > Date.now())) || this.paid(pol) + qt.amount.amount > pol.terms.limit.amount) throw new AccordError('conflict', 'this has already been paid');
        this.save(qt.policy, { ...pol, claims: { ...pol.claims, [qt.ref]: { amount: qt.amount.amount, deal: offerId(offer), until: acceptedUntil(offer) } } });
      },
      concluded: async a => {
        const qt = a.offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as PayoutTerms | undefined, id = offerId(a.offer), pol = qt?.what === 'payout' ? this.policy(qt.policy) : null;
        if (!pol || pol.claims[qt!.ref]?.deal !== id) return;
        this.save(qt!.policy, { ...pol, claims: { ...pol.claims, [qt!.ref]: { amount: qt!.amount.amount, deal: id } } });
        void this.pay(id).then(() => this.reserve.state()).catch(e => o.log?.(`claim ${id}: ${(e as Error).message}`));
      },
      replay: true,
      escrow: e => this.onEvent(e).catch(err => o.log?.(`policy ${e.escrow}: ${(err as Error).message}`)),
    };
  }

  private async onEvent(e: DealEvent): Promise<void> {
    const id = e.escrow as HashId, offer = this.node.deals().deal(id)?.agreement.offer, t = offer?.quotes.find(x => x.issuer === this.did)?.terms as unknown as PolicyTerms | undefined;
    if (!offer || t?.what !== 'policy') return;
    if (e.kind === 'line' && e.line?.payout === t.plan.parts - 1) return this.start(id, offer.roles.insured!, t);
    if (e.kind === 'closed' && this.policy(id)) return this.reserve.state();
    const f = e.kind === 'fact' ? e.change.fact as unknown as { event: string; role: string; at: number | string } : null;
    if (f?.role !== 'insured' || !e.first) return;
    const p = this.policy(id);
    if (f.event === 'cancel' && p && p.cancelled === undefined) { this.save(id, { ...p, cancelled: Date.now() }); await this.reserve.state(); }
    if (f.event === 'disputed' && p && !this.node.hasLine(id, PAYOUT.contested(t.plan), 'insurer')) {
      const pay = (offer.terms as unknown as { payment: Payment }).payment, seat = seatOf(offer)!, left = t.limit.amount - this.paid(p);
      const r = await this.node.deposit(id, 'insurer', t.limit.currency, [...(left > 0 ? [{ payout: PAYOUT.contested(t.plan), cap: left, to: pay.pay_to.insured! }] : []), { payout: PAYOUT.arbiter(t.plan), cap: seat.fee.amount, to: seat.pay_to }]);
      this.opts.log?.(r.ok ? `policy ${id}: the disputed sum is put up` : `policy ${id}: not put up: ${r.error}`);
    }
  }
  /** The premium is locked: first the statement with this policy, then the cover. Too much for the reserve — the premium goes back. */
  private async start(id: HashId, insured: Did, t: PolicyTerms) {
    const d = this.node.party!.deal(id);
    if (!d || d.closed || this.busy.has(id) || this.node.hasFact(id, 'covered', 'insurer') || this.node.hasFact(id, 'cancel', 'insurer')) return;
    this.busy.add(id);
    try {
      const mine = Array.from({ length: t.plan.parts }, (_, k) => d.lines.find(l => l?.payout === PAYOUT.part(k)));
      if (!mine.every(l => l?.opening && this.node.paysUs(l.opening.recipient.owner) && l.opening.cap === t.premium.amount && l.opening.currency === t.premium.currency)) throw new Error('the premium is not by the quote');
      const p: Policy = this.policy(id) ?? { insured, terms: t, funded_at: d.funded_at!, claims: {} };
      this.save(id, p);
      try { await this.reserve.state(); } catch (e) { this.save(id, { ...p, cancelled: 0, terms: { ...t, limit: { ...t.limit, amount: 0 } } }); await this.node.fact(id, 'cancel', { reason: 'no room in the reserve' }, 'insurer'); throw e; }
      this.save(id, { ...p, covered_at: Date.now() });
      const r = await this.node.fact(id, 'covered', {}, 'insurer');
      if (!r.ok) throw new Error(r.error ?? 'not covered');
    } finally { this.busy.delete(id); }
  }
  /** Lock the payment of a claim: it is the insured's at once. */
  private async pay(id: HashId) {
    const d = this.node.deals().deal(id), party = this.node.party;
    if (!d || d.status !== 'concluded' || !party || party.deal(id) || this.node.closure(id) || this.busy.has(id)) return;
    this.busy.add(id);
    try {
      const p = (d.agreement.offer.terms as unknown as { payment: Payment }).payment, t = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as PayoutTerms;
      const r = await party.lock(id, { plan: p.plan, keys: p.keys, currency: p.currency, lines: [{ cap: t.amount.amount, to: p.pay_to.insured! }] });
      if (!r.ok) throw new Error(r.error ?? 'not paid');
    } finally { this.busy.delete(id); }
  }
  /** After a restart: the statement in time, and what was promised but not paid. */
  async resume(): Promise<void> {
    this.reserve.resume();
    for (const n of readdirSync(this.dir)) for (const c of Object.values((JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as Policy).claims)) if (c.until === undefined) await this.pay(c.deal as HashId).catch(e => this.opts.log?.((e as Error).message));
  }
  stop() { this.reserve.stop(); }
}

/** An independent assessor (a node with a passport): the document about the damage, for one policy. */
export function assess(assessor: Node, holder: Did, f: DamageFields, ttlMs = 30 * 86_400_000): HeldDocument {
  const c = assessor.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('the assessor has no passport');
  const { document, disclosures } = draftDocument({ type: DAMAGE_DOC, holder, fields: f as unknown as Record<string, Json>, ttlMs });
  const signer: PresentationBody = { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['organization', 'legal_name']) };
  return { document: signDocument(assessor.keys, document), disclosures, signers: [signer] };
}
