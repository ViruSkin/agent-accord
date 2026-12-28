// Example: a clinic sees patients (profile clinic/v0, ADR 0015). Services and doctors are in the indexer's catalog,
// free time is in the quote (the clinic keeps the live schedule). The clinic's rules are in the quote: no-show fee,
// penalty for a failed visit, free cancellation. The patient pays, or the insurer with the patient's co-payment (insurer guarantee).
// At the reception — a meeting with the patient's phone over the near channel; after the visit — a health card record (a holder document, ADR 0014).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, AccordError, seal, unseal, verifyQuote, keyPairFromSeed, fromHex, type Did, type Json, type HashId, type Quote, type ArbiterFeeCap, type ProximityLink, writeJson } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import type { Clinic, Doctor } from './clinic-service.ts';
import { PROFILE, DEFAULT_FEE_CAP, clinicPlan, planParams, samePlan, payoutIndex, drawArbiter, arbiterSeed,
  type ClinicRules, type ClinicQuoteTerms, type ClinicPayment, type PricePart, type SharePart, type Money } from './profile.ts';

export interface ServiceSpec { code: string; title: string; category: string; specialty: string; price: Money; duration_min: number; doctors: string[] }
export interface DoctorSpec { id: string; name: string; specialty: string }
export interface ClinicFile {
  organization_claims: Record<string, Json>; disclose: string[];
  card: { name: string; description?: string; address: string; geo: { lat_e6: number; lon_e6: number }; hours: string };
  doctors: DoctorSpec[]; services: ServiceSpec[];
  /** Clinic rules: no-show fee (share of the price, %), penalty, free cancellation N minutes ahead, lateness, confirmation. */
  rules: { no_show_pct: number; penalty: Money; free_cancel_before_min: number; late_grace_min: number; confirm_hours: number };
}
export interface DeskOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  /** Insurers the clinic works with. */
  insurers: Did[];
  /** Length of a minute (shorter in tests) so that terms pass quickly. */
  minute_ms?: number;
  log?: (s: string) => void;
}
/** until — accepted but not concluded yet: held till then. */
interface Booking { doctor: string; from: number; to: number; quote: string; until?: number }

export class ClinicDesk {
  constructor(readonly clinic: Clinic, readonly data: ClinicFile, readonly opts: DeskOptions) {}
  get node(): Node { return this.clinic.node; }
  get did(): Did { return this.node.did; }
  private get minute() { return this.opts.minute_ms ?? 60_000; }
  private file() { return join(this.node.dir, 'bookings.json'); }
  private bookings(): Booking[] { return existsSync(this.file()) ? (JSON.parse(readFileSync(this.file(), 'utf8')) as Booking[]).filter(b => b.until === undefined || b.until > Date.now()) : []; }
  private saveBookings(b: Booking[]) { writeJson(this.file(), b); }
  private book(b: Booking) { this.saveBookings([...this.bookings().filter(x => x.quote !== b.quote), b]); }
  rules(price: Money): ClinicRules {
    const r = this.data.rules;
    return { no_show_fee: { amount: Math.max(1, Math.round(price.amount * r.no_show_pct / 100)), currency: price.currency }, penalty: r.penalty,
      free_cancel_before_ms: r.free_cancel_before_min * this.minute, late_grace_ms: r.late_grace_min * this.minute, confirm_ms: r.confirm_hours * 60 * this.minute };
  }
  free(doctor: string, from: number, to: number) { return !this.bookings().some(b => b.doctor === doctor && b.from < to && from < b.to); }

  /** Publish the clinic's profile and services in the indexer's catalog (schema clinic). */
  async publish(indexer: Did) {
    await this.node.publish(indexer, 'clinic', 'clinic.card', this.data.card as unknown as Json);
    for (const s of this.data.services) await this.node.publish(indexer, 'clinic', 'clinic.service', {
      code: s.code, title: s.title, category: s.category, specialty: s.specialty, price: s.price, duration_min: s.duration_min,
      doctors: s.doctors.map(id => this.data.doctors.find(d => d.id === id)!.name), geo: this.data.card.geo,
    } as unknown as Json);
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { service?: unknown; at?: unknown; doctor?: unknown; insurer?: unknown };
        const s = this.data.services.find(x => x.code === b.service);
        if (!s) throw new AccordError('not_found', 'no such service');
        const at = typeof b.at === 'string' ? Date.parse(b.at) : NaN;
        if (!Number.isFinite(at) || at < Date.now()) throw new AccordError('bad_request', '{ service, at: visit time in the future, doctor?, insurer? }');
        const dur = s.duration_min * this.minute;
        const doc = s.doctors.map(id => this.data.doctors.find(d => d.id === id)!).find(d => (!b.doctor || d.id === b.doctor) && this.free(d.id, at, at + dur));
        if (!doc) throw new AccordError('conflict', 'no doctor is free at this time');
        const insurer = typeof b.insurer === 'string' ? b.insurer as Did : null;
        if (insurer && !this.opts.insurers.includes(insurer)) throw new AccordError('not_offered', 'we do not work with this insurer');
        const rules = this.rules(s.price);
        const price: PricePart = { price: s.price, no_show_fee: rules.no_show_fee, penalty: rules.penalty };
        const { insured: _i, ...plan } = planParams({ at, now: Date.now(), duration_ms: dur, rules, insured: false });
        const terms: ClinicQuoteTerms = {
          service: { code: s.code, title: s.title, category: s.category, specialty: s.specialty, duration_min: s.duration_min }, doctor: { id: doc.id, name: doc.name }, at: new Date(at).toISOString(),
          price: await seal(price as unknown as Json, [req.from, this.did, ...(insurer ? [insurer] : [])]) as unknown as Json,
          rules: { free_cancel_before_ms: rules.free_cancel_before_ms, late_grace_ms: rules.late_grace_ms, confirm_ms: rules.confirm_ms },
          plan, insurer, arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, insurers: [...this.opts.insurers],
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('clinic') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the clinic in a visit');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as ClinicQuoteTerms, t = offer.terms as Record<string, Json>;
        const insured = !!offer.roles.insurer;
        const want = ['arbiter', 'clinic', ...(insured ? ['insurer'] : []), 'patient'].join(',');
        if (Object.keys(offer.roles).sort().join(',') !== want) throw new AccordError('forbidden', `the roles in a visit: ${want}`);
        const p = t.payment as unknown as ClinicPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted network');
        if (!samePlan(p.plan, clinicPlan({ ...qt.plan, insured }))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.clinic !== qt.deal_key || JSON.stringify(p.pay_to?.clinic) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'the clinic key and address must be from our quote');
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (p.currency !== price.price.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        if (insured) {
          // shares from the insurer guarantee: together exactly the price; the insurer is the one named in our quote and one we work with
          if (offer.roles.insurer !== qt.insurer || !this.opts.insurers.includes(offer.roles.insurer!)) throw new AccordError('forbidden', 'the insurer is not the one in the quote');
          const iq = offer.quotes.find(x => x.issuer === offer.roles.insurer);
          if (!iq || !verifyQuote(iq, { to: offer.author }).ok || (iq.terms as Record<string, Json>).clinic_quote !== q.id) throw new AccordError('forbidden', 'no insurer guarantee for our quote');
          const share = await unseal((iq.terms as Record<string, Json>).share as never, this.node.keys) as unknown as SharePart;
          if (share.insured.currency !== p.currency || share.patient.currency !== p.currency || share.insured.amount < 0 || share.patient.amount < 0
            || share.insured.amount + share.patient.amount !== price.price.amount) throw new AccordError('forbidden', 'the insurer\'s and the patient\'s shares do not equal the price');
        }
        // an arbiter is required: drawn by lot among the common ones with a suitable fee, quotes of all common ones are attached
        const fees = new Map<Did, number>();
        for (const aq of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
          if (!verifyQuote(aq, { to: offer.author }).ok) continue;
          if (fees.has(aq.issuer)) throw new AccordError('forbidden', 'two quotes from one arbiter');
          fees.set(aq.issuer, arbiterQuoteFee(aq));
        }
        const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: arbiterSeed(q.id) });
        if (pool.some(d => !fees.has(d))) throw new AccordError('forbidden', 'quotes from all common arbiters are required');
        if (!pick || offer.roles.arbiter !== pick) throw new AccordError('forbidden', 'the arbiter must be drawn by lot among the common ones');
        const from = Date.parse(qt.at), to = from + qt.service.duration_min * this.minute;
        if (!this.free(qt.doctor.id, from, to)) throw new AccordError('conflict', 'this time is already taken');
        this.book({ doctor: qt.doctor.id, from, to, quote: q.id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        const qt = q.terms as unknown as ClinicQuoteTerms;
        const from = Date.parse(qt.at);
        this.book({ doctor: qt.doctor.id, from, to: from + qt.service.duration_min * this.minute, quote: q.id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as ClinicPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        if (e.kind === 'closed' || e.kind === 'unpaid') { this.saveBookings(this.bookings().filter(b => b.quote !== q.id)); return; }
        const ix = payoutIndex(!!offer.roles.insurer);
        if (e.kind !== 'line' || (e.line?.payout !== ix.patient && e.line?.payout !== ix.no_show) || this.node.hasLine(e.escrow, ix.penalty, 'clinic')) return;
        // the patient's payment arrived — their share and the no-show fee, exactly by the quotes: make the deposits — a penalty for the patient (if we fail the visit) and a guarantee of the arbiter's fee
        const price = await unseal((q.terms as unknown as ClinicQuoteTerms).price as never, this.node.keys) as unknown as PricePart;
        const iq = offer.roles.insurer ? offer.quotes.find(x => x.issuer === offer.roles.insurer) : undefined;
        const share = iq ? (await unseal((iq.terms as Record<string, Json>).share as never, this.node.keys) as unknown as SharePart).patient.amount : price.price.amount;
        const got = (payout: number) => this.node.party!.myLines(e.escrow).find(l => l.payout === payout && l.opening!.recipient.owner === this.node.payTo().owner)?.opening!.cap;
        const paid = got(ix.patient), reserve = got(ix.no_show);
        if ((paid === undefined && share > 0) || reserve === undefined) return;
        if ((paid ?? 0) !== share || reserve !== price.no_show_fee.amount) { this.opts.log?.(`the payment for ${e.escrow} is wrong — no visit`); return; }
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'clinic', p.currency, [{ payout: ix.penalty, cap: price.penalty.amount, to: p.pay_to.patient! }, { payout: ix.arbiter, cap: fee, to: p.pay_to.arbiter! }])
          .catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `appointment ${e.escrow} paid: penalty and arbiter guarantee deposited` : `deposits not made: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Reception: a meeting with the patient over the near channel (ADR 0026) — "arrived". */
  async checkIn(id: HashId, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'patient', role: 'clinic' });
    return this.node.fact(id, 'arrived', { cosign: cosign as unknown as Json });
  }
  /** The visit took place: the fact "served" and a visit record in the patient's health card (signed by the doctor and the clinic); prescriptions are separate. */
  async serve(id: HashId, o: { doctor: Doctor; summary: string; diagnosis?: string; ttlMs?: number }) {
    const offer = this.node.deals().deal(id)!.agreement.offer;
    const qt = offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as ClinicQuoteTerms;
    const r = await this.node.fact(id, 'served', { service: qt.service.code });
    if (!r.ok) return { ...r, document: null };
    const document = this.clinic.issue({ doctor: o.doctor, holder: offer.roles.patient!, type: 'health.visit', ttlMs: o.ttlMs ?? 10 * 365 * 86_400_000,
      fields: { specialty: qt.service.specialty, summary: o.summary, ...(o.diagnosis ? { diagnosis: o.diagnosis } : {}) } });
    return { ...r, document };
  }
  /** The clinic cancels the visit (before the patient arrives): everything back and a penalty to the patient. */
  cancel(id: HashId, reason: string) { return this.node.fact(id, 'cancelled', { reason }); }
}

// ---------- doctors on disk and the service ----------

/** A clinic doctor on disk: <data>/doctors/<id>.json — the doctor's key (secret, permissions 0600) and the license registry passport. */
export function loadDoctor(dir: string, id: string): Doctor {
  const { seed_hex, passport } = JSON.parse(readFileSync(join(dir, 'doctors', `${id}.json`), 'utf8')) as { seed_hex: string; passport: Doctor['passport'] };
  return { keys: keyPairFromSeed(fromHex(seed_hex)), passport };
}

// bun examples/clinic/visit-service.ts --data <folder> --port 7460 --chain <network did>=<url> --chain-id <name> --accreditor <did>=<url> [--insurer <did> …] [--file clinic.json]
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { Clinic } = await import('./clinic-service.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    accreditor: { type: 'string', multiple: true }, insurer: { type: 'string', multiple: true }, file: { type: 'string' }, 'minute-ms': { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('required: --chain <network did>=<url>, --chain-id, --accreditor <did>=<url>'); process.exit(2); }
  const dir = o.data ?? 'data/clinic';
  const node = await Node.open(dir);
  const feed = new TrustFeed(node.keys, Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>);
  await feed.start();
  const arbiters: Did[] = [];
  const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
  sync(); feed.onChange(sync);
  const data = JSON.parse(readFileSync(o.file ?? new URL('./clinic.json', import.meta.url).pathname, 'utf8')) as ClinicFile;
  const schema = JSON.parse(readFileSync(new URL('./card-schema.json', import.meta.url).pathname, 'utf8'));
  const desk = new ClinicDesk(new Clinic(node, schema), data, { chains: [o.chain.slice(0, o.chain.indexOf('=')) as Did], arbiters, insurers: (o.insurer ?? []) as Did[],
    ...(o['minute-ms'] ? { minute_ms: Number(o['minute-ms']) } : {}), log: s => console.log(`${new Date().toISOString()}  ${s}`) });
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const s = startServer(node, Number(o.port ?? 7460), o.host ?? '127.0.0.1', { behavior: desk.behavior(), extra: desk.clinic.handlers() });
  node.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'fact "' + String((e.change.fact as { event?: string } | null)?.event) + '"' : e.kind}`));
  console.log(`clinic ${node.did} ("${data.card.name}") accepts appointments at http://${s.hostname}:${s.port}`);
}
