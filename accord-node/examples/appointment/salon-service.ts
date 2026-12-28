// Example of a salon (ADR 0125, profile appointment/v0): masters, services and free times. A booking holds the master's time; the salon answers
// for it with a penalty deposit; a master may be replaced, but then the client is free to refuse; a booking can be moved to another time.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, offerId, replyTo, seal, unseal, withoutSeat, writeJson, type ArbiterFeeCap, type Did, type HashId, type Json, type MessageHandler, type ProximityLink } from 'accord-core';
import { checkLot, seatOf, type DealEvent } from '../../../accord-chain/src/index.ts';
import { acceptedUntil, payBy, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { DEFAULT_FEE_CAP, MT_SLOTS, PAYOUT, PROFILE, sameJson, visitPlan, type Money, type PricePart, type Slot, type VisitPayment, type VisitTerms } from './profile.ts';

export interface Service { code: string; title: string; price: number; duration_ms: number; masters: string[] }
export interface SalonOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  currency: string; services: Service[];
  /** When each master works: intervals in ms since the epoch. */
  shifts: Record<string, { from: number; to: number }[]>;
  /** The no-show fee as a percentage of the price; the salon's penalty for a failed visit. */
  no_show_pct: number; penalty: number;
  free_cancel_before_ms: number; late_grace_ms: number; confirm_ms: number;
  /** The step of start times offered. */
  step_ms: number;
  log?: (s: string) => void;
}
/** until — accepted but not concluded yet: held till then. */
interface Booking { master: string; from: number; to: number; quote: string; deal?: string; until?: number }

export class Salon {
  /** Deposits on their way: both lines of the client's payment bring us here. */
  private readonly depositing = new Set<string>();
  constructor(readonly node: Node, readonly opts: SalonOptions) {}
  get did(): Did { return this.node.did; }
  private file() { return join(this.node.dir, 'appointments.json'); }
  private bookings(): Booking[] { return existsSync(this.file()) ? (JSON.parse(readFileSync(this.file(), 'utf8')) as Booking[]).filter(b => b.until === undefined || b.until > Date.now()) : []; }
  private hold(b: Booking) { writeJson(this.file(), [...this.bookings().filter(x => x.quote !== b.quote), b]); }
  private free(master: string, from: number, to: number, except?: string) {
    return (this.opts.shifts[master] ?? []).some(s => s.from <= from && to <= s.to) && !this.bookings().some(b => b.deal !== except && b.master === master && b.from < to && from < b.to);
  }
  /** The chosen services together: price, time, the masters who can do all of them. */
  private visit(codes: unknown) {
    if (!Array.isArray(codes) || !codes.length || codes.length > 10 || new Set(codes).size !== codes.length) throw new AccordError('bad_request', 'services: from 1 to 10 different codes');
    const list = codes.map(c => { const s = this.opts.services.find(x => x.code === c); if (!s) throw new AccordError('not_found', `no such service: ${String(c)}`); return s; });
    return { codes: list.map(s => s.code), price: list.reduce((n, s) => n + s.price, 0), duration: list.reduce((n, s) => n + s.duration_ms, 0), masters: list.map(s => s.masters).reduce((a, b) => a.filter(m => b.includes(m))) };
  }
  /** Free start times for these services, the nearest first. */
  slots(codes: unknown, o: { from: number; to: number; master?: string }, limit = 20): Slot[] {
    const v = this.visit(codes), out: Slot[] = [], start = Math.max(o.from, Date.now());
    for (const m of v.masters) if (!o.master || o.master === m) for (const s of this.opts.shifts[m] ?? []) {
      let n = 0;
      for (let t = s.from + Math.max(0, Math.ceil((start - s.from) / this.opts.step_ms)) * this.opts.step_ms; t + v.duration <= s.to && t <= o.to && n < limit; t += this.opts.step_ms) if (this.free(m, t, t + v.duration)) { out.push({ at: new Date(t).toISOString(), master: m }); n++; }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, limit);
  }

  behavior(): DealBehavior {
    const o = this.opts, cap = o.arbiter_fee_cap ?? DEFAULT_FEE_CAP;
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { services?: unknown; at?: unknown; master?: unknown; instead_of?: unknown }, v = this.visit(b.services), at = typeof b.at === 'string' ? Date.parse(b.at) : NaN, now = Date.now();
        if (!(at > now)) throw new AccordError('bad_request', '{ services, at: a time in the future, master? }');
        if (b.instead_of !== undefined) this.movable(b.instead_of, req.from);
        const old = b.instead_of as string | undefined, master = v.masters.find(m => (b.master === undefined || b.master === m) && this.free(m, at, at + v.duration, old));
        if (!master) throw new AccordError('conflict', 'this time is taken');
        const m = (amount: number): Money => ({ amount, currency: o.currency }), start = at - now;
        const price: PricePart = { price: m(v.price), no_show_fee: m(Math.max(1, Math.round(v.price * o.no_show_pct / 100))), penalty: m(o.penalty) };
        const terms: VisitTerms = { services: v.codes, master, at: new Date(at).toISOString(), duration_ms: v.duration, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          plan: { cancel_free_ms: Math.max(0, start - o.free_cancel_before_ms), arrive_ms: start + o.late_grace_ms, serve_ms: start + o.late_grace_ms + v.duration * 2, confirm_ms: o.confirm_ms },
          ...(old ? { instead_of: old } : {}), arbiters: [...o.arbiters], arbiter_fee_cap: cap, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const no = (m: string) => new AccordError('forbidden', m), q = ctx.myQuotes[0], t = q?.terms as unknown as VisitTerms;
        if (!q || Object.keys(offer.roles).sort().join(',') !== 'client,salon' || ctx.roles.join() !== 'salon') throw no('roles: client and salon, with our quote');
        const p = (offer.terms as Record<string, Json>).payment as unknown as VisitPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !o.chains.includes(p.chain) || p.currency !== o.currency) throw no('payment must go through a trusted Accord network in the currency of the price');
        if (!sameJson(withoutSeat(p.plan), visitPlan(t.plan))) throw no(`the plan does not follow profile ${PROFILE}`);
        if (p.keys?.salon !== t.deal_key || !sameJson(p.pay_to?.salon, t.pay_to) || !p.pay_to?.client) throw no('keys and addresses must be from the quote');
        if (!checkLot(offer, [t], o.arbiters, cap)) throw no('there is no suitable common arbiter');
        if (t.instead_of) this.movable(t.instead_of, offer.roles.client!);
        const from = Date.parse(t.at), to = from + t.duration_ms;
        if (!this.free(t.master, from, to, t.instead_of)) throw new AccordError('conflict', 'this time is taken');
        this.hold({ master: t.master, from, to, quote: q.id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const id = offerId(a.offer), q = a.offer.quotes.find(x => x.issuer === this.did)!, t = q.terms as unknown as VisitTerms, from = Date.parse(t.at);
        this.hold({ master: this.bookings().find(b => b.quote === q.id)?.master ?? t.master, from, to: from + t.duration_ms, quote: q.id, deal: id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId), offer = d?.agreement.offer, q = offer?.quotes.find(x => x.issuer === this.did);
        if (!offer || !q || offer.profile !== PROFILE) return;
        if (e.kind === 'closed' || e.kind === 'unpaid') { writeJson(this.file(), this.bookings().filter(b => b.quote !== q.id)); return; }
        if (e.kind !== 'line') return;
        const t = q.terms as unknown as VisitTerms, price = await unseal(t.price as never, this.node.keys) as unknown as PricePart, p = (offer.terms as Record<string, Json>).payment as unknown as VisitPayment;
        const paid = (payout: number, m: Money) => this.node.party!.myLines(e.escrow).some(l => l.payout === payout && this.node.paysUs(l.opening!.recipient.owner) && l.opening!.cap === m.amount && l.opening!.currency === m.currency);
        if (!paid(PAYOUT.price, price.price) || !paid(PAYOUT.no_show, price.no_show_fee)) return;
        if (!this.node.hasLine(e.escrow, PAYOUT.penalty, 'salon')) {
          if (this.depositing.has(e.escrow)) return;
          this.depositing.add(e.escrow);
          const seat = seatOf(offer)!;
          const r = await this.node.deposit(e.escrow as HashId, 'salon', p.currency, [{ payout: PAYOUT.penalty, cap: price.penalty.amount, to: p.pay_to.client! }, { payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }]).catch(x => ({ ok: false, error: (x as Error).message })).finally(() => this.depositing.delete(e.escrow));
          if (!r.ok) { this.opts.log?.(`booking ${e.escrow}: the deposit was not made: ${r.error}`); return; }
        }
        // the new booking is paid and secured — the old one is released by us; the client releases it too
        if (t.instead_of && !this.node.hasFact(t.instead_of, 'release', 'salon')) await this.node.fact(t.instead_of as HashId, 'release', { moved_to: e.escrow }, 'salon');
      },
    };
  }
  /** Only the client's own booking that has not started can be moved. */
  private movable(id: unknown, client: Did) {
    const d = typeof id === 'string' ? this.node.deals().deal(id as HashId) : null;
    if (!d || d.agreement.offer.profile !== PROFILE || d.agreement.offer.roles.client !== client) throw new AccordError('forbidden', 'this is not your booking');
    if (!this.node.party?.deal(id as string) || this.node.closure(id as string) || this.node.hasFact(id as string, 'arrived', 'salon') || this.node.hasFact(id as string, 'cancel', 'client')) throw new AccordError('conflict', 'this booking can no longer be moved');
  }

  /** The client has come: a meeting over the near channel. */
  async checkIn(id: HashId, link: ProximityLink) { return this.node.fact(id, 'arrived', { cosign: await this.node.meet(id, link, { with: 'client', role: 'salon' }) as unknown as Json }, 'salon'); }
  /** The work is done; the final price is not above the agreed one. */
  async served(id: HashId, price?: number) {
    const offer = this.node.deals().deal(id)!.agreement.offer, t = offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as VisitTerms, max = (await unseal(t.price as never, this.node.keys) as unknown as PricePart).price.amount, value = price ?? max;
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error('the price cannot be above the agreed one');
    return this.node.fact(id, 'served', {}, 'salon', { price: { value, to: [offer.roles.client!, this.did] } });
  }
  /** Another master will do it: the client learns at once and may refuse without paying anything. */
  async replaceMaster(id: HashId, master: string) {
    const b = this.bookings().find(x => x.deal === id);
    if (!b || !this.free(master, b.from, b.to)) throw new Error('this master is not free at this time');
    this.hold({ ...b, master });
    const r = await this.node.fact(id, 'replaced', { master }, 'salon');
    if (!r.ok) this.hold(b);
    return r;
  }
  /** The salon cancels: everything goes back and the penalty goes to the client. */
  cancel(id: HashId, reason: string) { return this.node.fact(id, 'cancelled', { reason }, 'salon'); }

  handlers(): Record<string, MessageHandler> {
    return { [MT_SLOTS]: async env => {
      const b = (env.body ?? {}) as { services?: unknown; from?: unknown; to?: unknown; master?: unknown }, from = Date.parse(String(b.from)), to = Date.parse(String(b.to));
      if (!(to >= from)) throw new AccordError('bad_request', '{ services, from, to, master? }');
      return replyTo(this.node.keys, env, { type: MT_SLOTS, body: { slots: this.slots(b.services, { from, to, ...(typeof b.master === 'string' ? { master: b.master } : {}) }) } as unknown as Json });
    } };
  }
}
