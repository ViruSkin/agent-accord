// A carrier of profile travel/v0 (ADR 0112): sells a seat on a trip, puts the compensation into the deal right after the payment and
// boards by a meeting at the door. Lateness and cancellation come from the stations — the carrier has nothing to report and nothing to hide.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, offerId, type ArbiterFeeCap, type Did, type HashId, type Json, type ProximityLink, type Quote, writeJson } from 'accord-core';
import { hex, randomField, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import { PROFILE, DEFAULT_FEE_CAP, travelPlan, tiersOk, compTotal, compCommit, payoutsOf, samePlan, checkArbiter, boardingHash,
  type BundleT, type Call, type Connection, type Tier, type TravelPayment, type TravelQuoteTerms } from './profile.ts';

export interface StationRef { code: string; did: Did; credential: BundleT }
/** A trip of the timetable; times are ISO. */
export interface Trip { trip: string; from: string; to: string; departs_at: string; arrives_at: string; seats: number; fare: number; currency: string; tiers: Tier[]; refund_late_min: number }
export interface CarrierOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  trips: Trip[]; stations: StationRef[];
  timing: { cancel_before_ms: number; deposit_ms: number; claim_ms: number; silent_after_ms: number };
  /** Minutes needed to change between trips at a station. */
  change_min: number;
  log?: (m: string) => void;
}
interface Seat { trip: string; until?: number }

export class Carrier {
  private dir: string;
  constructor(readonly node: Node, readonly opts: CarrierOptions) {
    for (const t of opts.trips) if (!tiersOk(t.tiers)) throw new Error(`${t.trip}: compensation steps`);
    this.dir = join(node.dir, 'travel'); mkdirSync(this.dir, { recursive: true });
  }
  get did() { return this.node.did; }
  private file() { return join(this.dir, 'seats.json'); }
  /** Seats sold: agreement → trip; until — accepted but not concluded yet, held till then. */
  private sold(): Record<string, Seat> { return existsSync(this.file()) ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(this.file(), 'utf8')) as Record<string, Seat>).filter(([, s]) => s.until === undefined || s.until > Date.now())) : {}; }
  private save(x: Record<string, Seat>) { writeJson(this.file(), x); }
  free(trip: Trip) { return trip.seats - Object.values(this.sold()).filter(s => s.trip === trip.trip).length; }
  private trip(code: unknown): Trip {
    const t = this.opts.trips.find(x => x.trip === code);
    if (!t) throw new AccordError('not_found', 'we have no such trip');
    if (this.free(t) < 1) throw new AccordError('conflict', 'no seats left');
    return t;
  }
  private station(code: string): StationRef {
    const s = this.opts.stations.find(x => x.code === code);
    if (!s) throw new AccordError('internal', `the station ${code} is not configured`);
    return s;
  }
  /** The previous leg, on any carrier: it arrives at our station early enough by the timetable; how late it may be is what is left. */
  private connection(t: Trip, after: unknown): Connection | undefined {
    if (after === undefined) return undefined;
    const c = after as Call, gap = Math.floor((Date.parse(t.departs_at) - Date.parse(c?.at)) / 60_000) - this.opts.change_min;
    if (c?.what !== 'arrival' || typeof c.trip !== 'string' || c.station !== t.from || !(gap >= 0)) throw new AccordError('bad_request', 'after: an arrival at our station with enough time to change');
    return { by: this.station(t.from).did, call: { trip: c.trip, station: c.station, what: 'arrival', at: c.at }, max_late_min: gap };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = req.body as { trip?: unknown; after?: unknown } | null, t = this.trip(b?.trip), w = this.opts.timing;
        const dep = Date.parse(t.departs_at), from = this.station(t.from), to = this.station(t.to), connection = this.connection(t, b?.after), salt = hex(randomField());
        if (Date.now() >= dep) throw new AccordError('conflict', 'the trip has already left');
        const terms: TravelQuoteTerms = { trip: t.trip, fare: t.fare, currency: t.currency, tiers: t.tiers, salt,
          plan: { departure: { by: from.did, call: { trip: t.trip, station: t.from, what: 'departure', at: t.departs_at } }, arrival: { by: to.did, call: { trip: t.trip, station: t.to, what: 'arrival', at: t.arrives_at } },
            refund_late_min: t.refund_late_min, tiers: t.tiers.map(x => x.late_min), cancel_until: dep - w.cancel_before_ms, deposit_ms: w.deposit_ms, claim_ms: w.claim_ms, silent_at: Date.parse(t.arrives_at) + w.silent_after_ms,
            commit: compCommit(t.currency, compTotal(t.tiers), salt), ...(connection ? { connection } : {}) },
          stations: { [t.from]: from.credential, [t.to]: to.credential },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (ctx.roles.join(',') !== 'carrier' || Object.keys(offer.roles).sort().join(',') !== 'arbiter,carrier,passenger') throw new AccordError('forbidden', 'roles: arbiter,carrier,passenger; we are only the carrier here');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as TravelQuoteTerms, p = (offer.terms as unknown as { payment?: TravelPayment }).payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain) || p.currency !== qt.currency) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, travelPlan(qt.plan))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.carrier !== qt.deal_key || JSON.stringify(p.pay_to?.carrier) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter || !p.pay_to?.passenger) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        this.trip(qt.trip);
        this.save({ ...this.sold(), [offerId(offer)]: { trip: qt.trip, until: acceptedUntil(offer) } });
      },
      concluded: async a => {
        const id = offerId(a.offer);
        this.save({ ...this.sold(), [id]: { trip: this.termsOf(id)!.trip } });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const t = this.termsOf(e.escrow);
        if (!t) return;
        // refunded before the departure — the seat is on sale again
        if (e.kind === 'unpaid' || (e.kind === 'closed' && !this.node.hasFact(e.escrow, 'boarded', 'carrier'))) { const { [e.escrow]: _, ...rest } = this.sold(); this.save(rest); }
        if (e.kind === 'line' && e.line?.payout === 0 && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) await this.secure(e.escrow as HashId, t, e.line.opening.cap);
      },
    };
  }
  private termsOf(id: string): TravelQuoteTerms | null {
    const o = this.node.deals().deal(id as HashId)?.agreement.offer;
    return o?.profile === PROFILE ? o.quotes.find(q => q.issuer === this.did)!.terms as unknown as TravelQuoteTerms : null;
  }
  /** Paid in full — the compensation and the arbiter's guarantee go into the deal at once. */
  private async secure(id: HashId, t: TravelQuoteTerms, paid: number) {
    if (paid !== t.fare) { this.opts.log?.(`the fare in ${id} is wrong — not boarding`); return; }
    const o = this.node.deals().deal(id)!.agreement.offer.terms as Record<string, Json>, p = o.payment as unknown as TravelPayment, n = payoutsOf(t.tiers.length);
    const put = async (lines: Parameters<Node['deposit']>[3], cond?: Parameters<Node['deposit']>[4]) => {
      if (!lines.length || this.node.hasLine(id, lines[0]!.payout, 'carrier')) return;
      const r = await this.node.deposit(id, 'carrier', p.currency, lines, cond).catch(e => ({ ok: false, error: (e as Error).message }));
      if (!r.ok) this.opts.log?.(`deposit in ${id}: ${(r as { error?: string }).error}`);
    };
    await put(t.tiers.map((x, i) => ({ payout: n.comp(i), cap: x.amount, to: p.pay_to.passenger! })), { min: compTotal(t.tiers), salt: t.salt });
    const offer = this.node.deals().deal(id)!.agreement.offer, aq = (o.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
    await put([{ payout: n.arbiter, cap: ((aq.terms as Record<string, Json>).fee as unknown as { amount: number }).amount, to: p.pay_to.arbiter! }]);
  }

  /** The door: a meeting with the passenger's device under the trip. Whoever has not paid does not get in. */
  async board(id: HashId, link: ProximityLink) {
    const t = this.termsOf(id);
    if (!t || this.node.party!.deal(id)?.closed !== false) throw new Error('no seat under this deal');
    if (!this.node.party!.myLines(id).some(l => l.payout === 0 && l.opening?.cap === t.fare)) throw new Error('the seat is not paid');
    const about = boardingHash(t.plan.departure.call);
    const cosign = await this.node.meet(id, link, { with: 'passenger', role: 'carrier', about });
    return this.node.fact(id, 'boarded', { about, cosign: cosign as unknown as Json }, 'carrier');
  }
}
