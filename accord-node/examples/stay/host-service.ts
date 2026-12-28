// Example of a hotel host node (ADR 0077, profile stay/v0): room types, a quote for dates with the full price and
// cancellation rules, a check of the guest's passport (only the fields required by law), acceptance only by the profile's plan with an arbiter drawn
// by lot, the host bond and a guarantee of the arbiter's fee, check-in and check-out as on-site handovers (ADR 0076), a digital key as
// a document held by the guest, a lock that checks it. The host charges nothing by itself: the plan in the network decides everything.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyCredentialBundle, verifyDocumentPresentation, replyTo, presentDocument, draftDocument, signDocument, selectDisclosures, MT_DOCUMENT_FETCH, MT_DOCUMENTS,
  type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink, type HeldDocument, writeJson } from 'accord-core';
import { documentRevokeBody, type DealEvent, factBy } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, KEY_TYPE, MAX_NIGHTS, DEFAULT_FEE_CAP, stayPlan, stayLines, payoutsOf, samePlan, priceOk, tiersOk, checkStayArbiter, actHash,
  type Act, type BundleT, type Money, type Geo, type Tier, type StayTiming, type PricePart, type HostQuoteTerms, type StayPayment } from './profile.ts';

/** Room type: how many such rooms, price per night; taxes and charges — a share of the price of the nights (as lines in the quote). */
export interface RoomType { code: string; property: string; title: string; capacity: number; beds: number; area_m2: number; night: Money; count: number; location: Geo }
export interface HostOptions {
  chains: Did[];
  /** Trusted accreditors — guests' passports and arbiters (a live list). */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Length of a night (seconds in tests), check-in window (end of the arrival day), claim term, check-out grace. */
  night_ms: number; checkin_window_ms: number; claim_ms: number; grace_ms: number;
  /** Cancellation rules: how long before arrival which share is returned (from early to late). */
  cancel: { before_ms: number; refund_bp: number }[];
  /** Taxes and charges: a share of the price of the nights, basis points. */
  taxes?: { name: string; bp: number }[];
  /** Guest's deposit — in nights (more than one), host bond — in nights (at least one). */
  deposit_nights?: number; bond_nights?: number;
  /** Guest passport fields required by law. */
  requires?: string[];
  /** Title document for the place (a private host without a license). */
  titles?: Record<string, HeldDocument>;
  /** Sell more than the free rooms (to test a walk). */
  overbook?: boolean;
  log?: (s: string) => void;
}

interface DealFile { room_type: string; guest: Did; from: number; to: number; room?: string; pending?: Act; checkin?: Act; checkout?: Act; key?: string }

interface Busy { room_type: string; from: number; to: number; quote: string; until?: number }

export class Host {
  readonly rooms = new Map<string, RoomType>();
  private readonly revoked = new Set<string>();
  constructor(readonly node: Node, readonly opts: HostOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'stay'); }
  private file(id: string) { return join(this.dDir, `${id.replace(':', '-')}.json`); }
  deal(id: string): DealFile | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as DealFile : null; }
  private save(id: string, d: DealFile) { writeJson(this.file(id), d); }
  private update(id: string, f: (d: DealFile) => DealFile) { const d = this.deal(id); if (d) this.save(id, f(d)); }
  private get busyFile() { return join(this.dDir, 'busy.json'); }
  /** until — accepted but not concluded yet: held till then. */
  private busy(): Busy[] { return existsSync(this.busyFile) ? (JSON.parse(readFileSync(this.busyFile, 'utf8')) as Busy[]).filter(b => b.until === undefined || b.until > Date.now()) : []; }
  private take(b: Busy) { writeJson(this.busyFile, [...this.busy().filter(x => x.quote !== b.quote), b]); }
  private release(quote: string) { writeJson(this.busyFile, this.busy().filter(b => b.quote !== quote)); }
  private freeCount(code: string, from: number, to: number) {
    const rt = this.rooms.get(code)!;
    return rt.count - this.busy().filter(b => b.room_type === code && b.from < to && from < b.to).length;
  }
  addRoom(r: RoomType) { this.rooms.set(r.code, r); }

  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the host has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', 'lodging_license', 'human']) };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { room?: unknown; checkin?: unknown; nights?: unknown; guests?: unknown };
        const rt = typeof b.room === 'string' ? this.rooms.get(b.room) : undefined;
        if (!rt) throw new AccordError('not_found', 'no such room type');
        const nights = Number(b.nights), guests = Number(b.guests ?? 1), checkin = Date.parse(String(b.checkin));
        if (!Number.isSafeInteger(nights) || nights < 1 || nights > MAX_NIGHTS) throw new AccordError('bad_request', `nights 1..${MAX_NIGHTS}`);
        if (!Number.isSafeInteger(guests) || guests < 1 || guests > rt.capacity) throw new AccordError('bad_request', `the room takes up to ${rt.capacity} guests`);
        const now = Date.now();
        if (!Number.isFinite(checkin) || checkin < now) throw new AccordError('bad_request', 'checkin must be an arrival time in the future');
        const to = checkin + nights * this.opts.night_ms;
        if (!this.opts.overbook && this.freeCount(rt.code, checkin, to) <= 0) throw new AccordError('conflict', 'no rooms on these dates');
        const n = rt.night.amount, cur = rt.night.currency;
        const taxes = (this.opts.taxes ?? []).map(x => ({ name: x.name, amount: { amount: Math.floor(n * nights * x.bp / 10_000), currency: cur } })).filter(x => x.amount.amount > 0);
        const total = n * nights + taxes.reduce((s, x) => s + x.amount.amount, 0);
        const price: PricePart = { night: rt.night, nights, taxes, total: { amount: total, currency: cur },
          deposit: { amount: n * (this.opts.deposit_nights ?? 2), currency: cur }, bond: { amount: n * (this.opts.bond_nights ?? 1), currency: cur } };
        if (!priceOk(price)) throw new AccordError('internal', 'the price does not add up');
        const ci = checkin - now;
        const timing: StayTiming = { checkin_ms: ci, noshow_ms: ci + this.opts.checkin_window_ms, checkout_ms: ci + nights * this.opts.night_ms, claim_ms: this.opts.claim_ms, grace_ms: this.opts.grace_ms };
        // steps whose deadline has already passed do not go into the quote
        const cancel: Tier[] = this.opts.cancel.map(c => ({ until_ms: ci - c.before_ms, refund_bp: c.refund_bp })).filter(c => c.until_ms > 0);
        if (!tiersOk(cancel, timing) || stayLines(total, cancel).some(l => l.amount <= 0)) throw new AccordError('internal', 'the cancellation rules do not add up');
        const title = this.opts.titles?.[rt.property];
        const terms: HostQuoteTerms = { property: rt.property, room: rt.code, room_type: rt.title, checkin: new Date(checkin).toISOString(), nights, guests,
          price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json, cancel, timing,
          credential: this.passport(), ...(title ? { title: presentDocument(title, ['property', 'kind', 'description']) as unknown as Json } : {}),
          requires: { fields: this.opts.requires ?? ['human'] },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('host') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the host in a booking');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,guest,host') throw new AccordError('forbidden', 'roles: guest, host and arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as HostQuoteTerms, t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as StayPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        try { checkStayArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (p.currency !== price.total.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        if (!samePlan(p.plan, stayPlan(qt.timing, qt.cancel, stayLines(price.total.amount, qt.cancel)))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.host !== qt.deal_key || JSON.stringify(p.pay_to?.host) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter || !p.pay_to?.guest) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        // registration by law: the guest's passport — only the required fields, sealed for us; no passport is needed on site
        if (!this.opts.trust) throw new AccordError('forbidden', 'we have no way to check the guest\'s passport');
        const cred = await unseal(t.guest_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        const v = verifyCredentialBundle(cred, offer.roles.guest!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `guest passport: ${v.errors.join('; ')}`);
        for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `passport: the law requires the field ${f}`);
        const from = Date.parse(qt.checkin), to = from + qt.nights * this.opts.night_ms;
        if (!this.opts.overbook && this.freeCount(qt.room, from, to) <= 0) throw new AccordError('conflict', 'no rooms left on these dates');
        this.take({ room_type: qt.room, from, to, quote: q.id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!, qt = q.terms as unknown as HostQuoteTerms;
        const from = Date.parse(qt.checkin);
        this.take({ room_type: qt.room, from, to: from + qt.nights * this.opts.night_ms, quote: q.id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const dl = this.node.deals().deal(e.escrow as HashId);
        if (!dl) return;
        const offer = dl.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as StayPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as HostQuoteTerms;
        // a guest who has checked in no longer frees the room by a cancellation
        if (e.kind === 'closed' || e.kind === 'unpaid' || factBy(e, 'walked', 'host') || factBy(e, 'checked_out', 'host') || (factBy(e, 'cancel', 'guest') && !this.node.hasFact(e.escrow, 'checked_in', 'host'))) this.release(q.id);
        if (e.kind !== 'line' || e.line?.payout !== 0 || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const P = payoutsOf(stayLines(1, qt.cancel).length);
        if (this.node.hasLine(e.escrow, P.bond, 'host')) return;
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        const lines = stayLines(price.total.amount, qt.cancel);
        if (e.line.opening.cap !== lines[0]!.amount) { this.opts.log?.(`booking ${e.escrow}: the line has a wrong amount — not accepting`); return; }
        const from = Date.parse(qt.checkin);
        if (!this.deal(e.escrow)) this.save(e.escrow, { room_type: qt.room, guest: offer.roles.guest!, from, to: from + qt.nights * this.opts.night_ms });
        // host bond (no rooms — to the guest) and the guarantee of the arbiter's fee
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'host', p.currency, [{ payout: P.bond, cap: price.bond.amount, to: p.pay_to.guest! }, { payout: P.arbiter, cap: fee, to: p.pay_to.arbiter! }])
          .catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `booking ${e.escrow}: host bond and arbiter guarantee deposited` : `bond not deposited: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** The host bond is deposited — the booking is accepted. */
  booked(id: HashId): boolean { return !!this.deal(id); }

  /** Check-in act: room number, type, photos of the condition. The guest looks at it and confirms the meeting under this act. */
  checkinAct(id: HashId, o: { room: string; photos: string[]; room_type?: string }): Act {
    const d = this.deal(id);
    if (!d) throw new Error('the booking is not paid');
    const act: Act = { kind: 'checkin', room: o.room, room_type: o.room_type ?? this.rooms.get(d.room_type)!.title, photos: o.photos, at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Check in: a meeting with the guest under the act (ADR 0076), then the digital key — a document held by the guest. */
  async checkIn(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'guest', role: 'host', about: actHash(act) });
    const r = await this.node.fact(id, 'checked_in', { about: actHash(act), cosign: cosign as unknown as Json }, 'host');
    if (!r.ok) return r;
    const d = this.deal(id)!;
    const access = await seal({ room: act.room, code: crypto.randomUUID() } as unknown as Json, [d.guest]);
    const { document, disclosures } = draftDocument({ type: KEY_TYPE, holder: d.guest, fields: { booking: id, room: act.room, from: new Date(d.from).toISOString(), until: new Date(d.to + this.opts.grace_ms).toISOString(), access: access as unknown as Json }, ttlMs: d.to + this.opts.grace_ms - Date.now() + 60_000, decoys: 2 });
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [this.passport()] };
    writeJson(join(this.dDir, `key-${id.replace(':', '-')}.json`), held);
    const { pending: _p, ...rest } = d;
    this.save(id, { ...rest, room: act.room, checkin: act, key: held.document.id });
    return r;
  }
  /** No rooms: admit it before check-in — the guest gets everything back and the host bond. */
  walk(id: HashId, reason: string) { return this.node.fact(id, 'walked', { reason }, 'host'); }
  /** Check-out act: room number, photos of the condition. */
  checkoutAct(id: HashId, o: { photos: string[] }): Act {
    const d = this.deal(id);
    if (!d?.checkin || !d.room) throw new Error('the guest never checked in');
    const act: Act = { kind: 'checkout', room: d.room, photos: o.photos, at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Check-out: a meeting under the check-out act, the key is revoked in the network and in the lock. */
  async checkOut(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'guest', role: 'host', about: actHash(act) });
    const r = await this.node.fact(id, 'checked_out', { about: actHash(act), cosign: cosign as unknown as Json }, 'host');
    if (!r.ok) return r;
    const d = this.deal(id)!;
    const { pending: _p, ...rest } = d;
    this.save(id, { ...rest, checkout: act });
    if (d.key) {
      this.revoked.add(d.key);
      const h = JSON.parse(readFileSync(join(this.dDir, `key-${id.replace(':', '-')}.json`), 'utf8')) as HeldDocument;
      const rv = await this.node.party!.client.send('document.revoke', documentRevokeBody(h.document));
      this.opts.log?.(rv.ok ? `booking ${id}: key revoked` : `key revocation: ${rv.error}`);
    }
    return r;
  }
  /** A dispute goes to the arbiter (damage after check-out, the guest did not leave). */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }, 'host'); }

  /**
   * Room lock: the key is presented from the guest's device (holder — the presenter's key), signed by us, for this room, not
   * revoked and within its term. Otherwise — closed.
   */
  door(room: string, presentation: unknown, from: Did, now = Date.now()): { open: true } | { open: false; reason: string } {
    if (!this.opts.trust) return { open: false, reason: 'no trust view' };
    const v = verifyDocumentPresentation(presentation, from, this.opts.trust.view);
    if (!v.ok) return { open: false, reason: v.errors.join('; ') };
    if (v.document.type !== KEY_TYPE || !v.signers.some(s => s.did === this.did)) return { open: false, reason: 'not our key' };
    if (this.revoked.has(v.document.id)) return { open: false, reason: 'the key is revoked' };
    if (v.fields.room !== room) return { open: false, reason: 'the key is for another room' };
    if (now < Date.parse(String(v.fields.from)) - this.opts.checkin_window_ms || now > Date.parse(String(v.fields.until))) return { open: false, reason: 'the key is outside its term' };
    return { open: true };
  }
  private keys(holder: Did): HeldDocument[] {
    const out: HeldDocument[] = [];
    for (const [id, d] of this.listDeals()) if (d.guest === holder && d.key && existsSync(join(this.dDir, `key-${id.replace(':', '-')}.json`))) out.push(JSON.parse(readFileSync(join(this.dDir, `key-${id.replace(':', '-')}.json`), 'utf8')));
    return out;
  }
  private listDeals(): [string, DealFile][] {
    return this.node.deals().deals().map(d => [d.id, this.deal(d.id)] as [string, DealFile | null]).filter((x): x is [string, DealFile] => !!x[1]);
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // the guest of this booking collects the act they are about to confirm by a meeting
      'stay.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const dl = this.node.deals().deal(id);
        if (!dl || dl.agreement.offer.roles.guest !== env.from) throw new AccordError('forbidden', 'this is not your booking');
        const d = this.deal(id);
        return replyTo(this.node.keys, env, { type: 'stay.act', body: { pending: (d?.pending ?? null) as unknown as Json, checkin: (d?.checkin ?? null) as unknown as Json } });
      },
      // the guest's digital keys — sealed for them
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.keys(env.from) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}

/** Publish the places and room types in the indexer's catalog (schema stay). */
export async function publishRooms(h: Host, indexer: Did, props: { property: string; name: string; kind: 'hotel' | 'guesthouse' | 'apartment' | 'room'; location: Geo; amenities?: string[] }[]) {
  for (const p of props) await h.node.publish(indexer, 'stay', 'stay.property', { ...p, ...(p.amenities ? { amenities: p.amenities.join(', ') } : {}) } as unknown as Json);
  for (const r of h.rooms.values()) await h.node.publish(indexer, 'stay', 'stay.room', {
    code: r.code, property: r.property, title: r.title, capacity: r.capacity, beds: r.beds, area_m2: r.area_m2, price_from: r.night, location: r.location,
  } as unknown as Json);
}
