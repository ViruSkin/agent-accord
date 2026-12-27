// Пример: клиника принимает пациентов (профиль clinic/v0, ADR 0015). Услуги и врачи — в каталоге индексатора,
// свободное время — в котировке (живое расписание у самой клиники). Правила клиники — в котировке: плата за неявку,
// неустойка за срыв, бесплатная отмена. Платит пациент или страховая с доплатой пациента (гарантия страховой).
// На ресепшене — встреча с телефоном пациента по ближнему каналу; после приёма — запись в медкарту (документ у владельца, ADR 0014).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, AccordError, seal, unseal, verifyQuote, keyPairFromSeed, fromHex, type Did, type Json, type HashId, type Quote, type ArbiterFeeCap, type ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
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
  /** Правила клиники: плата за неявку (доля цены, %), неустойка, бесплатная отмена за N минут, опоздание, подтверждение. */
  rules: { no_show_pct: number; penalty: Money; free_cancel_before_min: number; late_grace_min: number; confirm_hours: number };
}
export interface DeskOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  /** Страховые, с которыми клиника работает. */
  insurers: Did[];
  /** Длина минуты (в тестах — меньше), чтобы сроки шли быстро. */
  minute_ms?: number;
  log?: (s: string) => void;
}
interface Booking { doctor: string; from: number; to: number; quote: string }

export class ClinicDesk {
  constructor(readonly clinic: Clinic, readonly data: ClinicFile, readonly opts: DeskOptions) {}
  get node(): Node { return this.clinic.node; }
  get did(): Did { return this.node.did; }
  private get minute() { return this.opts.minute_ms ?? 60_000; }
  private file() { return join(this.node.dir, 'bookings.json'); }
  private bookings(): Booking[] { return existsSync(this.file()) ? JSON.parse(readFileSync(this.file(), 'utf8')) as Booking[] : []; }
  private saveBookings(b: Booking[]) { writeFileSync(this.file(), JSON.stringify(b, null, 2) + '\n'); }
  rules(price: Money): ClinicRules {
    const r = this.data.rules;
    return { no_show_fee: { amount: Math.max(1, Math.round(price.amount * r.no_show_pct / 100)), currency: price.currency }, penalty: r.penalty,
      free_cancel_before_ms: r.free_cancel_before_min * this.minute, late_grace_ms: r.late_grace_min * this.minute, confirm_ms: r.confirm_hours * 60 * this.minute };
  }
  free(doctor: string, from: number, to: number) { return !this.bookings().some(b => b.doctor === doctor && b.from < to && from < b.to); }

  /** Опубликовать карточку клиники и услуги в каталоге индексатора (схема clinic). */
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
        if (!s) throw new AccordError('not_found', 'такой услуги нет');
        const at = typeof b.at === 'string' ? Date.parse(b.at) : NaN;
        if (!Number.isFinite(at) || at < Date.now()) throw new AccordError('bad_request', '{ service, at: время приёма в будущем, doctor?, insurer? }');
        const dur = s.duration_min * this.minute;
        const doc = s.doctors.map(id => this.data.doctors.find(d => d.id === id)!).find(d => (!b.doctor || d.id === b.doctor) && this.free(d.id, at, at + dur));
        if (!doc) throw new AccordError('conflict', 'на это время свободного врача нет');
        const insurer = typeof b.insurer === 'string' ? b.insurer as Did : null;
        if (insurer && !this.opts.insurers.includes(insurer)) throw new AccordError('not_offered', 'с этой страховой мы не работаем');
        const rules = this.rules(s.price);
        const price: PricePart = { price: s.price, no_show_fee: rules.no_show_fee, penalty: rules.penalty };
        const { insured: _i, ...plan } = planParams({ at, now: Date.now(), duration_ms: dur, rules, insured: false });
        const terms: ClinicQuoteTerms = {
          service: { code: s.code, title: s.title, category: s.category, specialty: s.specialty, duration_min: s.duration_min }, doctor: { id: doc.id, name: doc.name }, at: new Date(at).toISOString(),
          price: await seal(price as unknown as Json, [req.from, this.did, ...(insurer ? [insurer] : [])]) as unknown as Json,
          rules: { free_cancel_before_ms: rules.free_cancel_before_ms, late_grace_ms: rules.late_grace_ms, confirm_ms: rules.confirm_ms },
          plan, insurer, arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, insurers: [...this.opts.insurers],
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('clinic') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в приёме только клиника');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as ClinicQuoteTerms, t = offer.terms as Record<string, Json>;
        const insured = !!offer.roles.insurer;
        const want = ['arbiter', 'clinic', ...(insured ? ['insurer'] : []), 'patient'].join(',');
        if (Object.keys(offer.roles).sort().join(',') !== want) throw new AccordError('forbidden', `в приёме роли: ${want}`);
        const p = t.payment as unknown as ClinicPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть');
        if (!samePlan(p.plan, clinicPlan({ ...qt.plan, insured }))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.clinic !== qt.deal_key || JSON.stringify(p.pay_to?.clinic) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключ и адрес клиники — из нашей котировки');
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (insured) {
          // доли из гарантии страховой: вместе — ровно цена; страховая — та, что назвали в нашей котировке и с кем работаем
          if (offer.roles.insurer !== qt.insurer || !this.opts.insurers.includes(offer.roles.insurer!)) throw new AccordError('forbidden', 'страховая не та, что в котировке');
          const iq = offer.quotes.find(x => x.issuer === offer.roles.insurer);
          if (!iq || !verifyQuote(iq, { to: offer.author }).ok || (iq.terms as Record<string, Json>).clinic_quote !== q.id) throw new AccordError('forbidden', 'нет гарантии страховой на нашу котировку');
          const share = await unseal((iq.terms as Record<string, Json>).share as never, this.node.keys) as unknown as SharePart;
          if (share.insured.amount + share.patient.amount !== price.price.amount) throw new AccordError('forbidden', 'доли страховой и пациента не равны цене');
        }
        // арбитр обязателен: жребий из общих с подходящей платой, котировки всех общих приложены
        const fees = new Map<Did, number>();
        for (const aq of (t.arbiter_quotes ?? []) as unknown as Quote[]) if (verifyQuote(aq, { to: offer.author }).ok) fees.set(aq.issuer, arbiterQuoteFee(aq));
        const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: arbiterSeed(q.id) });
        if (pool.some(d => !fees.has(d))) throw new AccordError('forbidden', 'нужны котировки всех общих арбитров');
        if (!pick || offer.roles.arbiter !== pick) throw new AccordError('forbidden', 'арбитр должен быть выбран жребием среди общих');
        const dur = this.data.services.find(s => s.code === qt.service.code)!.duration_min * this.minute;
        if (!this.free(qt.doctor.id, Date.parse(qt.at), Date.parse(qt.at) + dur)) throw new AccordError('conflict', 'это время уже занято');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        const qt = q.terms as unknown as ClinicQuoteTerms;
        const from = Date.parse(qt.at);
        this.saveBookings([...this.bookings(), { doctor: qt.doctor.id, from, to: from + qt.service.duration_min * this.minute, quote: q.id }]);
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as ClinicPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        if (e.kind === 'closed') { this.saveBookings(this.bookings().filter(b => b.quote !== q.id)); return; }
        const ix = payoutIndex(!!offer.roles.insurer);
        if (e.kind !== 'line' || e.line?.payout !== ix.patient || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        // оплата пациента пришла: вносим залоги — неустойку пациенту (если сорвём приём) и гарантию платы арбитру
        const price = await unseal((q.terms as unknown as ClinicQuoteTerms).price as never, this.node.keys) as unknown as PricePart;
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'clinic', p.currency, [{ payout: ix.penalty, cap: price.penalty.amount, to: p.pay_to.patient! }, { payout: ix.arbiter, cap: fee, to: p.pay_to.arbiter! }])
          .catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `запись ${e.escrow} оплачена: неустойка и гарантия арбитру внесены` : `залоги не внесены: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Ресепшен: встреча с пациентом по ближнему каналу (ADR 0026) — «пришёл». */
  async checkIn(id: HashId, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'patient', role: 'clinic' });
    return this.node.fact(id, 'arrived', { cosign: cosign as unknown as Json });
  }
  /** Приём состоялся: факт «принят» и запись о приёме в медкарту пациента (подпись врача и клиники); рецепты — отдельно. */
  async serve(id: HashId, o: { doctor: Doctor; summary: string; diagnosis?: string; ttlMs?: number }) {
    const offer = this.node.deals().deal(id)!.agreement.offer;
    const qt = offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as ClinicQuoteTerms;
    const r = await this.node.fact(id, 'served', { service: qt.service.code });
    if (!r.ok) return { ...r, document: null };
    const document = this.clinic.issue({ doctor: o.doctor, holder: offer.roles.patient!, type: 'health.visit', ttlMs: o.ttlMs ?? 10 * 365 * 86_400_000,
      fields: { specialty: qt.service.specialty, summary: o.summary, ...(o.diagnosis ? { diagnosis: o.diagnosis } : {}) } });
    return { ...r, document };
  }
  /** Клиника отменяет приём (до прихода пациента): всё назад и неустойка пациенту. */
  cancel(id: HashId, reason: string) { return this.node.fact(id, 'cancelled', { reason }); }
}

// ---------- врачи на диске и служба ----------

/** Врач клиники на диске: <data>/doctors/<id>.json — ключ врача (секрет, права 0600) и паспорт реестра лицензий. */
export function loadDoctor(dir: string, id: string): Doctor {
  const { seed_hex, passport } = JSON.parse(readFileSync(join(dir, 'doctors', `${id}.json`), 'utf8')) as { seed_hex: string; passport: Doctor['passport'] };
  return { keys: keyPairFromSeed(fromHex(seed_hex)), passport };
}

// bun examples/clinic/visit-service.ts --data <папка> --port 7460 --chain <did сети>=<url> --chain-id <имя> --accreditor <did>=<url> [--insurer <did> …] [--file clinic.json]
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { Clinic } = await import('./clinic-service.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    accreditor: { type: 'string', multiple: true }, insurer: { type: 'string', multiple: true }, file: { type: 'string' }, 'minute-ms': { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('нужны --chain <did сети>=<url>, --chain-id, --accreditor <did>=<url>'); process.exit(2); }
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
  node.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'факт «' + String((e.change.fact as { event?: string } | null)?.event) + '»' : e.kind}`));
  console.log(`клиника ${node.did} («${data.card.name}») принимает записи на http://${s.hostname}:${s.port}`);
}
