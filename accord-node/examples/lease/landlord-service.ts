// Example of a landlord node (ADR 0037, profile lease/v0): a flat or a house by the month. An agreement quote with a title
// document, a check of the tenant's passport, acceptance only by the profile's plan with an arbiter drawn by lot, a guarantee of the arbiter's
// fee, check-in and move-out acts with a meeting of the tenant, monthly payments — each a separate deal under the agreement.
// The landlord charges nothing by itself: the tenant's agent pays, and the debt at move-out comes from the deposit by the act signed by the tenant.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, AUCTION_PROFILE, type Auctioneer, verifyCredentialBundle, replyTo, presentDocument, type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap,
  type Quote, type MessageHandler, type ProximityLink, type HeldDocument, writeJson } from 'accord-core';
import { commitAmount, type DealEvent, factBy } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { nodeAuctioneer } from '../../src/auction.ts';
import { noticeAt, firstRent, type EarlyExit, PROFILE, PAYOUT, MAX_MONTHS, DEFAULT_FEE_CAP, leasePlan, monthPlan, samePlan, checkLeaseArbiter, actHash, actId, moveoutDebt,
  type Act, type BundleT, type Money, type Geo, type LandlordQuoteTerms, type MonthQuoteTerms, type PricePart, type LeasePayment, type LeaseTiming } from './profile.ts';

/** Home: id from the title document, the document itself, the monthly price and the deposit. */
export interface Unit { id: string; title: HeldDocument; kind: 'apartment' | 'house' | 'room'; rooms: number; area_m2: number; rent: Money; deposit: Money; location: Geo; furnished: boolean }
export interface LandlordOptions {
  chains: Did[];
  /** Trusted accreditors — tenants' passports and arbiters (a live list). */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  timing: LeaseTiming;
  /** Early move-out rules (in the quote). Absent — the tenant pays only the started months. */
  early_exit?: EarlyExit;
  log?: (s: string) => void;
}

/** What the landlord keeps about an agreement: home, term, price, paid months, acts. */
interface DealFile { unit: string; tenant: Did; from: string; months: number; rent: number; paid: number[]; checkin?: Act; moveout?: Act; pending?: Act }

interface Busy { unit: string; quote: string; until?: number }

export class Landlord {
  readonly units = new Map<string, Unit>();
  /** Auction for the right to rent (ADR 0084): the organizer is from the core, the host is the node. */
  readonly auction: Auctioneer;
  constructor(readonly node: Node, readonly opts: LandlordOptions) {
    mkdirSync(this.dDir, { recursive: true });
    this.auction = nodeAuctioneer(node, { chains: opts.chains, arbiters: opts.arbiters, ...(opts.log ? { log: opts.log } : {}) });
  }
  stop() { this.auction.stop(); }
  private lotsFile() { return join(this.dDir, 'auctions.json'); }
  /** Homes at auction: the lot and the agreement term. */
  lots(): Record<string, { lot: string; months: number }> { return existsSync(this.lotsFile()) ? JSON.parse(readFileSync(this.lotsFile(), 'utf8')) : {}; }
  /**
   * Let by auction: the bid is the monthly price for a term of months, not below min_rent; the bid deposit is no more than min_rent (it
   * is credited to the first month). During the auction and after it, an agreement for this home is only with the winner.
   */
  async startAuction(unit: string, o: { months: number; min_rent: number; deposit: number; close_ms: number; reveal_ms: number; pay_ms: number; reserve?: number; indexer?: Did }) {
    const u = this.units.get(unit);
    if (!u || !this.free(unit) || this.lots()[unit]) throw new Error('the home is taken or already at auction');
    if (!Number.isSafeInteger(o.months) || o.months < 1 || o.months > MAX_MONTHS || o.deposit > o.min_rent) throw new Error(`term 1..${MAX_MONTHS}, the bid deposit no more than the minimum monthly price`);
    const lot = `lease:${unit}:${Date.now()}`, closes_at = new Date(Date.now() + o.close_ms).toISOString();
    this.auction.open({ lot, currency: u.rent.currency, min_price: o.min_rent, deposit: o.deposit, closes_at, reveal_ms: o.reveal_ms, pay_ms: o.pay_ms, ...(o.reserve ? { reserve: o.reserve } : {}) });
    writeJson(this.lotsFile(), { ...this.lots(), [unit]: { lot, months: o.months } });
    if (o.indexer) await this.node.publish(o.indexer, 'lease', 'lease.unit', { ...unitCard(u), auction: { lot, months: o.months, closes_at, min_rent: o.min_rent, deposit: o.deposit } } as unknown as Json);
    this.opts.log?.(`${unit}: auction ${lot} from ${o.min_rent} per month for ${o.months} months`);
    return lot;
  }
  /** The lot of an agreement (if the agreement came from an auction). */
  private lotOf(q: Quote) { return (q.terms as unknown as LandlordQuoteTerms).auction; }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'lease'); }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeJson(join(this.dDir, `${id.replace(':', '-')}.json`), d); }
  private busyFile() { return join(this.dDir, 'busy.json'); }
  /** until — accepted but not concluded yet: held till then. */
  private busy(): Busy[] { return existsSync(this.busyFile()) ? (JSON.parse(readFileSync(this.busyFile(), 'utf8')) as Busy[]).filter(b => b.until === undefined || b.until > Date.now()) : []; }
  private take(b: Busy) { writeJson(this.busyFile(), [...this.busy().filter(x => x.quote !== b.quote), b]); }
  private free(unit: string) { return !this.busy().some(b => b.unit === unit); }
  private release(quote: string) { writeJson(this.busyFile(), this.busy().filter(b => b.quote !== quote)); }
  addUnit(u: Unit) { this.units.set(u.id, u); }
  /** Which months of the agreement are paid (0 — at conclusion). */
  paid(id: HashId): number[] { return this.dealFile(id)?.paid ?? []; }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        if (this.auction.isQuote(req)) return this.auction.quote(req);
        const b = (req.body ?? {}) as { unit?: unknown; months?: unknown; lease?: unknown; month?: unknown; renew_of?: unknown; lot?: unknown };
        if (typeof b.lease === 'string') {
          // monthly payment under an agreement: only the tenant of this agreement, only for a month of the term that is not paid yet
          const d = this.dealFile(b.lease), k = Number(b.month);
          if (!d || d.tenant !== req.from) throw new AccordError('forbidden', 'this is not your agreement');
          if (d.moveout) throw new AccordError('conflict', 'the agreement has ended: the tenant moved out');
          if (!Number.isSafeInteger(k) || k < 1 || k >= d.months || d.paid.includes(k)) throw new AccordError('conflict', `month ${k} does not need to be paid`);
          const terms: MonthQuoteTerms = { lease: b.lease, month: k, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        // renewal: only the tenant of an active agreement; it starts at the end of the previous term, the price is the current one
        const old = typeof b.renew_of === 'string' ? this.dealFile(b.renew_of) : null;
        if (b.renew_of !== undefined && (!old || old.tenant !== req.from || old.moveout)) throw new AccordError('forbidden', 'you can renew only your own active agreement');
        const u = old ? this.units.get(old.unit) : typeof b.unit === 'string' ? this.units.get(b.unit) : undefined;
        if (!u) throw new AccordError('not_found', 'no such home');
        const months = Number(b.months);
        if (!Number.isSafeInteger(months) || months < 1 || months > MAX_MONTHS) throw new AccordError('bad_request', `{ unit, months 1..${MAX_MONTHS} }`);
        if (!old && !this.free(u.id)) throw new AccordError('conflict', 'the home is already let');
        // by auction: an agreement only with the winner, the term comes from the lot, the monthly price is their bid, the bid deposit goes into the first month
        const onLot = old ? undefined : this.lots()[u.id];
        let rent = u.rent, credit: Money | undefined;
        if (onLot) {
          const w = this.auction.winner(onLot.lot);
          if (b.lot !== onLot.lot) throw new AccordError('forbidden', 'this home is let by auction');
          if (!w) throw new AccordError('conflict', 'the auction is not finished yet or there is no winner');
          if (w.bidder !== req.from) throw new AccordError('forbidden', 'another bidder won the auction');
          if (months !== onLot.months) throw new AccordError('forbidden', `the term is ${onLot.months} months, as in the auction`);
          const due = this.auction.due(onLot.lot)!;
          rent = { ...u.rent, amount: w.price }; credit = { ...u.rent, amount: due.credit };
        }
        const from = old ? new Date(Date.parse(old.from) + old.months * this.opts.timing.period_ms) : new Date();
        // check-in under the new agreement — on its start day: the move-out act of the previous one and the check-in act of the new one are one meeting
        const timing = old ? { ...this.opts.timing, checkin_ms: Math.max(0, from.getTime() - Date.now()) + this.opts.timing.checkin_ms } : this.opts.timing;
        const price: PricePart = { rent, deposit: u.deposit, ...(credit ? { credit } : {}) };
        const terms: LandlordQuoteTerms = { unit: u.id, from: from.toISOString(), months, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          timing, ...(this.opts.early_exit ? { early_exit: this.opts.early_exit } : {}), ...(old ? { renew_of: b.renew_of as string } : {}), ...(onLot ? { auction: onLot.lot } : {}), title: presentDocument(u.title, ['property', 'kind', 'description']),
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (offer.profile === AUCTION_PROFILE) return this.auction.accept(offer, ctx);
        if (!ctx.roles.includes('landlord') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the landlord in a lease');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as LeasePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if ((q.terms as Record<string, Json>).lease !== undefined) {
          const mq = q.terms as unknown as MonthQuoteTerms;
          if (Object.keys(offer.roles).sort().join(',') !== 'landlord,tenant') throw new AccordError('forbidden', 'the roles in a monthly payment are tenant and landlord');
          if (t.lease !== mq.lease || t.month !== mq.month) throw new AccordError('forbidden', 'the payment does not follow our quote');
          const d = this.dealFile(mq.lease);
          if (!d || d.tenant !== offer.roles.tenant || d.moveout || d.paid.includes(mq.month)) throw new AccordError('conflict', 'this month does not need to be paid');
          if (p.currency !== (this.node.deals().deal(mq.lease as HashId)?.agreement.offer.terms as unknown as { payment: LeasePayment } | undefined)?.payment.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the agreement');
          if (!samePlan(p.plan, monthPlan())) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
          if (p.keys?.landlord !== mq.deal_key || JSON.stringify(p.pay_to?.landlord) !== JSON.stringify(mq.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quote');
          return;
        }
        const qt = q.terms as unknown as LandlordQuoteTerms;
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,landlord,tenant') throw new AccordError('forbidden', 'the roles in a lease are tenant, landlord and arbiter');
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (p.currency !== price.rent.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        try { checkLeaseArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, leasePlan(qt.months, qt.timing))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.landlord !== qt.deal_key || JSON.stringify(p.pay_to?.landlord) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        // the tenant is a person with a passport; the passport is sealed for us and goes nowhere else
        const cred = await unseal(t.tenant_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        if (!this.opts.trust) throw new AccordError('forbidden', 'we have no way to check the tenant\'s passport');
        const v = verifyCredentialBundle(cred, offer.roles.tenant!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `tenant passport: ${v.errors.join('; ')}`);
        if (v.claims.human !== true || typeof v.claims.anchor !== 'string') throw new AccordError('forbidden', 'the tenant must be a person with an anchor');
        if (qt.renew_of) { const old = this.dealFile(qt.renew_of); if (!old || old.tenant !== offer.roles.tenant || old.moveout) throw new AccordError('forbidden', 'renewal is only for the tenant of an active agreement'); }
        else if (!this.free(qt.unit)) throw new AccordError('conflict', 'the home is already let');
        if (qt.auction && this.lots()[qt.unit]?.lot !== qt.auction) throw new AccordError('conflict', 'this auction is already closed');
        this.take({ unit: qt.unit, quote: q.id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        if ((q.terms as Record<string, Json>).lease !== undefined) return;
        this.take({ unit: (q.terms as unknown as LandlordQuoteTerms).unit, quote: q.id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (this.auction.isDeal(e.escrow)) return this.auction.escrow(e);
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as LeasePayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const mine = e.kind === 'line' && e.line?.payout === PAYOUT.rent && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner);
        if (typeof t.lease === 'string') {
          // monthly payment: mark it in the agreement
          if (!mine) return;
          const lf = this.dealFile(t.lease);
          if (!lf || e.line!.opening!.cap !== lf.rent) { this.opts.log?.(`payment ${e.escrow} is not the monthly price`); return; }
          this.saveDeal(t.lease, { ...lf, paid: [...new Set([...lf.paid, Number(t.month)])].sort((x, y) => x - y) });
          this.opts.log?.(`agreement ${t.lease}: month ${Number(t.month) + 1} paid`);
          return;
        }
        if (e.kind === 'closed' || e.kind === 'unpaid' || factBy(e, 'moved_out', 'landlord')) this.release(q.id);
        // by auction: the first month goes to the landlord (checked in) — the bid deposit is credited; the agreement fell through — the bid deposit goes back
        const lot = this.lotOf(q);
        if (lot && e.line?.payout === PAYOUT.rent && e.kind === 'released') { await this.auction.credit(lot); this.dropLot(lot); }
        if (lot && e.line?.payout === PAYOUT.rent && e.kind === 'refundable') { await this.auction.settle(lot); this.dropLot(lot); }
        if (!mine) return;
        const qt = q.terms as unknown as LandlordQuoteTerms;
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (e.line!.opening!.cap !== firstRent(price)) { this.opts.log?.(`the payment for ${e.escrow} is wrong — no check-in`); return; }
        if (lot) await this.auction.bought(lot);
        // repeat (snapshot after connecting): the agreement is already recorded — do not overwrite it, do not deposit the guarantee twice
        if (!this.dealFile(e.escrow)) this.saveDeal(e.escrow, { unit: qt.unit, tenant: offer.roles.tenant!, from: qt.from, months: qt.months, rent: price.rent.amount, paid: [0] });
        if (this.node.hasLine(e.escrow, PAYOUT.arbiter, 'landlord')) return;
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'landlord', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `agreement for ${qt.unit} paid, arbiter guarantee deposited` : `guarantee not deposited: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** The auction ended with an agreement or its failure: the home is no longer at auction. */
  private dropLot(lot: string) { const all = this.lots(); for (const [u, l] of Object.entries(all)) if (l.lot === lot) delete all[u]; writeJson(this.lotsFile(), all); }

  /** Early move-out rules from our quote and the tenant's notice (from the network). */
  private earlyOf(id: HashId): { early?: EarlyExit; notice_at?: string | null } {
    const q = this.node.deals().deal(id)?.agreement.offer.quotes.find(x => x.issuer === this.did);
    const early = (q?.terms as unknown as LandlordQuoteTerms | undefined)?.early_exit;
    return early ? { early, notice_at: noticeAt((this.node.party?.deal(id)?.facts ?? []) as never) } : {};
  }
  /** Check-in act: photos, meters, keys. The tenant looks at it and confirms the meeting under this act. */
  checkinAct(id: HashId, o: { photos: string[]; meters: Record<string, number>; keys: number }): Act {
    const d = this.dealFile(id);
    if (!d) throw new Error('the agreement is not paid');
    const act: Act = { kind: 'checkin', unit: d.unit, photos: o.photos, meters: o.meters, keys: o.keys, at: new Date().toISOString() };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Check in: a meeting with the tenant over the near channel under the act (ADR 0026); from this moment the first month goes to the landlord. */
  async checkIn(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'tenant', role: 'landlord', about: actHash(act) });
    const r = await this.node.fact(id, 'checked_in', { about: actHash(act), cosign: cosign as unknown as Json });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, checkin: act }); }
    return r;
  }
  /** Move-out act: photos, meters, keys; debt — by the started months minus the paid ones; damage — if any, with a description. */
  moveoutAct(id: HashId, o: { photos: string[]; meters: Record<string, number>; keys: number; damage?: number; damage_note?: string }): Act {
    const d = this.dealFile(id);
    if (!d?.checkin) throw new Error('the tenant never checked in');
    const at = new Date().toISOString();
    const debt = moveoutDebt({ from: d.from, at, months: d.months, period_ms: this.opts.timing.period_ms, paid: d.paid.length, rent: d.rent,
        ...this.earlyOf(id) });
    const act: Act = { kind: 'moveout', unit: d.unit, photos: o.photos, meters: o.meters, keys: o.keys, at, ...debt,
      damage: o.damage ?? 0, ...(o.damage_note ? { damage_note: o.damage_note } : {}), sums: { deduction: commitAmount(debt.debt + (o.damage ?? 0)) } };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Take the home back: a meeting under the move-out act; from the deposit — debt and damage (hidden, openings go to both sides). */
  async checkOut(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'tenant', role: 'landlord', about: actHash(act) });
    const offer = this.node.deals().deal(id)!.agreement.offer;
    const both = [offer.roles.tenant!, this.did];
    const r = await this.node.fact(id, 'moved_out', { about: actHash(act), act: actId(act), cosign: cosign as unknown as Json }, 'landlord',
      { deduction: { value: (act.debt ?? 0) + (act.damage ?? 0), to: both, commit: act.sums!.deduction } });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, moveout: act }); }
    return r;
  }
  /** A dispute goes to the arbiter (the tenant did not sign the move-out act, stopped paying and does not leave). */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }); }

  /** Message lease.act: the tenant of this agreement collects the act they are about to sign. */
  handlers(): Record<string, MessageHandler> {
    return {
      'lease.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.tenant !== env.from) throw new AccordError('forbidden', 'this is not your agreement');
        const f = this.dealFile(id);
        return replyTo(this.node.keys, env, { type: 'lease.act', body: { pending: (f?.pending ?? null) as unknown as Json, checkin: (f?.checkin ?? null) as unknown as Json } });
      },
    };
  }
}

/** Publish the landlord's profile and homes in the indexer's catalog (schema lease). */
export async function publishUnits(l: Landlord, indexer: Did, card: { name: string; kind: 'company' | 'private'; description?: string }) {
  await l.node.publish(indexer, 'lease', 'lease.landlord', card as unknown as Json);
  for (const u of l.units.values()) await l.node.publish(indexer, 'lease', 'lease.unit', unitCard(u) as unknown as Json);
}
const unitCard = (u: Unit) => ({ unit: u.id, kind: u.kind, rooms: u.rooms, area_m2: u.area_m2, rent: u.rent, deposit: u.deposit, location: u.location, furnished: u.furnished });
