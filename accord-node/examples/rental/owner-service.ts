// Example of an owner node (ADR 0013, profile rental/v0): a rental company or a private person. A quote with date booking, a check of the renter's
// driving license by their passport, acceptance only by the profile's plan with an arbiter drawn by lot, a guarantee of the arbiter's fee,
// a handover act and a return act with the renter's meeting proof, a damage claim.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { presentDocument, documentDigest, type HeldDocument, seal, unseal, AccordError, verifyCredentialBundle, replyTo, toHex, fromHex, keyPairFromSeed, type Did, type Json, type HashId, type KeyPair, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink, writeJson } from 'accord-core';
import { commitAmount, type DealEvent, factBy } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, DEFAULT_FEE_CAP, DAY_MS, rentalPlan, samePlan, checkRentalArbiter, actHash, actId, returnAmounts,
  type Act, type BundleT, type Money, type Geo, type OwnerQuoteTerms, type PricePart, type RentalPayment, type PlanParams } from './profile.ts';

export interface Unit {
  plate: string; keys: KeyPair; bundle: BundleT;
  kind: 'scooter' | 'motorbike' | 'car'; category: 'A' | 'B'; model: string;
  per_day: Money; deposit: Money; location: Geo;
}
export interface OwnerOptions {
  chains: Did[];
  /** Trusted accreditors — renters' passports and arbiters (a live list). Needed by the service, not by the command line. */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Length of a day (seconds in tests), handover grace, return grace (a day by the profile), claim term. */
  day_ms?: number; handover_grace_ms?: number; return_grace_ms?: number; claim_ms?: number;
  /** Rental extension: no more than this many days beyond the booking (ADR 0043). */
  extend_max_days?: number;
  log?: (s: string) => void;
}

/** What the owner keeps about a deal: dates, price, acts. */
interface DealFile { plate: string; days: number; per_day: number; handover?: Act; ret?: Act; pending?: Act; deposit_seen?: number; deposit?: number; extended?: string; fine?: HeldDocument }

interface Booking { plate: string; from: number; to: number; quote: string; until?: number }

export class RentalOwner {
  readonly units = new Map<string, Unit>();
  constructor(readonly node: Node, readonly opts: OwnerOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'rental'); }
  private get day() { return this.opts.day_ms ?? DAY_MS; }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeJson(join(this.dDir, `${id.replace(':', '-')}.json`), d); }
  private bookingsFile() { return join(this.dDir, 'bookings.json'); }
  /** until — accepted but not concluded yet: held till then. */
  private bookings(): Booking[] { return existsSync(this.bookingsFile()) ? (JSON.parse(readFileSync(this.bookingsFile(), 'utf8')) as Booking[]).filter(b => b.until === undefined || b.until > Date.now()) : []; }
  private book(b: Booking) { writeJson(this.bookingsFile(), [...this.bookings().filter(x => x.quote !== b.quote), b]); }
  /** Release the booking: the vehicle was returned or the rental closed — the vehicle is free again. */
  private release(quote: string) { writeJson(this.bookingsFile(), this.bookings().filter(b => b.quote !== quote)); }
  addUnit(u: Unit) { this.units.set(u.plate, u); }

  /** Whether the vehicle is free on these dates. */
  free(plate: string, from: number, to: number) { return !this.bookings().some(b => b.plate === plate && b.from < to && from < b.to); }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { plate?: unknown; from?: unknown; days?: unknown };
        const u = typeof b.plate === 'string' ? this.units.get(b.plate) : undefined;
        if (!u) throw new AccordError('not_found', 'no such vehicle');
        const from = typeof b.from === 'string' ? Date.parse(b.from) : NaN, days = Number(b.days);
        if (!Number.isFinite(from) || !Number.isSafeInteger(days) || days < 1 || days > 60) throw new AccordError('bad_request', '{ plate, from, days 1..60 }');
        const to = from + days * this.day;
        if (!this.free(u.plate, from, to)) throw new AccordError('conflict', 'taken on these dates');
        const start = Math.max(0, from - Date.now());
        const plan: PlanParams = { handover_ms: start + (this.opts.handover_grace_ms ?? 3_600_000), return_ms: start + days * this.day + (this.opts.return_grace_ms ?? this.day),
          claim_ms: this.opts.claim_ms ?? this.day, day_ms: this.day, ...(this.opts.extend_max_days ? { extend_ms: this.opts.extend_max_days * this.day } : {}) };
        const price: PricePart = { per_day: u.per_day, total: { amount: u.per_day.amount * days, currency: u.per_day.currency }, deposit: u.deposit };
        const terms: OwnerQuoteTerms = { plate: u.plate, from: new Date(from).toISOString(), days, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          unit: u.bundle, plan, arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('owner') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the owner in a rental');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,owner,renter') throw new AccordError('forbidden', 'the roles in a rental are renter, owner and arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as OwnerQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as RentalPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (p.currency !== price.total.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        try { checkRentalArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, rentalPlan(qt.plan))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.owner !== qt.deal_key || JSON.stringify(p.pay_to?.owner) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        // the renter's driving license — by their passport sealed for us; nobody takes the passport away
        const cred = await unseal(t.renter_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        if (!this.opts.trust) throw new AccordError('forbidden', 'we have no way to check the renter\'s passport');
        const v = verifyCredentialBundle(cred, offer.roles.renter!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `renter passport: ${v.errors.join('; ')}`);
        const u = this.units.get(qt.plate)!;
        if (v.claims.human !== true || (u.category === 'A' ? v.claims.license_a : v.claims.license_b) !== true) throw new AccordError('forbidden', `a driving license of category ${u.category} is required`);
        const from = Date.parse(qt.from), to = from + qt.days * this.day;
        if (!this.free(qt.plate, from, to)) throw new AccordError('conflict', 'already taken on these dates');
        this.book({ plate: qt.plate, from, to, quote: q.id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        const qt = q.terms as unknown as OwnerQuoteTerms;
        const from = Date.parse(qt.from);
        this.book({ plate: qt.plate, from, to: from + qt.days * this.day, quote: q.id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, p = (offer.terms as unknown as { payment: RentalPayment }).payment;
        const myQuote = offer.quotes.find(x => x.issuer === this.did);
        // the renter's deposit that came to us (including the additional payment for an extension)
        if (e.kind === 'line' && e.line?.payout === PAYOUT.deposit && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) {
          const f = this.dealFile(e.escrow) ?? ({} as DealFile);
          // counted over all the lines: a repeated event adds nothing
          this.saveDeal(e.escrow, { ...f, deposit_seen: this.node.party!.myLines(e.escrow).filter(l => l.payout === PAYOUT.deposit && this.node.paysUs(l.opening!.recipient.owner)).reduce((s, l) => s + l.opening!.cap, 0) });
        }
        if (myQuote && (e.kind === 'closed' || e.kind === 'unpaid' || factBy(e, 'returned', 'owner'))) this.release(myQuote.id);
        if (e.kind === 'line' && e.line?.payout === PAYOUT.rent && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) {
          const q = offer.quotes.find(x => x.issuer === this.did)!;
          const qt = q.terms as unknown as OwnerQuoteTerms;
          const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
          if (e.line.opening.cap !== price.total.amount) { this.opts.log?.(`the payment for ${e.escrow} is wrong — not handing over`); return; }
          this.saveDeal(e.escrow, { ...(this.dealFile(e.escrow) ?? {}), plate: qt.plate, days: qt.days, per_day: price.per_day.amount, deposit: price.deposit.amount });
          if (this.node.hasLine(e.escrow, PAYOUT.arbiter, 'owner')) return;
          // guarantee of the arbiter's fee: if we turn out to be wrong, we pay
          const aq = ((offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'owner', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `rental of ${qt.plate} for ${e.escrow} paid, arbiter guarantee deposited` : `guarantee not deposited: ${(r as { error?: string }).error}`);
        }
      },
    };
  }

  /** Handover act: photos, mileage, fuel. The renter looks at it and confirms the meeting under this act. */
  handoverAct(id: HashId, o: { photos: string[]; odometer_km: number; fuel_pct: number }): Act {
    const d = this.dealFile(id);
    if (!d?.plate || (d.deposit_seen ?? 0) < (d.deposit ?? 0)) throw new Error('the rental is not paid or the deposit is not locked');
    const act: Act = { kind: 'handover', plate: d.plate, photos: o.photos, odometer_km: o.odometer_km, fuel_pct: o.fuel_pct, at: new Date().toISOString() };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Hand over: a meeting with the renter over the near channel under this act (ADR 0026), the act hash and the renter's proof go into the fact. */
  async handOver(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'renter', role: 'owner', about: actHash(act) });
    const r = await this.node.fact(id, 'handed', { about: actHash(act), cosign: cosign as unknown as Json });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, handover: act }); }
    return r;
  }
  /** Return act: photos, mileage, fuel, days, the payment for them and the surcharge for lateness (each started day). */
  returnAct(id: HashId, o: { photos: string[]; odometer_km: number; fuel_pct: number }): Act {
    const d = this.dealFile(id);
    if (!d?.handover) throw new Error('the vehicle was not handed over');
    const at = new Date().toISOString();
    const sum = returnAmounts({ handed_at: d.handover.at, returned_at: at, days: d.days, per_day: d.per_day, day_ms: this.day });
    const act: Act = { kind: 'return', plate: d.plate, photos: o.photos, odometer_km: o.odometer_km, fuel_pct: o.fuel_pct, at, ...sum,
      sums: { rent: commitAmount(sum.rent), overtime: commitAmount(sum.overtime) } };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** The act now waiting for the renter's signature (drawn up but not in the network yet). */
  pending(id: HashId): Act | null { return this.dealFile(id)?.pending ?? null; }

  /**
   * Message rental.act: the renter of this deal collects the act they are about to sign (looks at photos, mileage,
   * amounts). Others are refused. This way the act reaches the person and their AI, while the signature (meeting proof) stays with the person.
   */
  handlers(): Record<string, MessageHandler> {
    return {
      // rental extension: the renter has already signed `extended { until }`; the extra days must be covered by their deposit
      'rental.extend': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id), f = this.dealFile(id);
        if (!d || d.agreement.offer.roles.renter !== env.from || !f?.handover || f.ret) throw new AccordError('forbidden', 'you can extend only your own current rental');
        const qt = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as OwnerQuoteTerms;
        if (!qt.plan.extend_ms) throw new AccordError('not_offered', 'extension is not provided for');
        const mine = (this.node.party?.deal(id)?.facts ?? []).filter(x => x.event === 'extended' && x.role === 'renter').pop();
        const until = Date.parse(String((mine?.data as { until?: unknown } | null)?.until ?? ''));
        const end = Date.parse(qt.from) + qt.days * this.day;
        if (!Number.isFinite(until) || until <= end || until > end + qt.plan.extend_ms) throw new AccordError('bad_request', 'no fact extended { until } from you within the extension limit');
        const extra = Math.ceil((until - end) / this.day) * f.per_day;
        if ((f.deposit_seen ?? 0) < extra) throw new AccordError('forbidden', 'the extra days are not covered by the deposit — a new booking is needed');
        if (!this.bookings().filter(b => b.quote !== d.agreement.offer.quotes.find(x => x.issuer === this.did)!.id).every(b => b.plate !== f.plate || b.to <= end || b.from >= until)) throw new AccordError('conflict', 'the vehicle is already booked for these days');
        const r = await this.node.fact(id, 'extended', mine!.data as Record<string, Json>, 'owner');
        if (!r.ok) throw new AccordError('internal', r.error ?? 'the network did not accept it');
        this.saveDeal(id, { ...f, extended: new Date(until).toISOString() });
        writeJson(this.bookingsFile(), this.bookings().map(b => b.quote === d.agreement.offer.quotes.find(x => x.issuer === this.did)!.id ? { ...b, to: until } : b));
        return replyTo(this.node.keys, env, { type: 'rental.extend', body: { until: new Date(until).toISOString() } });
      },
      // fine: the renter collects the authority's document to check it themselves
      'rental.fine': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id), f = this.dealFile(id);
        if (!d || d.agreement.offer.roles.renter !== env.from || !f?.fine) throw new AccordError('not_found', 'there is no fine for this rental');
        return replyTo(this.node.keys, env, { type: 'rental.fine', body: { presentation: presentDocument(f.fine, ['plate', 'at', 'amount', 'offense']) as unknown as Json } });
      },
      'rental.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.renter !== env.from) throw new AccordError('forbidden', 'this is not your rental');
        const d2 = this.dealFile(id);
        return replyTo(this.node.keys, env, { type: 'rental.act', body: { pending: (d2?.pending ?? null) as unknown as Json, handover: (d2?.handover ?? null) as unknown as Json } });
      },
    };
  }
  /** Take back: a meeting under the return act, the act hash, hidden amounts (openings go to both sides), the renter's proof. */
  async takeBack(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'renter', role: 'owner', about: actHash(act) });
    const offer = this.node.deals().deal(id)!.agreement.offer;
    const both = [offer.roles.renter!, this.did];
    const r = await this.node.fact(id, 'returned', { about: actHash(act), act: actId(act), cosign: cosign as unknown as Json }, 'owner',
      { rent: { value: act.rent!, to: both, commit: act.sums!.rent }, overtime: { value: act.overtime!, to: both, commit: act.sums!.overtime } });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, ret: act }); }
    return r;
  }
  /**
   * Post-return fine — within the claim term: we have the authority's document (plate, time of the offence, amount), the network gets its digest.
   * The renter checks the document themselves and admits it (fine_settled) or disputes it.
   */
  async claimFine(id: HashId, fine: HeldDocument) {
    const f = this.dealFile(id);
    if (!f?.ret) throw new Error('the vehicle has not been returned yet');
    this.saveDeal(id, { ...f, fine });
    return this.node.fact(id, 'fine', { about: documentDigest(fine.document) });
  }
  /** Damage claim — within the term after return; then the arbiter decides. */
  claimDamage(id: HashId, text: string, photos: string[]) { return this.node.fact(id, 'damage', { text, photos }); }
  acts(id: HashId) { const d = this.dealFile(id); return { handover: d?.handover ?? null, ret: d?.ret ?? null }; }
}

/** Publish the profile and the fleet in the rental indexer's catalog (schema rental). */
export async function publishFleet(owner: RentalOwner, indexer: Did, card: { name: string; kind: 'company' | 'private'; description?: string }) {
  await owner.node.publish(indexer, 'rental', 'rental.owner', card as unknown as Json);
  for (const u of owner.units.values()) await owner.node.publish(indexer, 'rental', 'rental.vehicle', {
    plate: u.plate, kind: u.kind, category: u.category, model: u.model, price_per_day: u.per_day, deposit: u.deposit, location: u.location, helmet: u.category === 'A',
  } as unknown as Json);
}

// ---------- fleet on disk and the service ----------

/** A fleet vehicle on disk: <data>/units/<plate>.json (the vehicle's key is the owner's secret, permissions 0600). */
export function loadUnits(dir: string): Unit[] {
  const p = join(dir, 'units');
  if (!existsSync(p)) return [];
  return readdirSync(p).filter(f => f.endsWith('.json')).map(f => {
    const { seed_hex, ...u } = JSON.parse(readFileSync(join(p, f), 'utf8')) as Omit<Unit, 'keys'> & { seed_hex: string };
    return { ...u, keys: keyPairFromSeed(fromHex(seed_hex)) };
  });
}
export function saveUnit(dir: string, u: Unit) {
  mkdirSync(join(dir, 'units'), { recursive: true });
  const { keys, ...rest } = u;
  writeJson(join(dir, 'units', `${u.plate.replace(/[^\p{L}\p{N}_-]+/gu, '_')}.json`), { ...rest, seed_hex: toHex(keys.secretKey) });
}

// bun examples/rental/owner-service.ts --data data/rent1 --port 7430 --chain <network did>=<url> --chain-id <name> --accreditor <did>=<url> [--day-ms N]
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, 'day-ms': { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('required: --chain <network did>=<url>, --chain-id, --accreditor <did>=<url>'); process.exit(2); }
  const dir = o.data ?? 'data/rental-owner';
  const node = await Node.open(dir);
  const feed = new TrustFeed(node.keys, Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>, { verifiers: true });
  await feed.start();
  const arbiters: Did[] = [];
  const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
  sync(); feed.onChange(sync);
  const owner = new RentalOwner(node, { chains: [o.chain.slice(0, o.chain.indexOf('=')) as Did], trust: feed, arbiters, ...(o['day-ms'] ? { day_ms: Number(o['day-ms']) } : {}), log: s => console.log(`${new Date().toISOString()}  ${s}`) });
  for (const u of loadUnits(dir)) owner.addUnit(u);
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const s = startServer(node, Number(o.port ?? 7430), o.host ?? '127.0.0.1', { behavior: owner.behavior(), extra: owner.handlers() });
  node.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'fact "' + String((e.change.fact as { event?: string } | null)?.event) + '"' : e.kind}`));
  console.log(`owner ${node.did}: ${owner.units.size} in the fleet, accepts bookings at http://${s.hostname}:${s.port}`);
}
