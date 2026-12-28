// Example: a guide or a tour company (profile tours/v0, ADR 0088). Trips are in the indexer's catalog; each trip has a network group
// with a threshold. A tourist pays into their own deal; the guide, having seen the payment (the amount as in the quote), admits the deal into the group. At
// the moment of decision the network counts the admitted payments: enough — the trip takes place, the money goes to the guide on each check-in (a meeting over
// the near channel); not enough — everything goes back to everyone by itself. No more than max places: the group is full — no quotes.
import { AccordError, type Did, type Json, type HashId, type ProximityLink } from 'accord-core';
import { Party, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, tourPlan, samePlan, type Trip, type Money, type TourQuoteTerms, type TourPayment } from './profile.ts';

export interface TripSpec { code: string; title: string; place: string; starts_in_ms: number; duration_ms: number; decide_before_ms: number; price: Money; min: number; max: number }
export interface GuideOptions { chains: Did[]; quote_ttl_ms?: number; log?: (s: string) => void }
interface TripState { trip: Trip; group: string; joined: Set<string>; outcome: 'reached' | 'failed' | null }

export class Guide {
  readonly trips = new Map<string, TripState>();
  private holds = new Map<string, { code: string; until: number }>();
  private joining = new Set<string>();
  private outcomeListeners = new Set<(code: string, outcome: 'reached' | 'failed', count: number) => void>();
  constructor(readonly node: Node, readonly opts: GuideOptions) {}
  get did(): Did { return this.node.did; }

  /** A new trip: a network group with a threshold and a moment of decision; to the catalog — if an indexer is given. */
  async addTrip(s: TripSpec, indexer?: Did): Promise<Trip> {
    const now = Date.now();
    const trip: Trip = { code: s.code, title: s.title, place: s.place, starts_at: now + s.starts_in_ms, ends_at: now + s.starts_in_ms + s.duration_ms,
      decide_at: now + s.starts_in_ms - s.decide_before_ms, price: s.price, min: s.min, max: s.max };
    if (trip.decide_at <= now) throw new Error('the decision must be later than now');
    const r = await this.node.party!.openGroup(`trip:${s.code}`, { min: s.min, max: s.max, decide_at: trip.decide_at });
    if (!r.ok) throw new Error(`group not opened: ${r.error}`);
    this.trips.set(s.code, { trip, group: r.group, joined: new Set(), outcome: null });
    if (indexer) await this.node.publish(indexer, 'tours', 'tour.trip', { code: trip.code, title: trip.title, place: trip.place,
      starts_at: new Date(trip.starts_at).toISOString(), duration_min: Math.max(1, Math.round(s.duration_ms / 60_000)), price: trip.price, min: trip.min, max: trip.max } as unknown as Json);
    return trip;
  }
  /** The guide's profile — to the indexer's catalog (schema tours). */
  publishCard(indexer: Did, card: { name: string; description?: string }) { return this.node.publish(indexer, 'tours', 'tour.guide', card as unknown as Json); }
  /** Outcome of the trip's group (from the network, at the moment of decision). */
  onOutcome(fn: (code: string, outcome: 'reached' | 'failed', count: number) => void) { this.outcomeListeners.add(fn); return () => this.outcomeListeners.delete(fn); }
  private held(code: string) { const now = Date.now(); let n = 0; for (const [k, h] of this.holds) { if (h.until <= now) this.holds.delete(k); else if (h.code === code) n++; } return n; }
  /** Deals of a trip (by our quote). */
  private dealsOf(code: string): HashId[] {
    return this.node.deals().deals().filter(d => d.agreement.offer.quotes.some(q => q.issuer === this.did && (q.terms as unknown as TourQuoteTerms).trip?.code === code)).map(d => d.id);
  }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const code = String((req.body as { trip?: unknown } | null)?.trip ?? '');
        const t = this.trips.get(code);
        if (!t) throw new AccordError('not_found', 'no such trip');
        if (t.outcome !== null || t.trip.decide_at <= Date.now()) throw new AccordError('conflict', 'sign-up for the trip is closed');
        if (t.joined.size + this.held(code) >= t.trip.max) throw new AccordError('sold_out', 'no places left in the group');
        this.holds.set(req.id, { code, until: Date.now() + ttl });
        const terms: TourQuoteTerms = { trip: t.trip, group: t.group, hold: req.id, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('guide')) throw new AccordError('forbidden', 'our quote is not in the offer');
        if (Object.keys(offer.roles).sort().join(',') !== 'guide,tourist') throw new AccordError('forbidden', 'the roles in a trip are tourist and guide');
        const t = q.terms as unknown as TourQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as TourPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted network');
        if (p.currency !== t.trip.price.currency) throw new AccordError('forbidden', 'the payment must be in the trip currency');
        if (!samePlan(p.plan, tourPlan({ group: t.group, end_at: t.trip.ends_at }))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.guide !== t.deal_key) throw new AccordError('forbidden', 'the guide key must be from our quote');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as TourQuoteTerms, st = this.trips.get(qt.trip.code);
        if (!st) return;
        if (e.kind === 'joined') { st.joined.add(e.escrow); this.holds.delete(qt.hold); return; }
        if (e.kind === 'group') {
          if (st.outcome === null) { st.outcome = e.change.outcome as 'reached' | 'failed'; for (const fn of this.outcomeListeners) fn(qt.trip.code, st.outcome, Number(e.change.count)); }
          return;
        }
        if (e.kind === 'closed') { st.joined.delete(e.escrow); return; }
        if (e.kind !== 'line' || e.line?.payout !== 0 || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const op = e.line.opening;
        if (op.currency !== qt.trip.price.currency || op.cap !== qt.trip.price.amount) { this.opts.log?.(`the payment for ${e.escrow} is wrong — not admitting it to the group`); return; }
        // repeated event (snapshot after connecting): already admitted or being admitted — do not ask twice
        if (st.joined.has(e.escrow) || this.joining.has(e.escrow)) return;
        this.joining.add(e.escrow);
        try {
          const r = await this.node.party!.joinGroup(st.group, e.escrow);
          if (r.ok || /already in the group/.test(r.error ?? '')) st.joined.add(e.escrow);
          this.opts.log?.(r.ok ? `${qt.trip.code}: place ${st.joined.size} of ${qt.trip.max}` : `${e.escrow} not admitted: ${r.error}`);
        } finally { this.joining.delete(e.escrow); this.holds.delete(qt.hold); }
      },
      replay: true,
    };
  }

  /** A meeting with the tourist at the gathering point (near channel, ADR 0026): "came" — their payment goes to the guide. */
  async checkIn(id: HashId, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'tourist', role: 'guide' });
    return this.node.fact(id, 'checked_in', { cosign: cosign as unknown as Json });
  }
  /** Cancel a trip: "cancelled" for each deal, everyone who has not met the guide yet gets everything back. */
  async cancelTrip(code: string) {
    const ids = this.dealsOf(code);
    for (const id of ids) await this.node.fact(id, 'cancelled', {}, 'guide').catch(() => null);
    return ids.length;
  }
}
export const groupOf = (owner: Did, code: string) => Party.groupId(owner, `trip:${code}`);
