// The buying side of an enterprise or an agency (ADR 0167, profile supply/v0): a tender with requirements and points, contracts with the
// winners, an approved sample, batches with a meeting at delivery. An enterprise buys through its people: the tender is in its name, the
// money is its joint purse (ADR 0128).
import { join } from 'node:path';
import { AccordError, AUCTION_PROFILE, blobId, createEnvelope, fromB64u, hashId, HttpChannel, readJson, replyTo, request, seal, seatParts, signMeeting, unseal, verifyCredentialBundle, withSeat, writeJson,
  type AuctionLot, type AuctionResult, type AuctionScore, type Auctioneer, type DealBehavior, type Did, type HashId, type Json, type MeetingToken, type MessageHandler, type ProximityLink, type Quote } from 'accord-core';
import { gatherLot, seatOf, type ArbiterRules, type PlanPublic, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import { agentAuctioneer, type Agent } from '../../src/index.ts';
import { recipientBehavior, recipientHandlers } from '../parcel/parcel.ts';
import { PROFILE as PARCEL } from '../parcel/profile.ts';
import { PROFILE, SCHEMA, RT_TENDER, RT_AWARD, MT_ACT, MT_RECEIVED, CONTRACT, DEFAULT_FEE_CAP, aboutHash, actHash, batchArbiter, batchLines, batchPlan, contractPlan, contractPrice, dueAt, handedOver, leadOf, requirementError, same, shareOf, tenderErrors,
  type Award, type BatchQuoteTerms, type BundleT, type ContractPrice, type ContractQuoteTerms, type SupplyAct, type TenderAbout } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
type Payer = Parameters<Agent['payer']>[0];
export interface TenderPlan extends Omit<TenderAbout, 'v' | 'public' | 'shares'> {
  shares?: number[]; public?: boolean; currency: string; max_price: number; min_price?: number; deposit: number; close_ms: number; reveal_ms: number; pay_ms: number; reserve?: number; score?: AuctionScore;
}
export interface Winner { slot: number; supplier: Did; url: string; name: string; price: number; contract?: HashId }
interface Contract { lot: string; slot: number; supplier: Did; url: string; lead: number; price: ContractPrice; arbiters: Did[]; batches: Record<number, HashId[]>; onBehalf?: Payer }
interface Saved { lots: Record<string, AuctionLot>; indexers: Record<string, Did>; bidders: Record<string, { did: Did; name: string }>; contracts: Record<string, Contract>; /** parcels signed for and the batch each has brought */ parcels?: Record<string, HashId> }

export class Procurement {
  readonly auction: Auctioneer;
  private readonly s: Saved;
  constructor(readonly agent: Agent, readonly o: { chain: ChainRef; /** a live list */ arbiters: TrustedArbiters; publicUrl: string; log?: (s: string) => void }) {
    this.s = readJson<Saved>(this.file, { lots: {}, indexers: {}, bidders: {}, contracts: {} });
    this.auction = agentAuctioneer(agent, { chains: [o.chain.did], get arbiters() { return o.arbiters.trusted.map(a => a.did); }, ...(o.log ? { log: o.log } : {}), admit: (lot, offer) => this.admit(lot, offer) });
    this.auction.onResult(r => void this.award(r).catch(e => o.log?.(`tender ${r.lot}: the award was not published: ${(e as Error).message}`)));
  }
  private get file() { return join(this.agent.dir, 'procurement.json'); }
  private save() { writeJson(this.file, this.s); }
  stop() { this.auction.stop(); }

  // ---------- tender ----------

  /** Announce a tender: the whole lot goes into the record, so a supplier sees that the terms are the same for everybody. */
  async open(indexer: Did, p: TenderPlan): Promise<AuctionLot> {
    const { currency, max_price, min_price, deposit, close_ms, reveal_ms, pay_ms, reserve, score, shares, public: pub, ...rest } = p, places = shares ?? [100];
    if (rest.for !== undefined) this.agent.actingFor(rest.for, PROFILE, 'buyer');
    const about: TenderAbout = { v: 0, ...rest, shares: places, ...(pub ? { public: true } : {}) };
    const lot: AuctionLot = { lot: `supply:${hashId({ about, at: Date.now(), by: this.agent.did } as unknown as Json).slice(7, 31)}`, currency, min_price: min_price ?? 1, max_price, reverse: true, deposit, closes_at: new Date(Date.now() + close_ms).toISOString(), reveal_ms, pay_ms,
      ...(reserve ? { reserve } : {}), ...(score ? { score } : {}), ...(places.length > 1 ? { winners: places.length } : {}), ...(pub ? { open: true } : {}), about: about as unknown as Json };
    const bad = tenderErrors(lot);
    if (bad.length) throw new Error(`tender: ${bad.join('; ')}`);
    this.auction.open(lot);
    this.s.lots[lot.lot] = lot; this.s.indexers[lot.lot] = indexer; this.save();
    const r = await this.agent.publishTo(indexer, SCHEMA, RT_TENDER, { code: lot.lot, title: about.title, description: about.description, category: about.category, ...(about.delivery ? { delivery: about.delivery } : {}), ...(about.place ? { place: about.place } : {}), quantity: about.quantity, unit: about.unit, closes_at: lot.closes_at,
      max_price: { amount: max_price, currency }, public: !!pub, require: about.require.map(x => x.claim), lot: JSON.stringify(lot) } as unknown as Json, { publicUrl: this.o.publicUrl, disclose: ['human', 'organization', 'legal_name'] });
    if (!r.accepted) throw new Error(`the indexer did not accept the tender: ${r.errors.join('; ')}`);
    return lot;
  }
  /** Whoever bids shows what the tender requires. The answer depends only on the requirements announced. */
  private async admit(lot: AuctionLot, offer: { roles: Record<string, Did>; terms: Json }): Promise<string | null> {
    if (!this.s.lots[lot.lot]) return null;
    const who = offer.roles.bidder!, sealed = (offer.terms as { evidence?: Json }).evidence;
    if (!sealed) return 'nothing was shown';
    const v = verifyCredentialBundle(await unseal(sealed as never, this.agent.keys), who, (await this.agent.trust()).view);
    if (!v.ok) return `passport: ${v.errors.join('; ')}`;
    this.s.bidders[who] = { did: who, name: String(v.claims.legal_name ?? '') }; this.save();
    return requirementError((lot.about as unknown as TenderAbout).require, v.claims);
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
    return { ...recipientHandlers(this.agent), [MT_RECEIVED]: async env => {
      const b = env.body as { batch?: unknown; about?: unknown } | null, cosign = await this.received(env.from, String(b?.batch) as HashId, String(b?.about));
      return replyTo(this.agent.keys, env, { type: MT_RECEIVED, body: { cosign } as unknown as Json });
    } };
  }
  /** A delivery service has brought a batch, or ours has collected it: the parcel was signed for, so we sign for the batch — as for the time of a meeting, not for the quality. */
  private async received(from: Did, batch: HashId, about: string): Promise<MeetingToken> {
    const no = (m: string) => new AccordError('forbidden', m), at = this.of(batch), c = this.contract(at.contract);
    if (c.supplier !== from) throw no('this is not your batch');
    const { act } = await this.act(at.contract, about), q = shareOf(this.about(c), c.slot)[at.k], parcel = act.parcel;
    if (act.kind !== 'batch' || act.batch !== at.k || act.quantity !== q || !parcel) throw no('the act is not for this whole batch');
    await this.agent.party!.caughtUp();
    const o = (this.agent.deals.agreement(parcel) ?? this.agent.provided().deal(parcel)?.agreement)?.offer;
    if (o?.profile !== PARCEL || o.roles.sender !== from || o.roles.recipient !== this.agent.did || !handedOver(this.about(c), this.facts(parcel))) throw no('we have not received this parcel');
    if ((this.s.parcels?.[parcel] ?? batch) !== batch) throw no('this parcel has brought another batch');
    this.s.parcels = { ...this.s.parcels, [parcel]: batch }; this.save();
    return signMeeting(this.agent.party!.keyFor(batch), { role: 'buyer', escrow: batch, about });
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
    const terms = { ...(o.extra ?? {}), supplier_url: url, price: await seal(secret, [me.did, quote.issuer]), ...lot,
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
    const a = lot.about as unknown as TenderAbout, { quote } = await this.quoted(w.bidder, o.url, { tender: lotId } as Json, a.require), t = quote.terms as unknown as ContractQuoteTerms;
    const price = await unseal(t.price as never, this.agent.keys) as unknown as ContractPrice, lead = leadOf(a, w.values);
    if (t.kind !== 'contract' || t.tender !== lotId || t.slot !== slot || t.about !== aboutHash(lot) || t.lead_ms !== lead || !same(t.values ?? null, w.values ?? null)) throw new Error('the contract is not on the terms of the tender and the bid');
    if (!same(price, contractPrice(a, slot, lot.currency, w.price))) throw new Error('the price of the contract is not the price of the bid');
    const id = await this.conclude(quote, o.url, contractPlan(a, price, lead), price, price as unknown as Json, { onBehalf: o.onBehalf, ...(a.for ? { for: a.for } : {}),
      extra: { tender: lotId, slot, ...(o.address ? { address: await seal(o.address, [this.agent.did, w.bidder]) as unknown as Json } : {}) } });
    const put = this.deposited(id);
    const f = await this.agent.payer(o.onBehalf).fund(id, [{ cap: price.buyer, to: t.pay_to }]);
    if (!f.ok) throw new Error(`our guarantee was not locked: ${f.error}`);
    this.s.contracts[id] = { lot: lotId, slot, supplier: w.bidder, url: o.url, lead, price, arbiters: seatOf(this.agent.deals.agreement(id)!.offer)!.candidates.map(c => c.did), batches: {}, ...(o.onBehalf ? { onBehalf: o.onBehalf } : {}) }; this.save();
    await put;
    await this.auction.fulfil(lotId, slot);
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
  async order(contract: HashId, k: number): Promise<HashId> {
    const c = this.contract(contract), a = this.about(c), q = shareOf(a, c.slot)[k], url = await this.agent.at(c.supplier, c.url, contract);
    if (q === undefined) throw new Error('there is no such batch in the contract');
    const ok = this.facts(contract).find(f => f.event === 'approved' && f.role === 'buyer'), start = a.sample_ms ? ok && Date.parse(ok.at) : this.agent.party?.deal(contract)?.funded_at;
    if (start === undefined) throw new Error('first the sample is approved');
    const { quote } = await this.quoted(c.supplier, url, { contract, batch: k } as Json, a.require), t = quote.terms as unknown as BatchQuoteTerms;
    const price = await unseal(t.price as never, this.agent.keys) as unknown as { currency: string; total: number }, total = q / a.per * c.price.per_price;
    const approved = (ok?.data as { about?: string } | undefined)?.about;
    if (t.kind !== 'batch' || t.contract !== contract || t.batch !== k || t.quantity !== q || (t.sample ?? null) !== (approved ?? null)) throw new Error('the quote is for another batch');
    if (price.currency !== c.price.currency || price.total !== total) throw new Error('the price of the batch is not by the contract');
    if (t.due_at > dueAt(a, c.lead, start, k, Date.now()) + 60_000) throw new Error('the batch is promised later than by the contract');
    const id = await this.conclude(quote, url, batchPlan(a, t.due_at), price, price as unknown as Json, { onBehalf: c.onBehalf, extra: { contract, batch: k }, ...(a.for ? { for: a.for } : {}),
      others: [{ arbiters: c.arbiters, arbiter_fee_cap: { bp: 10_000, max: Number.MAX_SAFE_INTEGER } }] });
    const f = await this.agent.payer(c.onBehalf).fund(id, batchLines(a, total).map(cap => ({ cap, to: t.pay_to })));
    if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
    (c.batches[k] ??= []).push(id); this.save();
    return id;
  }
  private of(batch: HashId): { contract: HashId; k: number } {
    for (const [id, c] of Object.entries(this.s.contracts)) for (const [k, l] of Object.entries(c.batches)) if (l.includes(batch)) return { contract: id as HashId, k: Number(k) };
    throw new Error('no such batch');
  }
  /** The batch is at our gate: the agent confirms the meeting only for the act of this very batch with its whole quantity. This fixes the time, not the quality. */
  async receive(batch: HashId, link: ProximityLink): Promise<MeetingToken | null> {
    const { contract, k } = this.of(batch), c = this.contract(contract), q = shareOf(this.about(c), c.slot)[k];
    return this.agent.answerMeeting(link, async m => {
      if (m.escrow !== batch || m.peerRole !== 'supplier') return false;
      const { act } = await this.find(contract, x => x.kind === 'batch' && actHash(x) === m.about);
      return act?.batch === k && act.quantity === q;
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
