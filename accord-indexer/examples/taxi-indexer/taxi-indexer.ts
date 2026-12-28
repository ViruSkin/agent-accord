// Taxi indexer: live presence of cars over a persistent connection, passengers' ride requests to nearby cars,
// the cars' responses to the passenger. There is no catalog: a car is in search while it holds the connection. ADR 0012, profile taxi/v0
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, replyTo, AccordError, TrustFeed, verifyReview, verifyEnvelope, hashId,
  MT_INDEXER_SCHEMAS, MT_INDEXER_SCHEMA_LIST, MT_INDEXER_REVIEW, MT_INDEXER_REVIEWS, MT_INDEXER_REVIEW_LIST,
  type Did, type Json, type KeyPair, type Envelope, type MessageHandler, type StreamHandler, type TrustedChain, type SignedRecord, type Quote,
} from 'accord-core';
import { cellOf, nearCells, checkVehicle, checkShift, type Geo } from './profile.ts';

export const MT_PRESENCE = 'taxi.presence';
export const MT_PRESENCE_UPDATE = 'taxi.presence.update';
export const MT_REQUEST = 'taxi.request';
export const MT_BID = 'taxi.bid';
export const MT_ORDER = 'taxi.order';
export const MT_OK = 'taxi.ok';

export interface CarPresence { did: Did; url: string; cell: string; status: 'free' | 'busy'; class: string; seats: number; anchor: string; send: (type: string, body: Json) => void }
export interface RideRequest {
  pickup: Geo; dropoff: Geo; route: { distance_m: number; duration_s: number };
  mode: 'tariff' | 'bid' | 'meter'; offer?: { amount: number; currency: string }; class: string; seats: number; expires_at: string;
  /** Pre-order: pickup time (ADR 0044). */
  at?: string;
}
interface OpenRequest { id: string; passenger: Did; body: RideRequest; cell: string; send: (type: string, body: Json) => void; sent: Set<Did> }

export interface TaxiIndexerConfig { accreditors: Record<Did, string>; chains: TrustedChain[]; name?: string }

const fileOf = (s: string) => hashId({ s }).slice('sha256:'.length);

export class TaxiIndexer {
  readonly cars = new Map<Did, CarPresence>();
  private requests = new Map<string, OpenRequest>();
  /** Car anchor by did — from the car passport on connection and from reviews. */
  private anchors = new Map<Did, string>();
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly trust: TrustFeed, readonly config: TaxiIndexerConfig) {
    mkdirSync(join(dir, 'reviews'), { recursive: true });
  }
  get did(): Did { return this.keys.did; }

  static async init(dir: string, config: TaxiIndexerConfig): Promise<TaxiIndexer> {
    mkdirSync(dir, { recursive: true });
    const keys = createKeyFile(join(dir, 'keys.json'));
    const t = new TaxiIndexer(dir, keys, new TrustFeed(keys, config.accreditors, { verifiers: true }), config);
    await t.start();
    return t;
  }
  static async open(dir: string, config: TaxiIndexerConfig): Promise<TaxiIndexer> {
    const t = new TaxiIndexer(dir, loadKeyFile(join(dir, 'keys.json')), new TrustFeed(loadKeyFile(join(dir, 'keys.json')), config.accreditors, { verifiers: true }), config);
    await t.start();
    return t;
  }
  private async start() {
    await this.trust.start();
    // the car passport is revoked — the car disappears from search at that very moment
    this.trust.onChange(() => { for (const c of [...this.cars.values()]) this.recheck(c.did); });
  }
  private vehicleOf = new Map<Did, unknown>();
  private recheck(did: Did) {
    const v = checkVehicle(this.vehicleOf.get(did), { car: did, view: this.trust.view });
    if (!v.ok) { this.cars.get(did)?.send('taxi.dropped', { reason: v.errors.join('; ') }); this.cars.delete(did); }
  }
  stop() { this.trust.stop(); }

  /** Ride requests that nearby cars can take right now. */
  private offerTo(car: CarPresence) {
    if (car.status !== 'free') return;
    const now = Date.now();
    for (const r of this.requests.values()) {
      if (r.sent.has(car.did) || Date.parse(r.body.expires_at) <= now || !nearCells(car.cell, r.cell) || car.class !== r.body.class || car.seats < r.body.seats) continue;
      r.sent.add(car.did);
      car.send(MT_ORDER, { id: r.id, passenger: r.passenger, ...(r.body as unknown as Record<string, Json>) });
    }
  }

  streams(): Record<string, StreamHandler> {
    return {
      // car: connection = presence; closed — no car
      [MT_PRESENCE]: (env, send) => {
        const b = (env.body ?? {}) as { url?: unknown; cell?: unknown; status?: unknown; class?: unknown; seats?: unknown; vehicle?: unknown };
        if (typeof b.url !== 'string' || typeof b.cell !== 'string' || typeof b.class !== 'string' || !Number.isSafeInteger(b.seats)) throw new Error('{ url, cell, status, class, seats, vehicle }');
        const v = checkVehicle(b.vehicle, { car: env.from, view: this.trust.view });
        if (!v.ok) throw new Error(`car passport not accepted: ${v.errors.join('; ')}`);
        this.vehicleOf.set(env.from, b.vehicle);
        this.anchors.set(env.from, v.anchor);
        const car: CarPresence = { did: env.from, url: b.url, cell: b.cell, status: b.status === 'busy' ? 'busy' : 'free', class: b.class, seats: b.seats as number, anchor: v.anchor, send };
        this.cars.set(env.from, car);
        send(MT_OK, { cell: car.cell });
        this.offerTo(car);
        return () => { if (this.cars.get(env.from) === car) this.cars.delete(env.from); };
      },
      // passenger: the request is open while the connection is open (or until the deadline); the cars' responses arrive over it
      [MT_REQUEST]: (env, send) => {
        const b = env.body as unknown as RideRequest;
        if (!b || typeof b !== 'object' || !b.pickup || !b.dropoff || !b.route || !Number.isSafeInteger(b.route.distance_m) || (b.mode !== 'tariff' && b.mode !== 'bid' && b.mode !== 'meter') || typeof b.class !== 'string' || !Number.isSafeInteger(b.seats) || typeof b.expires_at !== 'string') throw new Error('{ pickup, dropoff, route, mode, class, seats, expires_at }');
        if (b.at !== undefined && (typeof b.at !== 'string' || !(Date.parse(b.at) > Date.now()))) throw new Error('pre-order: at is a pickup time in the future');
        if (b.mode === 'bid' && (!b.offer || !Number.isSafeInteger(b.offer.amount))) throw new Error('haggling requires the passenger\'s price: offer');
        const r: OpenRequest = { id: env.id, passenger: env.from, body: b, cell: cellOf(b.pickup), send, sent: new Set() };
        this.requests.set(r.id, r);
        const near = [...this.cars.values()].filter(c => c.status === 'free' && nearCells(c.cell, r.cell));
        send(MT_OK, { id: r.id, cars: near.length });
        for (const c of near) this.offerTo(c);
        return () => this.requests.delete(r.id);
      },
    };
  }

  /** Accept a copy of a review: the author's signature, a closure certificate of a trusted network; the car's anchor comes from its quote in the review. */
  acceptReview(from: Did, record: unknown): { accepted: true } {
    const v = verifyReview(record, this.config.chains);
    if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
    if (v.review.author !== from) throw new AccordError('forbidden', 'a copy of a review must be sent by its author');
    const link = v.body.link as unknown as Quote;
    const veh = checkVehicle((link?.terms as { vehicle?: unknown } | null)?.vehicle, { car: v.body.subject, view: this.trust.view, now: new Date(link?.issued_at ?? Date.now()) });
    const anchor = veh.ok ? veh.anchor : `did:${v.body.subject}`;
    if (veh.ok) this.anchors.set(v.body.subject, anchor);
    // and by driver: the shift in the car's quote carries their anchor (a driver in another car keeps their history)
    const sh = checkShift((link?.terms as { shift?: unknown } | null)?.shift, { car: v.body.subject, view: this.trust.view, now: new Date(link?.issued_at ?? Date.now()) });
    for (const a of [anchor, ...(sh.ok ? [sh.anchor] : [])]) {
      const p = join(this.dir, 'reviews', `${fileOf(a)}.jsonl`);
      if (!(existsSync(p) && readFileSync(p, 'utf8').includes(v.review.sig))) appendFileSync(p, JSON.stringify(v.review) + '\n');
    }
    return { accepted: true };
  }
  /** Reviews by anchor (or by did — then by that car's anchor): all dids of one car share one history. */
  reviews(q: { subject?: Did; anchor?: string }): SignedRecord[] {
    const anchor = q.anchor ?? (q.subject ? this.anchors.get(q.subject) ?? `did:${q.subject}` : null);
    if (!anchor) return [];
    const p = join(this.dir, 'reviews', `${fileOf(anchor)}.jsonl`);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord) : [];
  }

  handlers(): Record<string, MessageHandler> {
    const ok = (env: Envelope, body: Json = {}) => replyTo(this.keys, env, { type: MT_OK, body });
    return {
      // there are no catalog schemas: taxis are searched by presence, not by records
      [MT_INDEXER_SCHEMAS]: async env => replyTo(this.keys, env, { type: MT_INDEXER_SCHEMA_LIST, body: { schemas: [] } }),
      [MT_PRESENCE_UPDATE]: async env => {
        const car = this.cars.get(env.from);
        if (!car) throw new AccordError('not_found', 'the car is not online: first open the connection taxi.presence');
        const b = (env.body ?? {}) as { cell?: unknown; status?: unknown };
        if (typeof b.cell === 'string') car.cell = b.cell;
        if (b.status === 'free' || b.status === 'busy') car.status = b.status;
        this.offerTo(car);
        return ok(env, { cell: car.cell, status: car.status });
      },
      // the car's response to a request: an envelope to the passenger signed by the car; the indexer only forwards it (the price in it is sealed)
      [MT_BID]: async env => {
        const b = (env.body ?? {}) as { request?: unknown; bid?: unknown };
        const r = typeof b.request === 'string' ? this.requests.get(b.request) : undefined;
        if (!r) throw new AccordError('not_found', 'the ride request is already closed');
        if (!r.sent.has(env.from)) throw new AccordError('forbidden', 'this ride request was not sent to you');
        const v = verifyEnvelope(b.bid, { self: r.passenger });
        if (!v.ok || v.envelope.from !== env.from || v.envelope.type !== MT_BID) throw new AccordError('bad_request', 'response: a taxi.bid envelope from the car to the passenger');
        const car = this.cars.get(env.from);
        r.send(MT_BID, { bid: b.bid as Json, url: car?.url ?? null, anchor: car?.anchor ?? null });
        return ok(env);
      },
      [MT_INDEXER_REVIEW]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REVIEW_LIST, body: this.acceptReview(env.from, (env.body as { record?: unknown } | null)?.record) as unknown as Json }),
      [MT_INDEXER_REVIEWS]: async env => {
        const b = (env.body ?? {}) as { subject?: unknown; anchor?: unknown };
        return replyTo(this.keys, env, { type: MT_INDEXER_REVIEW_LIST, body: { reviews: this.reviews({ ...(typeof b.subject === 'string' ? { subject: b.subject as Did } : {}), ...(typeof b.anchor === 'string' ? { anchor: b.anchor } : {}) }) as unknown as Json } });
      },
    };
  }
}
