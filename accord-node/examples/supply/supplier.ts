// Example of a supplier's node (ADR 0167, profile supply/v0): hears of new tenders at once, bids with a price and promises, shows only
// the claims a tender asks for, concludes the contract it has won, shows a sample, brings the batches.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, blobId, createEnvelope, dealKeyBinding, HttpChannel, MT_INDEXER_QUERY_MATCH, MT_INDEXER_QUERY_WATCH, MT_INDEXER_RESULTS, MT_INDEXER_SEARCH, readJson, replyTo, request, seal, selectDisclosures, subscribeStream, toB64u, unseal, verifyQueryMatch, verifySearchResults, writeJson,
  type ArbiterFeeCap, type AuctionLot, type Bidder, type BidValues, type Did, type Filter, type HashId, type Json, type MessageHandler, type Offer, type ProximityLink, type SearchQuery, type TrustFeed } from 'accord-core';
import { checkLot, seatOf, type ArbiterRules, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { nodeBidder } from '../../src/auction.ts';
import { PROFILE, SCHEMA, RT_TENDER, RT_SUPPLIER, RT_ANSWER, MT_ACT, MT_ASK, MT_CONSENT, MT_RECEIVED, MT_SUBCONTRACT, OWNERS, CONTRACT, DEFAULT_FEE_CAP, LEAD, aboutHash, actHash, batchArbiter, batchLines, batchPlan, contractPlan, contractPrice, commonOwner, dueAt, extraErrors, handedOver, indexed, isLow, leadOf, planIs, priceOf, readIndex, requirementError, same, shareOf, signedNote, tenderErrors,
  type BatchQuoteTerms, type ContractPrice, type ContractQuoteTerms, type Evidence, type PastDeal, type SupplyAct, type SupplyPayment, type TenderAbout } from './profile.ts';

export interface SupplierOptions {
  chains: Did[];
  /** Trusted arbiters (a live list). */
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Whom we trust to issue passports: without it a contract in the name of an enterprise cannot be checked and is refused. */
  trust?: TrustFeed;
  /** Another supplier asks us to be its subcontractor in this tender; without it — never. */
  joins?: (from: Did, about: TenderAbout, part: string) => boolean | Promise<boolean>;
  /** We have won and the buyer is silent: we dispute before the bid deposit is lost. false — only a line in the log. */
  dispute_silence?: boolean;
  /** The giver's side of parcels a buyer has collected (recipientBehavior of parcel/v0 with nodeSender): gives — whether we have something for this buyer. */
  parcels?: (gives: (buyer: Did) => boolean) => DealBehavior;
  log?: (s: string) => void;
}
export interface FoundTender { organizer: Did; url: string; lot: AuctionLot; about: TenderAbout }
interface MyTender { lot: AuctionLot; deal: HashId; /** the result came and we have won: until when we wait for the contract */ wait?: number; /** buyer → contract */ contracts?: Record<string, HashId> }
interface Contract { lot: string; slot: number; lead: number; price: ContractPrice; buyer: Did; url: string; acts: SupplyAct[]; files: Record<string, string>; batches: Record<number, HashId[]>; /** Subcontractors the buyer has agreed to: who → what part. */ subs?: Record<string, string> }
interface Saved { tenders: Record<string, MyTender>; contracts: Record<string, Contract>; batchOf: Record<string, { contract: HashId; batch: number; quantity: number[]; sample?: string; /** a delivery service brings it: the parcel and the act the buyer signs for */ shipped?: { parcel: HashId; about: string } }> }

export class Supplier {
  readonly bidder: Bidder;
  private readonly s: Saved;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fns = new Set<() => void>();
  private readonly busy = new Set<string>();
  constructor(readonly node: Node, readonly opts: SupplierOptions) {
    mkdirSync(this.dir, { recursive: true });
    this.s = existsSync(this.file) ? readJson<Saved>(this.file, null as never) : { tenders: {}, contracts: {}, batchOf: {} };
    this.bidder = nodeBidder(node);
    this.bidder.onOutcome(o => {
      const e = Object.values(this.s.tenders).find(t => t.deal === o.deal);
      if (!e || !o.ok || !o.won) return;
      e.wait = Date.now() + Math.floor(e.lot.pay_ms * 3 / 4); this.save(); this.arm(e);
    });
    for (const t of Object.values(this.s.tenders)) if (t.wait && !this.concluded(t)) this.arm(t);
    this.bidder.resume();
  }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'supply'); }
  private get file() { return join(this.dir, 'supply.json'); }
  private save() { writeJson(this.file, this.s); for (const f of [...this.fns]) f(); }
  /** Something of ours has changed: a contract is concluded, a batch is paid. */
  until<T>(get: () => T | null | undefined | false): Promise<T> {
    return new Promise(r => { const look = () => { const v = get(); if (v) { this.fns.delete(look); r(v); } }; this.fns.add(look); look(); });
  }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); this.bidder.stop(); }
  contracts(): Record<string, Contract> { return this.s.contracts; }
  /** Deals of a batch: more than one if an earlier one has fallen through. */
  batch(contract: HashId, k: number): HashId | undefined { return this.s.contracts[contract]?.batches[k]?.at(-1); }

  /** The organizer has concluded its contract (in a joint tender the others follow it). */
  private concluded(t: MyTender): boolean { const b = this.bidder.bid(t.deal); return !!b && !!t.contracts?.[b.organizer]; }
  /** Won, and the buyer does not come for the contract: at the end of the time the deposit would go to them as if we had backed out. */
  private arm(t: MyTender) {
    clearTimeout(this.timers.get(t.lot.lot));
    this.timers.set(t.lot.lot, setTimeout(() => {
      this.timers.delete(t.lot.lot);
      if (this.concluded(t)) return;
      this.opts.log?.(`tender ${t.lot.lot}: we have won, but the buyer does not conclude the contract`);
      if (this.opts.dispute_silence === false) return;
      void this.bidder.dispute(t.deal, 'the bid has won, we are ready, the organizer does not conclude the contract').catch(e => this.opts.log?.(`tender ${t.lot.lot}: dispute: ${(e as Error).message}`));
    }, Math.max(0, t.wait! - Date.now())));
  }

  // ---------- tenders ----------

  /** Our card at a tender board. */
  publish(indexer: Did, card: { name: string; categories: string[]; description?: string }) { return this.node.publish(indexer, SCHEMA, RT_SUPPLIER, card as unknown as Json); }

  /** Records of a tender board by a query: those there now and every new one at the moment it is published. */
  private stream(indexer: Did, type: string, filters: Filter[], take: (h: { id: string; author: Did; url: string | null; body: Json }) => void): { close(): void; ready: Promise<void> } {
    const ix = this.node.indexer(indexer), schema = this.node.schema(indexer, SCHEMA), seen = new Set<string>();
    const query = { v: 0, schema: schema.id, type, filters } as SearchQuery;
    const one = (h: { id: string; author: Did; url: string | null; record: { body: Json } }) => { if (seen.has(h.id)) return; seen.add(h.id); take({ ...h, body: h.record.body }); };
    const sub = subscribeStream(ix.url, this.node.keys, indexer, MT_INDEXER_QUERY_WATCH, query as unknown as Json, { keep: true, onEvent: env => {
      if (env.type !== MT_INDEXER_QUERY_MATCH) return;
      const v = verifyQueryMatch(env.body, { query, schema: schema.body });
      if (v.ok) one(v.hit as never);
    } });
    const ready = sub.ready.then(async () => {
      const r = await request(new HttpChannel(ix.url), this.node.keys, createEnvelope(this.node.keys, { to: indexer, type: MT_INDEXER_SEARCH, body: query as unknown as Json }), MT_INDEXER_RESULTS);
      const v = verifySearchResults(r.body, { indexer, query, schema: schema.body });
      if (v.ok) for (const h of v.hits) one(h as never);
    });
    return { close: () => sub.close(), ready };
  }
  /** Tenders of an indexer: those open now and every new one at the moment it is published. */
  watchTenders(indexer: Did, filters: Filter[], fn: (t: FoundTender) => void) {
    return this.stream(indexer, RT_TENDER, filters, h => {
      const lot = readLot(h.body);
      if (!h.url || !lot || tenderErrors(lot).length || Date.parse(lot.closes_at) <= Date.now()) return;
      fn({ organizer: h.author, url: h.url, lot, about: lot.about as unknown as TenderAbout });
    });
  }
  /** Ask the buyer about a tender: the answer comes to everybody, without our name. */
  async ask(t: FoundTender, text: string): Promise<void> { await request(new HttpChannel(t.url), this.node.keys, createEnvelope(this.node.keys, { to: t.organizer, type: MT_ASK, body: { lot: t.lot.lot, text } }), MT_ASK); }
  /** Answers of the buyer to all questions about a tender. */
  watchAnswers(indexer: Did, t: FoundTender, fn: (a: { question: string; answer: string }) => void) {
    return this.stream(indexer, RT_ANSWER, [{ path: 'tender', op: 'eq', value: t.lot.lot }], h => { const b = h.body as unknown as { question: string; answer: string }; if (h.author === t.organizer) fn({ question: b.question, answer: b.answer }); });
  }
  private claims(): Record<string, Json> { return Object.fromEntries((this.node.credentialState()?.disclosures ?? []).map(d => [d.name, d.value])); }
  /** Our closed deals without a refund and a lost dispute, with the proof that they are ours. The other sides are not named. */
  async pastDeals(n: number, since = 0): Promise<PastDeal[]> {
    const out: PastDeal[] = [];
    for (const d of this.node.deals().deals()) {
      if (out.length >= n) break;
      const q = d.agreement.offer.quotes.find(x => x.issuer === this.did), link = q && dealKeyBinding(q), role = Object.entries(d.agreement.offer.roles).find(([, x]) => x === this.did)?.[0];
      const c = this.node.closure(d.id) as unknown as { refunded?: boolean; forfeit?: string[]; closed_at: number } | null;
      if (!link || !role || !c || c.refunded || c.forfeit?.includes(role) || c.closed_at < since) continue;
      out.push({ cert: await this.node.party!.closureCert(d.id), link });
    }
    return out;
  }
  /** The claims a tender asks for and our name, sealed for the buyer. */
  private async evidence(a: Pick<TenderAbout, 'require' | 'experience'>, organizer: Did, proposal?: Evidence['proposal']): Promise<Json> {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('the supplier has no passport');
    const e: Evidence = { passport: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['organization', 'legal_name', OWNERS, ...a.require.map(r => r.claim)]) },
      ...(a.experience ? { deals: await this.pastDeals(a.experience.deals, a.experience.within_ms ? Date.now() - a.experience.within_ms : 0) } : {}), ...(proposal ? { proposal } : {}) };
    return await seal(e as unknown as Json, [organizer, this.did]) as unknown as Json;
  }
  /**
   * A bid: the price of `per` units and the promises by the criteria. Before that — the lot is the one published, and our passport has what is required (force — bid
   * anyway: a public buyer must then refuse with a reason).
   */
  async bid(t: FoundTender, o: { price: number; values?: BidValues; chain: { did: Did; url: string }; arbiters: { trusted: { did: Did; url: string }[] }; /** What the commission judges: it must not name us. */ proposal?: { text: string; files?: { name: string; data: Uint8Array }[] }; force?: boolean }): Promise<HashId> {
    const c = await this.bidder.quoteLot({ organizer: t.organizer, url: t.url, lot: t.lot.lot }), bad = tenderErrors(c.terms.lot);
    if (bad.length) throw new Error(`the tender: ${bad.join('; ')}`);
    if (!same(c.terms.lot, t.lot)) throw new Error('the terms of the tender are not the ones published');
    const claims = this.claims(), no = t.about.owners && commonOwner(t.about.owners, claims[OWNERS]) ? 'a common owner with the buyer' : requirementError(t.about.require, claims);
    if (t.lot.judges && !o.proposal) throw new Error('a proposal for the commission is required');
    if (no && !o.force) throw new Error(`we do not meet the requirements: ${no}`);
    const deal = await this.bidder.place(c, { amount: o.price, chain: o.chain, arbiters: o.arbiters, ...(o.values ? { values: o.values } : {}), evidence: await this.evidence(t.about, t.organizer, o.proposal && { text: o.proposal.text, files: (o.proposal.files ?? []).map(x => ({ name: x.name, data: toB64u(x.data) })) }) });
    this.s.tenders[t.lot.lot] = { lot: t.lot, deal }; this.save();
    return deal;
  }

  /** We were not admitted to a public tender and do not agree: the arbiter sees the rules, the refusal and what we have shown. */
  async disputeRefusal(lot: string, reason: string) {
    const t = this.s.tenders[lot];
    if (!t) throw new Error('we did not bid in this tender');
    await this.bidder.dispute(t.deal, reason);
    return this.node.showArbiter(t.deal, ['evidence'], 'what we have shown to the buyer');
  }

  // ---------- quotes and acceptance ----------

  private async base(reqId: string, buyer: Did, claims: string[], price: Json) {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the supplier has no passport');
    return { credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['organization', 'legal_name', ...claims]) }, arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true as const,
      deal_key: this.node.dealKey(`quote:${reqId}`), pay_to: this.node.payTo(), price: await seal(price, [buyer, this.did]) as unknown as Json };
  }
  private lotOf(c: Contract): { lot: AuctionLot; about: TenderAbout } { const lot = this.s.tenders[c.lot]!.lot; return { lot, about: lot.about as unknown as TenderAbout }; }
  private facts(id: string) { return this.node.party?.deal(id)?.facts ?? []; }
  /** When the schedule starts: the sample is approved, without a sample — the contract is locked. */
  private start(id: HashId, a: TenderAbout): number | null {
    if (!a.sample_ms) return this.node.party?.deal(id)?.funded_at ?? null;
    const ok = this.facts(id).find(f => f.event === 'approved' && f.role === 'buyer');
    return ok ? Date.parse(ok.at) : null;
  }
  private approved(id: HashId): string | undefined { return (this.facts(id).find(f => f.event === 'approved' && f.role === 'buyer')?.data as { about?: string } | undefined)?.about; }

  /** A deal of a batch that has not fallen through. */
  private live(id: HashId | undefined): boolean { const d = id && this.node.party?.deal(id); return !!id && !(d && d.closed && (d.closure as { refunded?: boolean } | null)?.refunded); }
  /** Quantities ordered above the contract so far. */
  private extras(c: Contract, a: TenderAbout): number[][] { return Object.entries(c.batches).filter(([k, l]) => Number(k) >= a.batches.count && this.live(l.at(-1))).map(([, l]) => this.s.batchOf[l.at(-1)!]!.quantity); }

  behavior(): DealBehavior {
    const parcels = this.opts.parcels?.(buyer => Object.entries(this.s.contracts).some(([id, c]) => c.buyer === buyer && this.lotOf(c).about.delivery === 'buyer' && this.node.party?.deal(id)?.closed === false));
    return {
      ...(this.opts.trust ? { powers: this.node.powerCheck(() => this.opts.trust!.view) } : {}),
      quote: async (req, ...x) => {
        if (parcels && (req.body as { weight_g?: unknown } | null)?.weight_g !== undefined) return parcels.quote!(req, ...x);
        const b = (req.body ?? {}) as { tender?: unknown; contract?: unknown; batch?: unknown; extra?: unknown };
        if (typeof b.tender === 'string') {
          const w = this.bidder.won(b.tender), t = this.s.tenders[b.tender];
          const a = t?.lot.about as unknown as TenderAbout, slot = w?.bid.slot ?? 0;
          if (!w || !t || (a.buyers ? !a.buyers.some(x => x.did === req.from) : w.bid.organizer !== req.from)) throw new AccordError('forbidden', 'we did not win this tender of yours');
          if (t.contracts?.[req.from]) throw new AccordError('conflict', 'the contract is already concluded');
          const terms: ContractQuoteTerms = { kind: 'contract', tender: t.lot.lot, about: aboutHash(t.lot), bid: w.deal as HashId, slot, lead_ms: leadOf(a, w.bid.values), ...(w.bid.values ? { values: w.bid.values } : {}),
            ...await this.base(req.id, req.from, a.require.map(r => r.claim), contractPrice(a, slot, t.lot.currency, w.bid, isLow(a, w.bid.result!, w.deal), req.from) as unknown as Json) };
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        const c = typeof b.contract === 'string' ? this.s.contracts[b.contract] : undefined, id = b.contract as HashId, more = b.extra as number[] | undefined;
        if (!c || c.buyer !== req.from) throw new AccordError('forbidden', 'we have no such contract with you');
        const { about: a } = this.lotOf(c), extras = this.extras(c, a), k = more === undefined ? Number(b.batch) : a.batches.count + extras.length, start = this.start(id, a), sample = this.approved(id);
        const bad = more === undefined ? [] : extraErrors(a, c.slot, c.buyer, extras, more), q = more ?? shareOf(a, c.slot, c.buyer)[k];
        if (bad.length) throw new AccordError('forbidden', bad[0]!);
        if (!Number.isSafeInteger(k) || q === undefined) throw new AccordError('bad_request', 'there is no such batch in the contract');
        if (this.node.party?.deal(id)?.closed !== false) throw new AccordError('forbidden', 'the contract is over');
        if (start === null) throw new AccordError('conflict', 'first the sample is approved');
        if (more === undefined && k > 0 && !this.batch(id, k - 1)) throw new AccordError('conflict', 'the batches are ordered one after another');
        if (this.live(this.batch(id, k))) throw new AccordError('conflict', 'this batch is already ordered');
        const index = a.index ? await readIndex(this.node.party!.client as never, a) : undefined, sum = priceOf(a, c.price.per_prices, q);
        const terms: BatchQuoteTerms = { kind: 'batch', contract: id, batch: k, quantity: q, due_at: more === undefined ? dueAt(a, c.lead, start, k, Date.now()) : Date.now() + c.lead, ...(more ? { extra: true } : {}), ...(index ? { index } : {}), ...(sample ? { sample } : {}),
          ...await this.base(req.id, req.from, a.require.map(r => r.claim), { currency: c.price.currency, total: index ? indexed(a, sum, index.value) : sum }) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (parcels && offer.profile === 'parcel/v0') return parcels.accept!(offer, ctx);
        if (ctx.roles.length !== 1 || ctx.roles[0] !== 'supplier' || Object.keys(offer.roles).sort().join(',') !== 'buyer,supplier') throw new AccordError('forbidden', 'roles: buyer and supplier, we are the supplier');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as ContractQuoteTerms | BatchQuoteTerms, p = (offer.terms as unknown as { payment?: SupplyPayment }).payment;
        const c = qt.kind === 'batch' ? this.s.contracts[qt.contract]! : null, lot = c ? this.lotOf(c).lot : this.s.tenders[(qt as ContractQuoteTerms).tender]!.lot, a = lot.about as unknown as TenderAbout;
        if (a.for !== undefined && offer.principals?.buyer?.principal !== a.for) throw new AccordError('forbidden', 'the tender was in the name of another buyer: its power of attorney is required');
        // a batch is judged by the arbiters of its contract
        const parent = c ? seatOf(this.node.deals().deal((qt as BatchQuoteTerms).contract)!.agreement.offer) : null;
        const rules: ArbiterRules[] = [qt as unknown as ArbiterRules, ...(parent ? [{ arbiters: parent.candidates.map(x => x.did), arbiter_fee_cap: { bp: 10_000, max: Number.MAX_SAFE_INTEGER } }] : [])];
        if (!checkLot(offer, rules, this.opts.arbiters, DEFAULT_FEE_CAP)) throw new AccordError('forbidden', 'we do not work without an arbiter');
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain) || p.currency !== lot.currency) throw new AccordError('forbidden', 'payment must go through a trusted Accord network in the currency of the tender');
        const plan = qt.kind === 'batch' ? batchPlan(a, qt.due_at) : contractPlan(a, await unseal(qt.price as never, this.node.keys) as unknown as ContractPrice, qt.lead_ms);
        if (!planIs(p, plan)) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.supplier !== qt.deal_key || !same(p.pay_to?.supplier, qt.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        if (qt.kind === 'batch' && this.live(this.batch(qt.contract, qt.batch))) throw new AccordError('conflict', 'this batch is already ordered');
        if (qt.kind === 'contract' && this.s.tenders[qt.tender]!.contracts?.[offer.roles.buyer!]) throw new AccordError('conflict', 'the contract is already concluded');
      },
      replay: true,
      escrow: e => this.event(e),
    };
  }

  private async event(e: DealEvent) {
    for (const [batch, b] of Object.entries(this.s.batchOf)) if (b.shipped && (e.escrow === batch || e.escrow === b.shipped.parcel)) void this.arrived(batch as HashId);
    if (e.kind !== 'line' || !e.line?.opening || !this.node.paysUs(e.line.opening.recipient.owner) || this.busy.has(e.escrow)) return;
    // the lines of one lock come one after another: the first one that sees them all does the work
    this.busy.add(e.escrow);
    try { await this.paid(e.escrow as HashId); } finally { this.busy.delete(e.escrow); }
  }
  private async paid(id: HashId) {
    const d = this.node.deals().deal(id), cap = (payout: number) => this.node.party?.deal(id)?.lines.find(l => l?.payout === payout && l.opening && this.node.paysUs(l.opening.recipient.owner))?.opening?.cap;
    if (!d || d.agreement.offer.profile !== PROFILE) return;
    const offer = d.agreement.offer, qt = offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as ContractQuoteTerms | BatchQuoteTerms, p = (offer.terms as unknown as { payment: SupplyPayment }).payment;
    const price = await unseal(qt.price as never, this.node.keys) as unknown as ContractPrice, seat = seatOf(offer)!;
    if (qt.kind === 'contract') {
      const t = this.s.tenders[qt.tender]!, a = t.lot.about as unknown as TenderAbout;
      if (cap(CONTRACT.buyer_guarantee) !== price.buyer) return void this.opts.log?.(`contract ${id}: the buyer's guarantee is wrong`);
      if (!this.node.hasLine(id, CONTRACT.supplier_guarantee, 'supplier')) {
        const r = await this.node.deposit(id, 'supplier', p.currency, [{ payout: CONTRACT.supplier_guarantee, cap: price.supplier, to: p.pay_to.buyer! }, { payout: CONTRACT.arbiter, cap: seat.fee.amount, to: seat.pay_to }]).catch(x => ({ ok: false, error: (x as Error).message }));
        if (!r.ok) return void this.opts.log?.(`contract ${id}: our guarantee was not put in: ${r.error}`);
      }
      if (this.s.contracts[id]) return;
      (t.contracts ??= {})[offer.roles.buyer!] = id;
      if (this.concluded(t)) clearTimeout(this.timers.get(t.lot.lot));
      this.s.contracts[id] = { lot: qt.tender, slot: qt.slot, lead: qt.lead_ms, price, buyer: offer.roles.buyer!, url: String((offer.terms as { buyer_url?: unknown }).buyer_url), acts: [], files: {}, batches: {} }; this.save();
      this.opts.log?.(`contract ${id}: ${a.title}, ${a.batches.count} batches`);
      return;
    }
    const c = this.s.contracts[qt.contract]!, a = this.lotOf(c).about, want = batchLines(a, price.total);
    if (this.s.batchOf[id]) return;
    // every line of the price is here with its sum; one deposit of the arbiter's fee
    if (!want.every((_, i) => cap(i) !== undefined)) return;
    if (!want.every((x, i) => cap(i) === x)) return void this.opts.log?.(`batch ${id}: the payment is wrong — not working`);
    if (!this.node.hasLine(id, batchArbiter(a), 'supplier')) {
      const r = await this.node.deposit(id, 'supplier', p.currency, [{ payout: batchArbiter(a), cap: seat.fee.amount, to: seat.pay_to }]).catch(x => ({ ok: false, error: (x as Error).message }));
      if (!r.ok) return void this.opts.log?.(`batch ${id}: the arbiter's guarantee was not put in: ${r.error}`);
    }
    this.s.batchOf[id] = { contract: qt.contract, batch: qt.batch, quantity: qt.quantity, ...(qt.sample ? { sample: qt.sample } : {}) };
    (c.batches[qt.batch] ??= []).push(id); this.save();
    this.opts.log?.(`batch ${qt.batch + 1} of ${qt.contract}: ${qt.quantity.join(' + ')} ${a.items ? 'by items' : a.unit}, due ${new Date(qt.due_at).toISOString()}`);
  }

  // ---------- subcontractors ----------

  /**
   * A part of the work is done by somebody else: they agree and show what the tender requires — to the buyer only; the buyer's agent checks it by the same requirements.
   * We answer for them as for ourselves.
   */
  async subcontract(contract: HashId, who: { did: Did; url: string }, part: string): Promise<void> {
    const c = this.s.contracts[contract];
    if (!c || !this.lotOf(c).about.subcontract) throw new Error('by the tender the supplier does everything itself');
    const r = await request(new HttpChannel(who.url), this.node.keys, createEnvelope(this.node.keys, { to: who.did, type: MT_CONSENT, body: { lot: this.lotOf(c).lot, buyer: c.buyer, contract, part } as unknown as Json }), MT_CONSENT);
    const url = await this.node.at(c.buyer, c.url, contract);
    await request(new HttpChannel(url), this.node.keys, createEnvelope(this.node.keys, { to: c.buyer, type: MT_SUBCONTRACT, body: { contract, consent: (r.body as { consent: Json }).consent } }), MT_SUBCONTRACT);
    (c.subs ??= {})[who.did] = part; this.save();
  }
  private by(contract: HashId, who: Did | undefined): { by?: Did } {
    if (who === undefined || who === this.did) return {};
    if (!this.s.contracts[contract]!.subs?.[who]) throw new Error('the buyer has not agreed to this subcontractor');
    return { by: who };
  }

  // ---------- fulfilment ----------

  private act(id: HashId, c: Contract, x: Omit<SupplyAct, 'at' | 'contract' | 'files'>, files: { name: string; data: Uint8Array }[]): SupplyAct {
    const act: SupplyAct = { ...x, contract: id, files: files.map(f => ({ name: f.name, id: blobId(f.data) })), at: new Date().toISOString() };
    for (const f of files) c.files[blobId(f.data)] = toB64u(f.data);
    c.acts.push(act); this.save();
    return act;
  }
  /** A sample has been handed to the buyer: what it is, photos, test reports. Another one may follow until one is approved. */
  async showSample(contract: HashId, o: { summary: string; files?: { name: string; data: Uint8Array }[] }) {
    const c = this.s.contracts[contract];
    if (!c || !this.lotOf(c).about.sample_ms) throw new Error('no sample is expected');
    const about = actHash(this.act(contract, c, { kind: 'sample', quantity: [], summary: o.summary }, o.files ?? []));
    const r = await this.node.fact(contract, 'sample', { about }, 'supplier');
    if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
    return about;
  }
  /** A batch is at the buyer's gate: the act, then the meeting under it. The time of the meeting is the time of delivery. */
  async deliver(batch: HashId, o: { summary: string; link: ProximityLink; quantity?: number[]; /** a subcontractor */ by?: Did; files?: { name: string; data: Uint8Array }[] }) {
    const b = this.s.batchOf[batch];
    if (!b) throw new Error('this batch is not paid');
    if (!this.lotOf(this.s.contracts[b.contract]!).about.delivery) throw new Error('nothing is delivered here: hand the result in');
    const about = actHash(this.act(b.contract, this.s.contracts[b.contract]!, { kind: 'batch', batch: b.batch, quantity: o.quantity ?? b.quantity, summary: o.summary, ...(b.sample ? { sample: b.sample } : {}), ...this.by(b.contract, o.by) }, o.files ?? []));
    const cosign = await this.node.meet(batch, o.link, { with: 'buyer', role: 'supplier', about });
    return this.node.fact(batch, 'delivered', { about, cosign: cosign as unknown as Json }, 'supplier');
  }
  /** A service: the result is done — what it is, files, a link. From now on the buyer has its time to check. */
  async handIn(batch: HashId, o: { summary: string; by?: Did; files?: { name: string; data: Uint8Array }[] }) {
    const b = this.s.batchOf[batch], c = b && this.s.contracts[b.contract];
    if (!b || !c) throw new Error('this batch is not paid');
    if (this.lotOf(c).about.delivery) throw new Error('goods are handed over by a meeting or by a parcel');
    const about = actHash(this.act(b.contract, c, { kind: 'batch', batch: b.batch, quantity: b.quantity, summary: o.summary, ...(b.sample ? { sample: b.sample } : {}), ...this.by(b.contract, o.by) }, o.files ?? []));
    return this.node.fact(batch, 'delivered', { about }, 'supplier');
  }
  /** The buyer collects the goods and they are waiting: from now on we are not late. */
  ready(batch: HashId) { return this.node.fact(batch, 'ready', {}, 'supplier'); }
  /**
   * The batch goes by a delivery service (profile parcel/v0): ours, when we bring the goods, or the buyer's, when it collects them; we are the sender, the buyer is the
   * recipient. When the buyer has signed for the parcel — or its delivery service has taken it from us — the buyer's agent signs for the batch too, and the batch is
   * delivered. Call it before the parcel is handed over.
   */
  ship(batch: HashId, parcel: HashId, o: { summary: string; by?: Did; files?: { name: string; data: Uint8Array }[] }): string {
    const b = this.s.batchOf[batch], c = b && this.s.contracts[b.contract]!, p = (this.node.client().agreement(parcel) ?? this.node.deals().deal(parcel)?.agreement)?.offer;
    if (!b || !c) throw new Error('this batch is not paid');
    if (!this.lotOf(c).about.delivery) throw new Error('nothing is delivered here: hand the result in');
    if (p?.profile !== 'parcel/v0' || p.roles.sender !== this.did || p.roles.recipient !== c.buyer) throw new Error('this is not our parcel to the buyer');
    const collected = (p.terms as { plan?: { paid_by?: string } }).plan?.paid_by === 'recipient';
    if (collected !== (this.lotOf(c).about.delivery === 'buyer')) throw new Error(collected ? 'by the tender we bring the goods ourselves' : 'by the tender the buyer collects the goods');
    const about = actHash(this.act(b.contract, c, { kind: 'batch', batch: b.batch, quantity: b.quantity, summary: o.summary, ...(b.sample ? { sample: b.sample } : {}), ...this.by(b.contract, o.by), parcel }, o.files ?? []));
    b.shipped = { parcel, about }; this.save();
    return about;
  }
  /** The buyer has signed for the parcel: get its signature for the batch. A refusal is disputed at once, silence — before the next part of the price would be lost. */
  private async arrived(batch: HashId, last = false): Promise<void> {
    const b = this.s.batchOf[batch]!, { parcel, about } = b.shipped!, net = this.node.party, key = `arrived:${batch}`;
    const closed = net?.deal(batch)?.closed !== false, over = closed || this.node.hasFact(batch, 'delivered', 'supplier') || this.facts(batch).some(f => f.event === 'disputed');
    if (over) { clearTimeout(this.timers.get(key)); this.timers.delete(key); return; }
    if (this.busy.has(key) || !handedOver(this.lotOf(this.s.contracts[b.contract]!).about, this.facts(parcel))) return;
    this.busy.add(key); this.opts.log?.(`batch ${batch}: the parcel is handed over, asking the buyer to sign for the batch`);
    try {
      const c = this.s.contracts[b.contract]!, url = await this.node.at(c.buyer, c.url, b.contract);
      const r = await request(new HttpChannel(url), this.node.keys, createEnvelope(this.node.keys, { to: c.buyer, type: MT_RECEIVED, body: { batch, about } }), MT_RECEIVED);
      const f = await this.node.fact(batch, 'delivered', { about, cosign: (r.body as { cosign: Json }).cosign }, 'supplier');
      if (!f.ok) throw new Error(f.error ?? 'the network did not accept it');
    } catch (e) {
      this.opts.log?.(`batch ${batch}: the buyer has the parcel, but did not sign for the batch: ${(e as Error).message}`);
      if (last || (e instanceof AccordError && e.code === 'forbidden')) return void await this.disputeArrival(batch, parcel);
      if (this.timers.has(key)) return;
      const q = this.node.deals().deal(batch)!.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as BatchQuoteTerms, late = this.lotOf(this.s.contracts[b.contract]!).about.late;
      const next = [...late.tiers.map(t => t.after_ms), late.drop_ms].map(ms => q.due_at + ms).find(t => t > Date.now()) ?? Date.now();
      this.timers.set(key, setTimeout(() => { this.timers.delete(key); void this.arrived(batch, true); }, Math.floor((next - Date.now()) * 3 / 4)));
    } finally { this.busy.delete(key); }
  }
  private async disputeArrival(batch: HashId, parcel: HashId) {
    const reason = 'the parcel with the batch was handed over to the buyer, but the buyer does not sign for the batch';
    try {
      const f = await this.node.fact(batch, 'disputed', { reason }, 'supplier');
      if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
      await this.node.openDispute(batch, reason, { parcel });
    } catch (e) { this.opts.log?.(`batch ${batch}: dispute: ${(e as Error).message}`); }
  }
  /** We cannot bring this batch: its money goes back now, not at the last deadline. The contract stands. */
  cannotDeliver(batch: HashId, reason: string) { return this.node.fact(batch, 'stop', { reason }, 'supplier'); }
  /** Everything is delivered: together with the buyer's word the guarantees go back at once. */
  finish(contract: HashId) { return this.node.fact(contract, 'finished', {}, 'supplier'); }
  withdraw(contract: HashId, reason: string) { return this.node.fact(contract, 'withdraw', { reason }, 'supplier'); }

  /** supply.act: the acts and files of a contract — only for its buyer. */
  handlers(): Record<string, MessageHandler> {
    return { [MT_ACT]: async env => {
      const c = this.s.contracts[String((env.body as { contract?: unknown } | null)?.contract ?? '')];
      if (!c || c.buyer !== env.from) throw new AccordError('forbidden', 'this is not your contract');
      return replyTo(this.node.keys, env, { type: MT_ACT, body: { acts: c.acts, files: c.files } as unknown as Json });
    },
    // we are asked to be a subcontractor: our consent is for this contract only, and what we show is for the buyer only
    [MT_CONSENT]: async env => {
      const b = env.body as unknown as { lot: AuctionLot; buyer: Did; contract: HashId; part: string }, a = b?.lot?.about as unknown as TenderAbout;
      if (!a || tenderErrors(b.lot).length || typeof b.part !== 'string' || !b.part || !await this.opts.joins?.(env.from, a, b.part)) throw new AccordError('forbidden', 'we do not take part');
      const consent = await signedNote(this.node.keys, { contract: b.contract, supplier: env.from, part: b.part, evidence: await this.evidence({ require: a.require }, b.buyer) });
      return replyTo(this.node.keys, env, { type: MT_CONSENT, body: { consent } as unknown as Json });
    } };
  }
}
/** The lot in a tender's record. */
export function readLot(body: Json): AuctionLot | null { try { return JSON.parse(String((body as { lot?: unknown }).lot)) as AuctionLot; } catch { return null; } }
export { LEAD };
export type { Offer };
