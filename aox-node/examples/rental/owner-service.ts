// Пример узла арендодателя (ADR 0013, профиль rental/v0): прокат или частник. Котировка с бронью дат, проверка прав
// арендатора по его паспорту, согласие только по плану профиля с арбитром по жребию, гарантия платы арбитру,
// акт выдачи и акт возврата с подтверждением встречи арендатора, претензия о повреждении.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AoxError, meetingFromQr, verifyCredentialBundle, type Did, type Json, type HashId, type KeyPair, type TrustFeed, type ArbiterFeeCap, type Quote } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, DEFAULT_FEE_CAP, DAY_MS, rentalPlan, samePlan, checkRentalArbiter, actHash, returnAmounts,
  type Act, type BundleT, type Money, type Geo, type OwnerQuoteTerms, type PricePart, type RentalPayment, type PlanParams } from './profile.ts';

export interface Unit {
  plate: string; keys: KeyPair; bundle: BundleT;
  kind: 'scooter' | 'motorbike' | 'car'; category: 'A' | 'B'; model: string;
  per_day: Money; deposit: Money; location: Geo;
}
export interface OwnerOptions {
  chains: Did[];
  /** Доверенные аккредиторы — паспорта арендаторов и арбитры (живой список). */
  trust: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Длина суток (в тестах — секунды), льгота на выдачу, льгота на возврат (по профилю — сутки), срок претензии. */
  day_ms?: number; handover_grace_ms?: number; return_grace_ms?: number; claim_ms?: number;
  log?: (s: string) => void;
}

/** Что арендодатель хранит о сделке: даты, цена, акты. */
interface DealFile { plate: string; days: number; per_day: number; handover?: Act; ret?: Act }

export class RentalOwner {
  readonly units = new Map<string, Unit>();
  constructor(readonly node: Node, readonly opts: OwnerOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'rental'); }
  private get day() { return this.opts.day_ms ?? DAY_MS; }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeFileSync(join(this.dDir, `${id.replace(':', '-')}.json`), JSON.stringify(d, null, 2) + '\n'); }
  private bookingsFile() { return join(this.dDir, 'bookings.json'); }
  private bookings(): { plate: string; from: number; to: number; quote?: string }[] { return existsSync(this.bookingsFile()) ? JSON.parse(readFileSync(this.bookingsFile(), 'utf8')) : []; }
  /** Снять бронь: транспорт вернули или аренда закрылась — единица снова свободна. */
  private release(quote: string) { writeFileSync(this.bookingsFile(), JSON.stringify(this.bookings().filter(b => b.quote !== quote), null, 2) + '\n'); }
  addUnit(u: Unit) { this.units.set(u.plate, u); }

  /** Свободна ли единица на эти даты. */
  free(plate: string, from: number, to: number) { return !this.bookings().some(b => b.plate === plate && b.from < to && from < b.to); }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { plate?: unknown; from?: unknown; days?: unknown };
        const u = typeof b.plate === 'string' ? this.units.get(b.plate) : undefined;
        if (!u) throw new AoxError('not_found', 'такого транспорта нет');
        const from = typeof b.from === 'string' ? Date.parse(b.from) : NaN, days = Number(b.days);
        if (!Number.isFinite(from) || !Number.isSafeInteger(days) || days < 1 || days > 60) throw new AoxError('bad_request', '{ plate, from, days 1..60 }');
        const to = from + days * this.day;
        if (!this.free(u.plate, from, to)) throw new AoxError('conflict', 'на эти даты занят');
        const start = Math.max(0, from - Date.now());
        const plan: PlanParams = { handover_ms: start + (this.opts.handover_grace_ms ?? 3_600_000), return_ms: start + days * this.day + (this.opts.return_grace_ms ?? this.day),
          claim_ms: this.opts.claim_ms ?? this.day, day_ms: this.day };
        const price: PricePart = { per_day: u.per_day, total: { amount: u.per_day.amount * days, currency: u.per_day.currency }, deposit: u.deposit };
        const terms: OwnerQuoteTerms = { plate: u.plate, from: new Date(from).toISOString(), days, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          unit: u.bundle, plan, arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('owner') || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в аренде только арендодатель');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,owner,renter') throw new AoxError('forbidden', 'в аренде роли renter, owner и arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as OwnerQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as RentalPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть AOX');
        try { checkRentalArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AoxError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, rentalPlan(qt.plan))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.owner !== qt.deal_key || JSON.stringify(p.pay_to?.owner) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AoxError('forbidden', 'ключи и адреса — из котировок');
        // права арендатора — по его паспорту, запечатанному для нас; паспорт никто не забирает
        const cred = await unseal(t.renter_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        const v = verifyCredentialBundle(cred, offer.roles.renter!, this.opts.trust.view);
        if (!v.ok) throw new AoxError('forbidden', `паспорт арендатора: ${v.errors.join('; ')}`);
        const u = this.units.get(qt.plate)!;
        if (v.claims.human !== true || (u.category === 'A' ? v.claims.license_a : v.claims.license_b) !== true) throw new AoxError('forbidden', `нужны права категории ${u.category}`);
        if (!this.free(qt.plate, Date.parse(qt.from), Date.parse(qt.from) + qt.days * this.day)) throw new AoxError('conflict', 'на эти даты уже занят');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        const qt = q.terms as unknown as OwnerQuoteTerms;
        const from = Date.parse(qt.from);
        writeFileSync(this.bookingsFile(), JSON.stringify([...this.bookings(), { plate: qt.plate, from, to: from + qt.days * this.day, quote: q.id }], null, 2) + '\n');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, p = (offer.terms as unknown as { payment: RentalPayment }).payment;
        const myQuote = offer.quotes.find(x => x.issuer === this.did);
        if (myQuote && (e.kind === 'closed' || (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'returned'))) this.release(myQuote.id);
        if (e.kind === 'line' && e.line?.payout === PAYOUT.rent && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          const q = offer.quotes.find(x => x.issuer === this.did)!;
          const qt = q.terms as unknown as OwnerQuoteTerms;
          const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
          if (e.line.opening.cap !== price.total.amount) { this.opts.log?.(`плата по ${e.escrow} не та — не выдаём`); return; }
          this.saveDeal(e.escrow, { plate: qt.plate, days: qt.days, per_day: price.per_day.amount });
          // гарантия платы арбитру: если неправы окажемся мы — платим мы
          const aq = ((offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'owner', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `аренда ${qt.plate} по ${e.escrow} оплачена, гарантия арбитру внесена` : `гарантия не внесена: ${(r as { error?: string }).error}`);
        }
      },
    };
  }

  /** Акт выдачи: фото, пробег, топливо. Арендатор смотрит его и подписывает кодом встречи. */
  handoverAct(id: HashId, o: { photos: string[]; odometer_km: number; fuel_pct: number }): Act {
    const d = this.dealFile(id);
    if (!d) throw new Error('аренда не оплачена');
    return { kind: 'handover', plate: d.plate, photos: o.photos, odometer_km: o.odometer_km, fuel_pct: o.fuel_pct, at: new Date().toISOString() };
  }
  /** Выдать: хеш акта и подтверждение встречи арендатора (его код покрывает этот акт). */
  async handOver(id: HashId, act: Act, code: string) {
    const r = await this.node.fact(id, 'handed', { about: actHash(act), cosign: meetingFromQr(code) as unknown as Json });
    if (r.ok) this.saveDeal(id, { ...this.dealFile(id)!, handover: act });
    return r;
  }
  /** Акт возврата: фото, пробег, топливо, дни, плата за них и доплата за опоздание (каждый начатый день). */
  returnAct(id: HashId, o: { photos: string[]; odometer_km: number; fuel_pct: number }): Act {
    const d = this.dealFile(id);
    if (!d?.handover) throw new Error('транспорт не выдавался');
    const at = new Date().toISOString();
    return { kind: 'return', plate: d.plate, photos: o.photos, odometer_km: o.odometer_km, fuel_pct: o.fuel_pct, at,
      ...returnAmounts({ handed_at: d.handover.at, returned_at: at, days: d.days, per_day: d.per_day, day_ms: this.day }) };
  }
  /** Принять: хеш акта, суммы скрыто (открытия — обеим сторонам), подтверждение встречи арендатора. */
  async takeBack(id: HashId, act: Act, code: string) {
    const offer = this.node.deals().deal(id)!.agreement.offer;
    const both = [offer.roles.renter!, this.did];
    const r = await this.node.fact(id, 'returned', { about: actHash(act), cosign: meetingFromQr(code) as unknown as Json }, 'owner',
      { rent: { value: act.rent!, to: both }, overtime: { value: act.overtime!, to: both } });
    if (r.ok) this.saveDeal(id, { ...this.dealFile(id)!, ret: act });
    return r;
  }
  /** Претензия о повреждении — в срок после возврата; дальше решает арбитр. */
  claimDamage(id: HashId, text: string, photos: string[]) { return this.node.fact(id, 'damage', { text, photos }); }
  acts(id: HashId) { const d = this.dealFile(id); return { handover: d?.handover ?? null, ret: d?.ret ?? null }; }
}

/** Опубликовать карточку и парк в каталоге индексатора проката (схема rental). */
export async function publishFleet(owner: RentalOwner, indexer: Did, card: { name: string; kind: 'company' | 'private'; description?: string }) {
  await owner.node.publish(indexer, 'rental', 'rental.owner', card as unknown as Json);
  for (const u of owner.units.values()) await owner.node.publish(indexer, 'rental', 'rental.vehicle', {
    plate: u.plate, kind: u.kind, category: u.category, model: u.model, price_per_day: u.per_day, deposit: u.deposit, location: u.location, helmet: u.category === 'A',
  } as unknown as Json);
}
