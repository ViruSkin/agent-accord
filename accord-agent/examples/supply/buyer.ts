// The buying side of an enterprise or an agency (ADR 0167, profile supply/v0): a tender with requirements and points, contracts with the
// winners, an approved sample, batches with a meeting at delivery. An enterprise buys through its people: the tender is in its name, the
// money is its joint purse (ADR 0128).
import { join } from 'node:path';
import { AccordError, AUCTION_PROFILE, blobId, createEnvelope, fromB64u, hashId, HttpChannel, verifyAgreement, verifyAuctionResult, ruleOf, expectedMark, readJson, replyTo, request, seal, seatParts, signMeeting, unseal, verifyCredentialBundle, withSeat, writeJson,
  type Agreement, type AuctionBid, type AuctionLot, type AuctionResult, type AuctionScore, type Auctioneer, type DealBehavior, type Did, type HashId, type Json, type MeetingToken, type MessageHandler, type ProximityLink, type Quote, type TrustedChain } from 'accord-core';
import { gatherLot, seatOf, type ArbiterRules, type PlanPublic, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import { agentAuctioneer, type Agent } from '../../src/index.ts';
import { recipientBehavior, recipientHandlers } from '../parcel/parcel.ts';
import { PROFILE as PARCEL } from '../parcel/profile.ts';
import { TENDER_RULE } from '../enterprise/enterprise.ts';
import { MT_CONTROL, type TenderProof } from '../enterprise/tender-control.ts';
import { MT_JUDGE, MT_JUDGED, type JudgeTask, type Judged } from './judge.ts';
import { PROFILE, SCHEMA, RT_TENDER, RT_AWARD, RT_ANSWER, MT_ACT, MT_ASK, MT_RECEIVED, MT_SUBCONTRACT, MT_WINNER, OWNERS, CONTRACT, DEFAULT_FEE_CAP, aboutHash, actHash, admissionError, consentOkFor, extraErrors, indexed, isLow, itemName, itemsOf, ownerGroups, pastDeals, priceOf, readIndex, signConsent, batchArbiter, batchLines, batchPlan, contractPlan, contractPrice, dueAt, handedOver, leadOf, requirementError, same, shareOf, tenderErrors,
  type Award, type BatchQuoteTerms, type BundleT, type ContractPrice, type Consent, type ContractQuoteTerms, type Evidence, type SupplyAct, type TenderAbout } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
type Payer = Parameters<Agent['payer']>[0];
export interface TenderPlan extends Omit<TenderAbout, 'v' | 'public' | 'shares' | 'unit' | 'quantity' | 'per'> {
  /** Not needed with items. */ unit?: string; quantity?: number; per?: number;
  /** The commission for the judged criteria of score. */ judges?: { who: { did: Did; url: string }[]; ms: number };
  /** Several bids of one owner are one competitor; false — each for itself. */ one_owner?: boolean;
  shares?: number[]; public?: boolean; currency: string; max_price: number; min_price?: number; deposit: number; close_ms: number; reveal_ms: number; pay_ms: number; reserve?: number; score?: AuctionScore;
}
export interface Winner { slot: number; supplier: Did; url: string; name: string; price: number; contract?: HashId }
interface Contract { lot: string; slot: number; supplier: Did; url: string; lead: number; price: ContractPrice; arbiters: Did[]; batches: Record<number, HashId[]>; onBehalf?: Payer; /** Subcontractors agreed to. */ subs?: Record<string, string> }
export interface TenderQuestion { id: string; lot: string; text: string; answered?: true }
interface Saved { lots: Record<string, AuctionLot>; indexers: Record<string, Did>; bidders: Record<string, { did: Did; name: string; owners?: Json }>;
  questions?: TenderQuestion[]; judges?: Record<string, { did: Did; url: string }[]>; sent?: Record<string, true>; contracts: Record<string, Contract>; /** parcels signed for and the batch each has brought */ parcels?: Record<string, HashId> }

export class Procurement {
  readonly auction: Auctioneer;
  private readonly s: Saved;
  constructor(readonly agent: Agent, readonly o: { chain: ChainRef; /** a live list */ arbiters: TrustedArbiters; publicUrl: string; /** networks whose certificates of closed deals count as experience */ chains?: TrustedChain[]; /** the enterprise's agent that lets large money go only to winners */ control?: { did: Did; url: string }; log?: (s: string) => void }) {
    this.s = readJson<Saved>(this.file, { lots: {}, indexers: {}, bidders: {}, contracts: {} });
    this.auction = agentAuctioneer(agent, { chains: [o.chain.did], get arbiters() { return o.arbiters.trusted.map(a => a.did); }, ...(o.log ? { log: o.log } : {}), admit: (lot, offer) => this.admit(lot, offer),
      groups: (_lot, deals) => ownerGroups(Object.fromEntries(deals.map(d => [d, this.s.bidders[this.agent.provided().deal(d as HashId)?.agreement.offer.roles.bidder ?? '']?.owners]))) });
    this.auction.onResult(r => void this.award(r).catch(e => o.log?.(`tender ${r.lot}: the award was not published: ${(e as Error).message}`)));
    for (const lot of Object.keys(this.s.judges ?? {})) if (!this.result(lot)) this.armJudges(lot);
  }
  private get file() { return join(this.agent.dir, 'procurement.json'); }
  private save() { writeJson(this.file, this.s); }
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly asked = new Set<(q: TenderQuestion) => void>();
  stop() { this.auction.stop(); for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }

  // ---------- tender ----------

  /** The lot as it will be announced. In a joint tender the other buyers first agree to exactly this one. */
  draft(p: TenderPlan): AuctionLot {
    const { currency, max_price, min_price, deposit, close_ms, reveal_ms, pay_ms, reserve, score, shares, public: pub, judges, one_owner, ...rest } = p, places = shares ?? [100];
    if (rest.for !== undefined) this.agent.actingFor(rest.for, PROFILE, 'buyer');
    const about = { v: 0, unit: 'lot', quantity: 1, per: 1, ...rest, shares: places, ...(pub ? { public: true } : {}) } as TenderAbout;
    if (about.buyers && about.buyers[0]?.did !== this.agent.did) throw new Error('tender: the first of the buyers is the organizer');
    const lot: AuctionLot = { lot: `supply:${hashId({ about, at: Date.now(), by: this.agent.did } as unknown as Json).slice(7, 31)}`, currency, min_price: min_price ?? 1, max_price, reverse: true, deposit, closes_at: new Date(Date.now() + close_ms).toISOString(), reveal_ms, pay_ms,
      ...(reserve ? { reserve } : {}), ...(score ? { score } : {}), ...(places.length > 1 ? { winners: places.length } : {}), ...(pub ? { open: true } : {}), ...(one_owner !== false ? { one_per_group: true } : {}),
      ...(about.items ? { parts: about.items.map((x, i) => ({ name: itemName(i), count: x.quantity / x.per })) } : {}), ...(judges ? { judges: { dids: judges.who.map(x => x.did), ms: judges.ms } } : {}), about: about as unknown as Json };
    if (judges) { (this.s.judges ??= {})[lot.lot] = judges.who; this.save(); }
    return about.buyers ? this.consented(lot, this.agent.did, signConsent(this.agent.keys, lot)) : lot;
  }
  /** Our consent to buy together on these terms: the agent of a buyer gives it when its person has seen the lot. */
  agree(lot: AuctionLot): string { return signConsent(this.agent.keys, lot); }
  consented(lot: AuctionLot, did: Did, sig: string): AuctionLot {
    const a = lot.about as unknown as TenderAbout;
    return { ...lot, about: { ...a, buyers: a.buyers!.map(b => b.did === did ? { ...b, sig } : b) } as unknown as Json };
  }
  /** Announce a tender: the whole lot goes into the record, so a supplier sees that the terms are the same for everybody. */
  async open(indexer: Did, p: TenderPlan): Promise<AuctionLot> { return this.announce(indexer, this.draft(p)); }
  async announce(indexer: Did, lot: AuctionLot): Promise<AuctionLot> {
    const about = lot.about as unknown as TenderAbout, { currency, max_price } = lot, bad = tenderErrors(lot);
    if (bad.length) throw new Error(`tender: ${bad.join('; ')}`);
    this.auction.open(lot);
    this.s.lots[lot.lot] = lot; this.s.indexers[lot.lot] = indexer; this.save();
    if (lot.judges) this.armJudges(lot.lot);
    const r = await this.agent.publishTo(indexer, SCHEMA, RT_TENDER, { code: lot.lot, title: about.title, description: about.description, category: about.category, ...(about.delivery ? { delivery: about.delivery } : {}), ...(about.place ? { place: about.place } : {}), quantity: about.quantity, unit: about.unit, closes_at: lot.closes_at,
      max_price: { amount: max_price!, currency }, public: !!about.public, require: about.require.map(x => x.claim), lot: JSON.stringify(lot) } as unknown as Json, { publicUrl: this.o.publicUrl, disclose: ['human', 'organization', 'legal_name'] });
    if (!r.accepted) throw new Error(`the indexer did not accept the tender: ${r.errors.join('; ')}`);
    return lot;
  }

  // ---------- questions ----------

  onQuestion(fn: (q: TenderQuestion) => void) { this.asked.add(fn); for (const q of this.questions()) fn(q); }
  questions(): TenderQuestion[] { return (this.s.questions ?? []).filter(q => !q.answered); }
  /** The answer goes to everybody at once, and does not say who has asked. The terms do not change by it: they are in the lot. */
  async answer(id: string, answer: string): Promise<void> {
    const q = this.questions().find(x => x.id === id), lot = q && this.s.lots[q.lot];
    if (!q || !lot) throw new Error('no such question');
    if (Date.parse(lot.closes_at) <= Date.now()) throw new Error('bidding is closed');
    await this.agent.publish(this.s.indexers[q.lot]!, SCHEMA, RT_ANSWER, { code: q.id, tender: q.lot, question: q.text, answer });
    q.answered = true; this.save();
  }
  private ask(lotId: string, text: unknown) {
    const lot = this.s.lots[lotId], a = lot?.about as unknown as TenderAbout | undefined;
    if (!lot || Date.parse(lot.closes_at) - (a!.ask_ms ?? 0) <= Date.now()) throw new AccordError('conflict', 'questions about this tender are not taken any more');
    if (typeof text !== 'string' || !text.trim() || text.length > 2_000) throw new AccordError('bad_request', 'a question up to 2000 characters');
    if (this.questions().filter(q => q.lot === lotId).length >= 200) throw new AccordError('conflict', 'too many questions wait for an answer');
    const q: TenderQuestion = { id: `q:${hashId({ lotId, text, at: Date.now() }).slice(7, 31)}`, lot: lotId, text };
    (this.s.questions ??= []).push(q); this.save();
    for (const f of [...this.asked]) f(q);
  }

  // ---------- the commission ----------

  private armJudges(lot: string) {
    if (this.s.sent?.[lot]) return;
    clearTimeout(this.timers.get(lot));
    this.timers.set(lot, setTimeout(() => { this.timers.delete(lot); void this.toJudges(lot).catch(e => this.o.log?.(`tender ${lot}: the commission: ${(e as Error).message}`)); }, Math.max(0, Date.parse(this.s.lots[lot]!.closes_at) - Date.now() + 300)));
  }
  /** The proposals without names; nobody, we included, knows the prices yet. Every judge gets the bids in the order of their hashes. */
  private async toJudges(lotId: string) {
    const lot = this.s.lots[lotId]!, bids: JudgeTask['bids'] = [];
    for (const b of this.auction.toJudge(lotId)) {
      const e = await unseal((this.agent.provided().deal(b.deal as HashId)!.agreement.offer.terms as { evidence: Json }).evidence as never, this.agent.keys) as unknown as Evidence;
      bids.push({ commit: b.commit, text: e.proposal?.text ?? '', files: e.proposal?.files ?? [] });
    }
    bids.sort((a, b) => a.commit < b.commit ? -1 : 1);
    (this.s.sent ??= {})[lotId] = true; this.save();
    await Promise.all(this.s.judges![lotId]!.map(j => request(new HttpChannel(j.url), this.agent.keys, createEnvelope(this.agent.keys, { to: j.did, type: MT_JUDGE, body: { lot, url: this.o.publicUrl, bids } satisfies JudgeTask as unknown as Json }), MT_JUDGE).catch(e => this.o.log?.(`tender ${lotId}: judge ${j.did}: ${(e as Error).message}`))));
  }

  /** Whoever bids shows what the tender requires. The answer depends only on the requirements announced. */
  private async admit(lot: AuctionLot, offer: { roles: Record<string, Did>; terms: Json }): Promise<string | null> {
    if (!this.s.lots[lot.lot]) return null;
    const who = offer.roles.bidder!, sealed = (offer.terms as { evidence?: Json }).evidence;
    if (!sealed) return 'nothing was shown';
    const e = await unseal(sealed as never, this.agent.keys) as unknown as Evidence, a = lot.about as unknown as TenderAbout, v = verifyCredentialBundle(e.passport, who, (await this.agent.trust()).view);
    if (!v.ok) return `passport: ${v.errors.join('; ')}`;
    this.s.bidders[who] = { did: who, name: String(v.claims.legal_name ?? ''), ...(v.claims[OWNERS] !== undefined ? { owners: v.claims[OWNERS] } : {}) }; this.save();
    if (lot.judges && !e.proposal?.text) return 'a proposal for the commission is required';
    return admissionError(lot, v.claims, a.experience ? pastDeals(who, e.deals, this.o.chains ?? [], a.experience.within_ms ? Date.now() - a.experience.within_ms : 0) : 0);
  }
  /** Public procurement: all bids with names, the refusals and the choice are open to everybody. */
  private async award(r: AuctionResult) {
    const lot = this.s.lots[r.lot];
    if (!(lot?.about as unknown as TenderAbout | undefined)?.public) return;
    const bidders = r.bids.map(b => { const did = this.agent.provided().deal(b.deal as HashId)!.agreement.offer.roles.bidder!; return { deal: b.deal, did, name: this.s.bidders[did]?.name ?? '' }; });
    await this.agent.publish(this.s.indexers[r.lot]!, SCHEMA, RT_AWARD, { code: r.lot, result: JSON.stringify(r), bidders } satisfies Award as unknown as Json);
  }
  result(lot: string): AuctionResult | null { return this.auction.state(lot)?.result ?? null; }
  /** Resolves with the result of the tender. */
  whenDecided(lot: string): Promise<AuctionResult> { const r = this.result(lot); return r ? Promise.resolve(r) : new Promise(ok => this.auction.onResult(x => { if (x.lot === lot) ok(x); })); }
  winners(lot: string): { slot: number; supplier: Did; price: number }[] {
    return (this.auction.state(lot)?.slots ?? []).flatMap((_, slot) => { const w = this.auction.winner(lot, slot); return w ? [{ slot, supplier: w.bidder, price: w.price }] : []; });
  }
  /** In public procurement: why no contract may be concluded now; null — it may. */
  holdUp(lotId: string): string | null {
    const s = this.auction.state(lotId), a = s?.lot.about as unknown as TenderAbout | undefined;
    if (!s?.result || !a?.public) return null;
    const refused = s.result.bids.filter(b => b.refused !== undefined).map(b => b.deal), open = (s.disputes ?? []).filter(d => refused.includes(d));
    if (open.some(d => s.ruled?.[d])) return 'a bid was refused wrongly: the tender is void and is announced anew';
    if (open.some(d => s.ruled?.[d] === undefined)) return 'a refusal is disputed: the contract waits for the ruling';
    if (refused.length && Date.parse(s.result.closed_at) + a.standstill_ms! > Date.now()) return 'the time to dispute a refusal is not over yet';
    return null;
  }
  /** Message server of the buyer: bids, and parcels from the suppliers it has contracts with. */
  behavior(): DealBehavior<unknown> {
    const parcels = recipientBehavior(this.agent, { chains: [this.o.chain.did], expects: from => Object.entries(this.s.contracts).some(([id, c]) => c.supplier === from && this.agent.party?.deal(id)?.closed === false) });
    return {
      quote: async (req, ...x) => { if ((req.body as { weight_g?: unknown } | null)?.weight_g !== undefined) return parcels.quote!(req, ...x); if (!this.auction.isQuote(req)) throw new AccordError('not_found', 'only tenders here'); return this.auction.quote(req); },
      accept: async (offer, ctx) => { if (offer.profile === PARCEL) return parcels.accept!(offer, ctx as never); if (offer.profile !== AUCTION_PROFILE) throw new AccordError('forbidden', 'only bids in tenders are accepted'); return this.auction.accept(offer, ctx); },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return { ...recipientHandlers(this.agent), [MT_ASK]: async env => { const b = env.body as { lot?: unknown; text?: unknown } | null; this.ask(String(b?.lot), b?.text); return replyTo(this.agent.keys, env, { type: MT_ASK, body: { ok: true } }); },
    [MT_JUDGED]: async env => {
      const b = env.body as unknown as Judged;
      for (const x of Array.isArray(b?.bids) ? b.bids : []) if (x.judgement?.judge === env.from) await this.auction.judgement(b.lot, x.commit, x.judgement);
      return replyTo(this.agent.keys, env, { type: MT_JUDGED, body: { ok: true } });
    },
    // the other buyers of a joint tender learn from us who has won: the result is signed, they check it themselves
    [MT_WINNER]: async env => {
      const b = env.body as { lot?: unknown; slot?: unknown } | null, id = String(b?.lot), lot = this.s.lots[id], w = this.auction.winner(id, Number(b?.slot));
      if (!(lot?.about as unknown as TenderAbout | undefined)?.buyers?.some(x => x.did === env.from)) throw new AccordError('forbidden', 'you do not buy together with us');
      const wait = this.holdUp(id);
      if (!w || wait) throw new AccordError('conflict', wait ?? 'there is no winner for this place');
      return replyTo(this.agent.keys, env, { type: MT_WINNER, body: { result: this.result(id), bid: this.agent.provided().deal(w.deal as HashId)!.agreement } as unknown as Json });
    },
    [MT_SUBCONTRACT]: async env => {
      const b = env.body as unknown as { contract: HashId; consent: Consent };
      await this.subcontractor(env.from, b?.contract, b?.consent);
      return replyTo(this.agent.keys, env, { type: MT_SUBCONTRACT, body: { ok: true } });
    },
    [MT_RECEIVED]: async env => {
      const b = env.body as { batch?: unknown; about?: unknown } | null, cosign = await this.received(env.from, String(b?.batch) as HashId, String(b?.about));
      return replyTo(this.agent.keys, env, { type: MT_RECEIVED, body: { cosign } as unknown as Json });
    } };
  }
  /** A delivery service has brought a batch, or ours has collected it: the parcel was signed for, so we sign for the batch — as for the time of a meeting, not for the quality. */
  private async received(from: Did, batch: HashId, about: string): Promise<MeetingToken> {
    const no = (m: string) => new AccordError('forbidden', m), at = this.of(batch), c = this.contract(at.contract);
    if (c.supplier !== from) throw no('this is not your batch');
    const { act } = await this.act(at.contract, about), parcel = act.parcel;
    if (!this.fits(c, batch, at.k, act) || !parcel) throw no('the act is not for this whole batch');
    await this.agent.party!.caughtUp();
    const o = (this.agent.deals.agreement(parcel) ?? this.agent.provided().deal(parcel)?.agreement)?.offer;
    if (o?.profile !== PARCEL || o.roles.sender !== from || o.roles.recipient !== this.agent.did || !handedOver(this.about(c), this.facts(parcel))) throw no('we have not received this parcel');
    if ((this.s.parcels?.[parcel] ?? batch) !== batch) throw no('this parcel has brought another batch');
    this.s.parcels = { ...this.s.parcels, [parcel]: batch }; this.save();
    return signMeeting(this.agent.party!.keyFor(batch), { role: 'buyer', escrow: batch, about });
  }

  /** A subcontractor: its own consent, the requirements of the tender met by it as well. Our word is in the network, so the acts may name it. */
  private async subcontractor(from: Did, contract: HashId, x: Consent) {
    const c = this.s.contracts[contract], a = c && this.about(c), no = (m: string) => new AccordError('forbidden', m);
    if (!c || c.supplier !== from) throw no('this is not your contract');
    if (!a!.subcontract) throw no('by the tender the supplier does everything itself');
    if (!consentOkFor(x, contract, from)) throw no('the subcontractor has not agreed to this part');
    const v = verifyCredentialBundle((await unseal(x.evidence as never, this.agent.keys) as unknown as Evidence).passport, x.by, (await this.agent.trust()).view), bad = v.ok ? requirementError(a!.require, v.claims) : `passport: ${v.errors.join('; ')}`;
    if (bad) throw no(`the subcontractor: ${bad}`);
    await this.fact(contract, 'subcontractor', { about: hashId({ by: x.by, part: x.part }) });
    (c.subs ??= {})[x.by] = x.part; this.save();
  }

  // ---------- contract ----------

  private async quoted(supplier: Did, url: string, body: Json, claims: TenderAbout['require']): Promise<{ quote: Quote; claims: Record<string, Json> }> {
    const quote = await this.agent.deals.requestQuote(supplier, url, body), t = quote.terms as unknown as { credential: BundleT };
    if (quote.profile !== PROFILE) throw new Error('a quote of another profile');
    const v = verifyCredentialBundle(t.credential, supplier, (await this.agent.trust()).view);
    if (!v.ok) throw new Error(`the supplier's passport: ${v.errors.join('; ')}`);
    const no = requirementError(claims, v.claims);
    if (no) throw new Error(`the supplier no longer meets the requirements: ${no}`);
    return { quote, claims: v.claims };
  }
  private async conclude(quote: Quote, url: string, plan: PlanPublic, price: { currency: string; total: number }, secret: Json, o: { others?: ArbiterRules[]; extra?: Record<string, Json>; for?: Did; onBehalf?: Payer }): Promise<HashId> {
    const t = quote.terms as unknown as ContractQuoteTerms | BatchQuoteTerms, me = this.agent, pay = me.payer(o.onBehalf);
    await me.connectChain({ url: this.o.chain.url, chain: this.o.chain.chain });
    const { seat, terms: lot } = await gatherLot(me.deals, PROFILE, { amount: price.total, currency: price.currency }, this.o.arbiters, [t as unknown as ArbiterRules, ...(o.others ?? [])], DEFAULT_FEE_CAP);
    if (!seat) throw new Error('no common arbiter has a suitable fee: the deal is impossible without an arbiter');
    const parts = seatParts(seat), ref = `supply:${quote.id}`;
    const terms = { ...(o.extra ?? {}), supplier_url: url, buyer_url: this.o.publicUrl, price: await seal(secret, [me.did, quote.issuer]), ...lot,
      payment: { mode: 'chain-escrow', chain: this.o.chain.did, chain_url: this.o.chain.url, currency: price.currency, plan: withSeat(plan, seat),
        keys: { buyer: me.dealKey(ref), supplier: t.deal_key, ...parts.keys }, pay_to: { buyer: pay.pay_to, supplier: t.pay_to, ...parts.pay_to } } } as unknown as Json;
    const res = await me.deals.propose({ profile: PROFILE, roles: { buyer: me.did, supplier: quote.issuer }, terms, quotes: [quote], urls: { [quote.issuer]: url }, ...(o.for ? { principals: me.actingFor(o.for, PROFILE, 'buyer') } : {}) });
    if (!res.ok) throw new Error(`the supplier did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
    me.party!.bind(ref, res.id);
    return res.id;
  }
  /**
   * The contract with the winner of a place: the price of its bid, its promises, the terms of the tender and nothing else. We lock our guarantee; the supplier's comes in
   * answer. The bid deposit then goes back to the supplier.
   */
  async sign(lotId: string, slot: number, o: { url: string; onBehalf?: Payer; address?: string }): Promise<HashId> {
    const lot = this.s.lots[lotId], w = this.auction.winner(lotId, slot);
    if (!lot || !w) throw new Error('there is no winner for this place');
    const wait = this.holdUp(lotId);
    if (wait) throw new Error(wait);
    const id = await this.contracted(lot, this.result(lotId)!, slot, this.agent.provided().deal(w.deal as HashId)!.agreement, o);
    await this.auction.fulfil(lotId, slot);
    return id;
  }
  /** Our own contract in a joint tender: the organizer says who has won, and shows it by the result signed for everybody. */
  async signJoint(lot: AuctionLot, organizer: { did: Did; url: string }, slot: number, o: { url: string; onBehalf?: Payer; address?: string }): Promise<HashId> {
    const a = lot.about as unknown as TenderAbout, bad = tenderErrors(lot);
    if (bad.length || a.buyers?.[0]?.did !== organizer.did || !a.buyers.some(b => b.did === this.agent.did)) throw new Error(`we do not buy together on these terms: ${bad.join('; ')}`);
    const r = (await request(new HttpChannel(organizer.url), this.agent.keys, createEnvelope(this.agent.keys, { to: organizer.did, type: MT_WINNER, body: { lot: lot.lot, slot } }), MT_WINNER)).body as unknown as { result: AuctionResult; bid: Agreement }, won = verifyAgreement(r.bid);
    const v = verifyAuctionResult(r.result, { organizer: organizer.did, lot: lot.lot, rule: ruleOf(lot) });
    if (!v.ok) throw new Error(`the result of the tender: ${v.errors.join('; ')}`);
    if (!won.ok || !won.complete || won.offer.roles.organizer !== organizer.did) throw new Error('the bid shown is not signed by both sides');
    const m = expectedMark(v.result, won.id);
    if (m.event !== 'reserve' && !(m.event === 'won' && m.rank === slot)) throw new Error('this bid has not won the place');
    this.s.lots[lot.lot] = lot; this.save();
    return this.contracted(lot, v.result, slot, r.bid, o);
  }
  private async contracted(lot: AuctionLot, result: AuctionResult, slot: number, won: Agreement, how: { url: string; onBehalf?: Payer; address?: string }): Promise<HashId> {
    // under tender control all the money of the contract goes by its rule and does not use up what may be spent without a tender
    const o = this.o.control && how.onBehalf && 'purse' in how.onBehalf ? { ...how, onBehalf: { ...how.onBehalf, rule: TENDER_RULE } } : how;
    const bid = (verifyAgreement(won) as { id: HashId }).id, supplier = won.offer.roles.bidder!, a = lot.about as unknown as TenderAbout, b = result.bids.find(x => x.deal === bid) as AuctionBid & { amount: number }, values = b.values ?? null;
    const { quote } = await this.quoted(supplier, o.url, { tender: lot.lot } as Json, a.require), t = quote.terms as unknown as ContractQuoteTerms;
    const price = await unseal(t.price as never, this.agent.keys) as unknown as ContractPrice, lead = leadOf(a, b.values);
    if (t.kind !== 'contract' || t.tender !== lot.lot || t.bid !== bid || t.slot !== slot || t.about !== aboutHash(lot) || t.lead_ms !== lead || !same(t.values ?? null, values)) throw new Error('the contract is not on the terms of the tender and the bid');
    if (!same(price, contractPrice(a, slot, lot.currency, b, isLow(a, result, bid), this.agent.did))) throw new Error('the price of the contract is not the price of the bid');
    const id = await this.conclude(quote, o.url, contractPlan(a, price, lead), price, price as unknown as Json, { onBehalf: o.onBehalf, ...(a.for ? { for: a.for } : {}),
      extra: { tender: lot.lot, slot, ...(o.address ? { address: await seal(o.address, [this.agent.did, supplier]) as unknown as Json } : {}) } });
    // whoever has to agree to the payment checks the choice itself
    if (this.o.control) await request(new HttpChannel(this.o.control.url), this.agent.keys, createEnvelope(this.agent.keys, { to: this.o.control.did, type: MT_CONTROL, body: { lot, result, bid: won, contract: this.agent.deals.agreement(id)! } satisfies TenderProof as unknown as Json }), MT_CONTROL);
    const put = this.deposited(id);
    const f = await this.agent.payer(o.onBehalf).fund(id, [{ cap: price.buyer, to: t.pay_to }]);
    if (!f.ok) throw new Error(`our guarantee was not locked: ${f.error}`);
    this.s.contracts[id] = { lot: lot.lot, slot, supplier, url: o.url, lead, price, arbiters: seatOf(this.agent.deals.agreement(id)!.offer)!.candidates.map(c => c.did), batches: {}, ...(o.onBehalf ? { onBehalf: o.onBehalf } : {}) }; this.save();
    await put;
    return id;
  }
  /** The supplier's guarantee has come, or the deal is over without it. */
  private deposited(id: HashId): Promise<void> {
    return new Promise((ok, no) => { const off = this.agent.onDeals(e => {
      if (e.escrow !== id) return;
      if (e.kind === 'deposit' && e.change.role === 'supplier') { off(); ok(); } else if (e.kind === 'closed') { off(); no(new Error('the supplier has not put in its guarantee')); }
    }); });
  }
  contract(id: HashId): Contract { const c = this.s.contracts[id]; if (!c) throw new Error('no such contract'); return c; }
  private about(c: Contract) { return this.s.lots[c.lot]!.about as unknown as TenderAbout; }
  private facts(id: HashId) { return this.agent.party?.deal(id)?.facts ?? []; }

  /** Acts and files of a contract: what each hash in the network stands for. */
  private async act(contract: HashId, about: string): Promise<{ act: SupplyAct; files: { name: string; data: Uint8Array }[] }> {
    const { act, files } = await this.find(contract, x => actHash(x) === about);
    if (!act) throw new Error('the act is not the one submitted to the network');
    return { act, files };
  }
  private async find(contract: HashId, want: (a: SupplyAct) => boolean): Promise<{ act: SupplyAct | null; files: { name: string; data: Uint8Array }[] }> {
    const c = this.contract(contract), url = await this.agent.at(c.supplier, c.url, contract);
    const r = await request(new HttpChannel(url), this.agent.keys, createEnvelope(this.agent.keys, { to: c.supplier, type: MT_ACT, body: { contract } }), MT_ACT), b = r.body as unknown as { acts: SupplyAct[]; files: Record<string, string> };
    const act = b.acts.filter(want).at(-1) ?? null;
    return { act, files: (act?.files ?? []).map(f => { const data = b.files[f.id] ? fromB64u(b.files[f.id]!) : null; if (!data || blobId(data) !== f.id) throw new Error(`file ${f.name} does not match the act`); return { name: f.name, data }; }) };
  }
  /** The last sample shown: the act and its files, to be compared with the thing itself. */
  async sample(contract: HashId) {
    const about = String((this.facts(contract).filter(f => f.event === 'sample' && f.role === 'supplier').at(-1)?.data as { about?: unknown } | undefined)?.about ?? '');
    if (!about) throw new Error('no sample has been shown yet');
    return { about, ...await this.act(contract, about) };
  }
  /** Approve exactly this sample: the batches are compared with it. */
  async approve(contract: HashId, about: string) { await this.act(contract, about); await this.fact(contract, 'approved', { about }); }
  private async fact(id: HashId, event: string, data: Record<string, Json> = {}) { const r = await this.agent.deals.fact(id, event, data, 'buyer'); if (!r.ok) throw new Error(r.error ?? 'the network did not accept it'); }

  // ---------- batches ----------

  /** Order the next batch: its price is locked, the supplier brings it by the schedule. */
  order(contract: HashId, k: number): Promise<HashId> {
    const c = this.contract(contract), q = shareOf(this.about(c), c.slot, this.agent.did)[k];
    if (q === undefined) return Promise.reject(new Error('there is no such batch in the contract'));
    return this.ordered(contract, k, q, { contract, batch: k });
  }
  /** More than in the contract, at its price, as far as the tender allows. quantity — of each item. */
  orderExtra(contract: HashId, quantity: number[]): Promise<HashId> {
    const c = this.contract(contract), a = this.about(c), extras = this.extras(c, a), bad = extraErrors(a, c.slot, this.agent.did, extras, quantity);
    if (bad.length) return Promise.reject(new Error(bad.join('; ')));
    return this.ordered(contract, a.batches.count + extras.length, quantity, { contract, extra: quantity });
  }
  private extras(c: Contract, a: TenderAbout): number[][] {
    return Object.entries(c.batches).filter(([k, l]) => { const d = this.agent.party?.deal(l.at(-1)!); return Number(k) >= a.batches.count && !(d?.closed && (d.closure as { refunded?: boolean } | null)?.refunded); }).map(([, l]) => this.quantityOf(l.at(-1)!));
  }
  private quantityOf(batch: HashId): number[] { return (this.agent.deals.agreement(batch)!.offer.quotes.find(q => (q.terms as { kind?: unknown }).kind === 'batch')!.terms as unknown as BatchQuoteTerms).quantity; }
  private async ordered(contract: HashId, k: number, q: number[], body: Record<string, Json>): Promise<HashId> {
    const c = this.contract(contract), a = this.about(c), url = await this.agent.at(c.supplier, c.url, contract), extra = body.extra !== undefined;
    const ok = this.facts(contract).find(f => f.event === 'approved' && f.role === 'buyer'), start = a.sample_ms ? ok && Date.parse(ok.at) : this.agent.party?.deal(contract)?.funded_at;
    if (start === undefined) throw new Error('first the sample is approved');
    const { quote } = await this.quoted(c.supplier, url, body, a.require), t = quote.terms as unknown as BatchQuoteTerms;
    const price = await unseal(t.price as never, this.agent.keys) as unknown as { currency: string; total: number }, index = a.index ? await readIndex(this.agent.party!.client as never, a) : null;
    const sum = priceOf(a, c.price.per_prices, q), total = index ? indexed(a, sum, index.value) : sum, approved = (ok?.data as { about?: string } | undefined)?.about;
    if (t.kind !== 'batch' || t.contract !== contract || t.batch !== k || !same(t.quantity, q) || !!t.extra !== extra || (t.sample ?? null) !== (approved ?? null)) throw new Error('the quote is for another batch');
    if (!same(t.index ?? null, index)) throw new Error('the quote is not by the present value of the index');
    if (price.currency !== c.price.currency || price.total !== total) throw new Error('the price of the batch is not by the contract');
    if (t.due_at > (extra ? Date.now() + c.lead : dueAt(a, c.lead, start, k, Date.now())) + 60_000) throw new Error('the batch is promised later than by the contract');
    const id = await this.conclude(quote, url, batchPlan(a, t.due_at), price, price as unknown as Json, { onBehalf: c.onBehalf, extra: { contract, batch: k }, ...(a.for ? { for: a.for } : {}),
      others: [{ arbiters: c.arbiters, arbiter_fee_cap: { bp: 10_000, max: Number.MAX_SAFE_INTEGER } }] });
    const f = await this.agent.payer(c.onBehalf).fund(id, batchLines(a, total).map(cap => ({ cap, to: t.pay_to })));
    if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
    (c.batches[k] ??= []).push(id); this.save();
    return id;
  }
  /** The act is for this batch, whole, and by the supplier itself or a subcontractor we have agreed to. */
  private fits(c: Contract, batch: HashId, k: number, act: SupplyAct | null): boolean { return !!act && act.kind === 'batch' && act.batch === k && same(act.quantity, this.quantityOf(batch)) && (act.by === undefined || !!c.subs?.[act.by]); }
  private of(batch: HashId): { contract: HashId; k: number } {
    for (const [id, c] of Object.entries(this.s.contracts)) for (const [k, l] of Object.entries(c.batches)) if (l.includes(batch)) return { contract: id as HashId, k: Number(k) };
    throw new Error('no such batch');
  }
  /** The batch is at our gate: the agent confirms the meeting only for the act of this very batch with its whole quantity. This fixes the time, not the quality. */
  async receive(batch: HashId, link: ProximityLink): Promise<MeetingToken | null> {
    const { contract, k } = this.of(batch), c = this.contract(contract);
    return this.agent.answerMeeting(link, async m => {
      if (m.escrow !== batch || m.peerRole !== 'supplier') return false;
      const { act } = await this.find(contract, x => x.kind === 'batch' && actHash(x) === m.about);
      return this.fits(c, batch, k, act);
    });
  }
  /** What was handed over in a batch: the act and its files, as their hash in the network says. */
  async handed(batch: HashId) {
    const about = (this.facts(batch).filter(f => f.event === 'delivered' && f.role === 'supplier').at(-1)?.data as { about?: string } | undefined)?.about;
    if (!about) throw new Error('nothing has been handed over yet');
    return { about, ...await this.act(this.of(batch).contract, about) };
  }
  /** Checked: the batch is as agreed and like the sample. Paid at once. */
  async accept(batch: HashId) { const about = (this.facts(batch).find(f => f.event === 'delivered')?.data as { about?: string } | undefined)?.about; await this.fact(batch, 'accepted', about ? { about } : {}); }
  /** All batches are here: together with the supplier's word the guarantees go back at once. */
  finish(contract: HashId) { return this.fact(contract, 'finished'); }
  withdraw(contract: HashId, reason: string) { return this.fact(contract, 'withdraw', { reason }); }
  /** A dispute about a batch or about the contract itself. */
  async dispute(id: HashId, reason: string) {
    const own = this.s.contracts[id], seat = this.agent.arbiterSeat(id)!, a = this.about(own ?? this.contract(this.of(id).contract));
    await this.fact(id, 'disputed', { reason });
    const d = await this.agent.deals.deposit(id, [{ payout: own ? CONTRACT.arbiter : batchArbiter(a), cap: seat.fee.amount, to: seat.pay_to }], 'buyer');
    if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
    return this.agent.openDispute(id, reason);
  }
}
