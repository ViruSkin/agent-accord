// Пример узла арендодателя (ADR 0013, профиль rental/v0): прокат или частник. Котировка с бронью дат, проверка прав
// арендатора по его паспорту, согласие только по плану профиля с арбитром по жребию, гарантия платы арбитру,
// акт выдачи и акт возврата с подтверждением встречи арендатора, претензия о повреждении.
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { presentDocument, documentDigest, type HeldDocument, seal, unseal, AccordError, verifyCredentialBundle, replyTo, toHex, fromHex, keyPairFromSeed, type Did, type Json, type HashId, type KeyPair, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink } from 'accord-core';
import { commitAmount, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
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
  /** Доверенные аккредиторы — паспорта арендаторов и арбитры (живой список). Нужен службе; командной строке — нет. */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Длина суток (в тестах — секунды), льгота на выдачу, льгота на возврат (по профилю — сутки), срок претензии. */
  day_ms?: number; handover_grace_ms?: number; return_grace_ms?: number; claim_ms?: number;
  /** Продление на ходу: не больше стольких суток сверх брони (ADR 0043). */
  extend_max_days?: number;
  log?: (s: string) => void;
}

/** Что арендодатель хранит о сделке: даты, цена, акты. */
interface DealFile { plate: string; days: number; per_day: number; handover?: Act; ret?: Act; pending?: Act; deposit_seen?: number; deposit?: number; extended?: string; fine?: HeldDocument }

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
        if (!u) throw new AccordError('not_found', 'такого транспорта нет');
        const from = typeof b.from === 'string' ? Date.parse(b.from) : NaN, days = Number(b.days);
        if (!Number.isFinite(from) || !Number.isSafeInteger(days) || days < 1 || days > 60) throw new AccordError('bad_request', '{ plate, from, days 1..60 }');
        const to = from + days * this.day;
        if (!this.free(u.plate, from, to)) throw new AccordError('conflict', 'на эти даты занят');
        const start = Math.max(0, from - Date.now());
        const plan: PlanParams = { handover_ms: start + (this.opts.handover_grace_ms ?? 3_600_000), return_ms: start + days * this.day + (this.opts.return_grace_ms ?? this.day),
          claim_ms: this.opts.claim_ms ?? this.day, day_ms: this.day, ...(this.opts.extend_max_days ? { extend_ms: this.opts.extend_max_days * this.day } : {}) };
        const price: PricePart = { per_day: u.per_day, total: { amount: u.per_day.amount * days, currency: u.per_day.currency }, deposit: u.deposit };
        const terms: OwnerQuoteTerms = { plate: u.plate, from: new Date(from).toISOString(), days, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          unit: u.bundle, plan, arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('owner') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в аренде только арендодатель');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,owner,renter') throw new AccordError('forbidden', 'в аренде роли renter, owner и arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as OwnerQuoteTerms;
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as RentalPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        try { checkRentalArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, rentalPlan(qt.plan))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.owner !== qt.deal_key || JSON.stringify(p.pay_to?.owner) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
        // права арендатора — по его паспорту, запечатанному для нас; паспорт никто не забирает
        const cred = await unseal(t.renter_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        if (!this.opts.trust) throw new AccordError('forbidden', 'нечем проверить паспорт арендатора');
        const v = verifyCredentialBundle(cred, offer.roles.renter!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `паспорт арендатора: ${v.errors.join('; ')}`);
        const u = this.units.get(qt.plate)!;
        if (v.claims.human !== true || (u.category === 'A' ? v.claims.license_a : v.claims.license_b) !== true) throw new AccordError('forbidden', `нужны права категории ${u.category}`);
        if (!this.free(qt.plate, Date.parse(qt.from), Date.parse(qt.from) + qt.days * this.day)) throw new AccordError('conflict', 'на эти даты уже занят');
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
        // залог арендатора, который пришёл нам (в том числе доплата при продлении)
        if (e.kind === 'line' && e.line?.payout === PAYOUT.deposit && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          const f = this.dealFile(e.escrow) ?? ({} as DealFile);
          this.saveDeal(e.escrow, { ...f, deposit_seen: (f.deposit_seen ?? 0) + e.line.opening.cap });
        }
        if (myQuote && (e.kind === 'closed' || (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'returned'))) this.release(myQuote.id);
        if (e.kind === 'line' && e.line?.payout === PAYOUT.rent && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          const q = offer.quotes.find(x => x.issuer === this.did)!;
          const qt = q.terms as unknown as OwnerQuoteTerms;
          const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
          if (e.line.opening.cap !== price.total.amount) { this.opts.log?.(`плата по ${e.escrow} не та — не выдаём`); return; }
          this.saveDeal(e.escrow, { ...(this.dealFile(e.escrow) ?? {}), plate: qt.plate, days: qt.days, per_day: price.per_day.amount, deposit: price.deposit.amount });
          // гарантия платы арбитру: если неправы окажемся мы — платим мы
          const aq = ((offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'owner', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `аренда ${qt.plate} по ${e.escrow} оплачена, гарантия арбитру внесена` : `гарантия не внесена: ${(r as { error?: string }).error}`);
        }
      },
    };
  }

  /** Акт выдачи: фото, пробег, топливо. Арендатор смотрит его и подтверждает встречу под этот акт. */
  handoverAct(id: HashId, o: { photos: string[]; odometer_km: number; fuel_pct: number }): Act {
    const d = this.dealFile(id);
    if (!d) throw new Error('аренда не оплачена');
    const act: Act = { kind: 'handover', plate: d.plate, photos: o.photos, odometer_km: o.odometer_km, fuel_pct: o.fuel_pct, at: new Date().toISOString() };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Выдать: встреча с арендатором по ближнему каналу под этот акт (ADR 0026), хеш акта и его подтверждение — в факт. */
  async handOver(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'renter', role: 'owner', about: actHash(act) });
    const r = await this.node.fact(id, 'handed', { about: actHash(act), cosign: cosign as unknown as Json });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, handover: act }); }
    return r;
  }
  /** Акт возврата: фото, пробег, топливо, дни, плата за них и доплата за опоздание (каждый начатый день). */
  returnAct(id: HashId, o: { photos: string[]; odometer_km: number; fuel_pct: number }): Act {
    const d = this.dealFile(id);
    if (!d?.handover) throw new Error('транспорт не выдавался');
    const at = new Date().toISOString();
    const sum = returnAmounts({ handed_at: d.handover.at, returned_at: at, days: d.days, per_day: d.per_day, day_ms: this.day });
    const act: Act = { kind: 'return', plate: d.plate, photos: o.photos, odometer_km: o.odometer_km, fuel_pct: o.fuel_pct, at, ...sum,
      sums: { rent: commitAmount(sum.rent), overtime: commitAmount(sum.overtime) } };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Акт, который сейчас ждёт подписи арендатора (составлен, но ещё не в сети). */
  pending(id: HashId): Act | null { return this.dealFile(id)?.pending ?? null; }

  /**
   * Сообщение rental.act: арендатор этой сделки забирает акт, который ему предстоит подписать (смотрит фото, пробег,
   * суммы). Другим — отказ. Так акт попадает к человеку и его ИИ, а подпись (подтверждение встречи) остаётся у человека.
   */
  handlers(): Record<string, MessageHandler> {
    return {
      // продление на ходу: арендатор уже подписал `extended { until }`; лишние сутки должны покрываться его залогом
      'rental.extend': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id), f = this.dealFile(id);
        if (!d || d.agreement.offer.roles.renter !== env.from || !f?.handover || f.ret) throw new AccordError('forbidden', 'продлить можно только свою текущую аренду');
        const qt = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as OwnerQuoteTerms;
        if (!qt.plan.extend_ms) throw new AccordError('not_offered', 'продление не предусмотрено');
        const mine = (this.node.party?.deal(id)?.facts ?? []).filter(x => x.event === 'extended' && x.role === 'renter').pop();
        const until = Date.parse(String((mine?.data as { until?: unknown } | null)?.until ?? ''));
        const end = Date.parse(qt.from) + qt.days * this.day;
        if (!Number.isFinite(until) || until <= end || until > end + qt.plan.extend_ms) throw new AccordError('bad_request', 'нет вашего факта extended { until } в пределах продления');
        const extra = Math.ceil((until - end) / this.day) * f.per_day;
        if ((f.deposit_seen ?? 0) < extra) throw new AccordError('forbidden', 'лишние сутки не покрываются залогом — нужна новая бронь');
        if (!this.bookings().filter(b => b.quote !== d.agreement.offer.quotes.find(x => x.issuer === this.did)!.id).every(b => b.plate !== f.plate || b.to <= end || b.from >= until)) throw new AccordError('conflict', 'на эти дни транспорт уже забронирован');
        const r = await this.node.fact(id, 'extended', mine!.data as Record<string, Json>, 'owner');
        if (!r.ok) throw new AccordError('internal', r.error ?? 'сеть не приняла');
        this.saveDeal(id, { ...f, extended: new Date(until).toISOString() });
        writeFileSync(this.bookingsFile(), JSON.stringify(this.bookings().map(b => b.quote === d.agreement.offer.quotes.find(x => x.issuer === this.did)!.id ? { ...b, to: until } : b), null, 2) + '\n');
        return replyTo(this.node.keys, env, { type: 'rental.extend', body: { until: new Date(until).toISOString() } });
      },
      // штраф: арендатор забирает документ органа, чтобы проверить его сам
      'rental.fine': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id), f = this.dealFile(id);
        if (!d || d.agreement.offer.roles.renter !== env.from || !f?.fine) throw new AccordError('not_found', 'штрафа по этой аренде нет');
        return replyTo(this.node.keys, env, { type: 'rental.fine', body: { presentation: presentDocument(f.fine, ['plate', 'at', 'amount', 'offense']) as unknown as Json } });
      },
      'rental.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.renter !== env.from) throw new AccordError('forbidden', 'это не ваша аренда');
        const d2 = this.dealFile(id);
        return replyTo(this.node.keys, env, { type: 'rental.act', body: { pending: (d2?.pending ?? null) as unknown as Json, handover: (d2?.handover ?? null) as unknown as Json } });
      },
    };
  }
  /** Принять: встреча под акт возврата, хеш акта, суммы скрыто (открытия — обеим сторонам), подтверждение арендатора. */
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
   * Штраф после возврата — в срок претензии: документ органа (номер, время нарушения, сумма) у нас, в сеть — его отпечаток.
   * Арендатор проверяет документ сам и признаёт (fine_settled) или спорит.
   */
  async claimFine(id: HashId, fine: HeldDocument) {
    const f = this.dealFile(id);
    if (!f?.ret) throw new Error('транспорт ещё не возвращён');
    this.saveDeal(id, { ...f, fine });
    return this.node.fact(id, 'fine', { about: documentDigest(fine.document) });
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

// ---------- парк на диске и служба ----------

/** Единица парка на диске: <data>/units/<номер>.json (ключ единицы — секрет арендодателя, права 0600). */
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
  writeFileSync(join(dir, 'units', `${u.plate.replace(/[^\p{L}\p{N}_-]+/gu, '_')}.json`), JSON.stringify({ ...rest, seed_hex: toHex(keys.secretKey) }, null, 2) + '\n', { mode: 0o600 });
}

// bun examples/rental/owner-service.ts --data data/rent1 --port 7430 --chain <did сети>=<url> --chain-id <имя> --accreditor <did>=<url> [--day-ms N]
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, 'day-ms': { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('нужны --chain <did сети>=<url>, --chain-id, --accreditor <did>=<url>'); process.exit(2); }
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
  node.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'факт «' + String((e.change.fact as { event?: string } | null)?.event) + '»' : e.kind}`));
  console.log(`арендодатель ${node.did}: в парке ${owner.units.size}, принимает брони на http://${s.hostname}:${s.port}`);
}
