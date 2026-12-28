// A holder of profile parcel/v0 (ADR 0113): a courier, a sorting line, a parcel locker — one leg of the way. Puts up the declared value right after the payment,
// takes the parcel only under an act it has checked and hands it on under its own. A locker is the same service on the locker's own device.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, HttpChannel, arbiterQuoteFee, createEnvelope, replyTo, request, unseal, type ArbiterFeeCap, type Did, type HashId, type Json, type MessageHandler, type Offer, type ProximityLink, type Quote, writeJson } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { DealBehavior } from '../../src/deals.ts';
import type { Node } from '../../src/node.ts';
import { PROFILE, MT, DEFAULT_FEE_CAP, MAX_LEGS, parcelPlan, payoutsOf, handsOf, legRole, samePlan, actHash, takeErrors, checkArbiter, type Act, type LegQuoteTerms, type ParcelTerms } from './profile.ts';

export interface HolderOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  /** Stretches: where from and where to, the fare per started kilogram, how long we hold a parcel. */
  routes: { from: string; to: string; per_kg: number; currency: string; hold_ms: number }[];
  /** The most expensive parcel we answer for. */
  value_max: number;
  storage_ms: number; claim_ms: number;
  /** A locker or a pick-up point: a parcel taken in is waiting for the recipient at once. */
  pickup?: boolean;
  /** What our scales, scanner and eyes say about the parcel at a hand-over; nothing — the act is right. */
  inspect: (a: Act) => string[] | Promise<string[]>;
  log?: (m: string) => void;
}
interface Held { in?: Act; out?: Act }

export class Holder {
  private dir: string;
  constructor(readonly node: Node, readonly opts: HolderOptions) { this.dir = join(node.dir, 'parcels'); mkdirSync(this.dir, { recursive: true }); }
  get did() { return this.node.did; }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  held(id: string): Held { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Held : {}; }
  private save(id: string, h: Held) { writeJson(this.file(id), h); }
  /** Our place on the way: the leg number, the roles before and after us. */
  private place(id: string): { offer: Offer; t: ParcelTerms; leg: number; role: string; prev: string; next: string } {
    const offer = this.node.deals().deal(id as HashId)?.agreement.offer;
    if (offer?.profile !== PROFILE) throw new Error('no such parcel');
    const t = offer.terms as unknown as ParcelTerms, hands = handsOf(t.plan.legs.length), i = hands.findIndex(r => offer.roles[r] === this.did);
    return { offer, t, leg: i - 1, role: hands[i]!, prev: hands[i - 1]!, next: hands[i + 1]! };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = req.body as { from?: unknown; to?: unknown; weight_g?: unknown; value?: unknown } | null, r = this.opts.routes.find(x => x.from === b?.from && x.to === b?.to);
        if (!r) throw new AccordError('not_found', 'we do not carry between these places');
        if (!Number.isSafeInteger(b!.weight_g) || (b!.weight_g as number) <= 0 || !Number.isSafeInteger(b!.value) || (b!.value as number) <= 0) throw new AccordError('bad_request', '{ from, to, weight_g, value }');
        if ((b!.value as number) > this.opts.value_max) throw new AccordError('forbidden', `we do not answer for more than ${this.opts.value_max}`);
        const terms: LegQuoteTerms = { from: r.from, to: r.to, weight_g: b!.weight_g as number, value: b!.value as number, fare: Math.ceil((b!.weight_g as number) / 1000) * r.per_kg, currency: r.currency, hold_ms: r.hold_ms, storage_ms: this.opts.storage_ms, claim_ms: this.opts.claim_ms,
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const t = offer.terms as unknown as ParcelTerms, n = Object.keys(offer.roles).filter(r => r.startsWith('leg_')).length, role = ctx.roles[0]!, i = Number(role.slice(4)) - 1;
        if (n < 1 || n > MAX_LEGS || Object.keys(offer.roles).sort().join() !== [...handsOf(n), 'arbiter'].sort().join() || new Set(Object.values(offer.roles)).size !== n + 3) throw new AccordError('forbidden', 'roles: sender, leg_1…, recipient, arbiter — all different');
        if (ctx.roles.length !== 1 || !role.startsWith('leg_') || !ctx.myQuotes[0]) throw new AccordError('forbidden', 'we are only one leg here, by our quote');
        const qs = Array.from({ length: n }, (_, k) => offer.quotes.find(q => q.issuer === offer.roles[legRole(k)])?.terms as unknown as LegQuoteTerms | undefined);
        if (qs.some((q, k) => !q || q.weight_g !== t.parcel?.weight_g || q.value !== t.parcel.value || (k > 0 && q.from !== qs[k - 1]!.to))) throw new AccordError('forbidden', 'the legs do not make one way for this parcel');
        const own = qs[i]!, p = t.payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain) || p.currency !== own.currency) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (t.plan.legs[i] !== own.hold_ms || t.plan.claim_ms !== own.claim_ms || (i === n - 1 && t.plan.storage_ms !== own.storage_ms) || !samePlan(p.plan, parcelPlan(t.plan))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.[role] !== own.deal_key || JSON.stringify(p.pay_to?.[role]) !== JSON.stringify(own.pay_to) || !p.pay_to?.arbiter || !p.pay_to.sender) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        try { checkArbiter(offer, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (e.kind !== 'line' || !e.line?.opening || !this.node.paysUs(e.line?.opening.recipient.owner)) return;
        const x = this.place(e.escrow), n = payoutsOf(x.t.plan.legs.length);
        if (e.line.payout !== n.fare(x.leg)) return;
        const own = x.offer.quotes.find(q => q.issuer === this.did)!.terms as unknown as LegQuoteTerms;
        if (e.line.opening.cap !== own.fare) { this.opts.log?.(`the fare in ${e.escrow} is wrong — not taking the parcel`); return; }
        if (this.node.hasLine(e.escrow, n.value(x.leg), x.role)) return;
        const aq = ((x.offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(q => q.issuer === x.offer.roles.arbiter)!;   // the one the fee was checked by
        const r = await this.node.deposit(e.escrow as HashId, x.role, own.currency, [{ payout: n.value(x.leg), cap: own.value, to: x.t.payment.pay_to.sender! }, { payout: n.arbiter, cap: arbiterQuoteFee(aq), to: x.t.payment.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
        if (!r.ok) this.opts.log?.(`the value of ${e.escrow} was not put up: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Take the parcel in: our inspection must agree with the giver's act, our deposit must be in place. */
  async take(id: HashId, link: ProximityLink): Promise<Act> {
    const x = this.place(id), d = this.node.party!.deal(id);
    if (!this.node.hasLine(id, payoutsOf(x.t.plan.legs.length).value(x.leg), x.role)) throw new Error('the value is not put up yet');
    const act = this.held(id).in;
    if (!act) throw new Error('the giver did not send an act');
    const errs = [...takeErrors(id, act, x.prev, x.role, d?.facts ?? []), ...await this.opts.inspect(act)];
    if (errs.length) throw new Error(`not taking the parcel: ${errs.join('; ')}`);
    const token = await this.node.answerMeeting(link, q => q.escrow === id && q.peerRole === x.prev && q.about === actHash(act));
    if (!token) throw new Error('the meeting did not take place');
    if (this.opts.pickup && x.next === 'recipient') void this.whenTaken(id, x.prev);
    return act;
  }
  /** A locker says "ready" as soon as the network has the hand-over to it. */
  private whenTaken(id: HashId, prev: string) {
    const go = () => { if (!this.node.hasFact(id, 'passed', prev) || this.node.hasFact(id, 'ready', this.place(id).role)) return false; void this.ready(id); return true; };
    if (!go()) { const off = this.node.onEscrow(e => { if (e.escrow === id && go()) off(); }); }
  }
  /** The parcel is waiting for the recipient: from now on there is storage_ms to collect it. */
  ready(id: HashId) { return this.node.fact(id, 'ready', {}, this.place(id).role); }

  /** Hand the parcel on: to the next holder or the recipient; back — to the sender (only the last leg). */
  async give(id: HashId, now: Pick<Act, 'seal' | 'weight_g' | 'defects'>, link: ProximityLink, o: { back?: boolean } = {}) {
    const x = this.place(id), to = o.back ? 'sender' : x.next, act: Act = { parcel: id, from: x.role, to, ...now, at: new Date().toISOString() }, about = actHash(act);
    this.save(id, { ...this.held(id), out: act });
    if (!o.back) await request(new HttpChannel(x.t.urls[to]!), this.node.keys, createEnvelope(this.node.keys, { to: x.offer.roles[to]!, type: MT.act, body: { agreement: id, act } as unknown as Json }), MT.act);
    const cosign = await this.node.meet(id, link, { with: to, role: x.role, about });
    return this.node.fact(id, o.back ? 'returned' : 'passed', { about, cosign: cosign as unknown as Json }, x.role);
  }
  /** Where to bring it: only the last leg can read it. */
  async door(id: HashId): Promise<Json | null> { const d = this.place(id).t.door; return d ? unseal(d as never, this.node.keys) : null; }

  /** parcel.act: the giver sends the act of the coming hand-over; without an act a party of the deal collects our acts (evidence, a return). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT.act]: async env => {
        const b = env.body as { agreement?: unknown; act?: Act } | null, id = String(b?.agreement ?? '');
        let x: ReturnType<Holder['place']>;
        try { x = this.place(id); } catch { throw new AccordError('not_found', 'no such parcel'); }
        if (!Object.values(x.offer.roles).includes(env.from)) throw new AccordError('forbidden', 'you are not a party to this deal');
        const h = this.held(id);
        if (b?.act === undefined) return replyTo(this.node.keys, env, { type: MT.act, body: { in: h.in ?? null, out: h.out ?? null } as unknown as Json });
        if (x.offer.roles[x.prev] !== env.from || this.node.hasFact(id, 'passed', x.prev)) throw new AccordError('forbidden', 'only whoever holds the parcel now sends the act');
        this.save(id, { ...h, in: b.act });
        return replyTo(this.node.keys, env, { type: MT.act, body: { ok: true } });
      },
    };
  }
}
