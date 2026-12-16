// Пример: гид или турбюро (профиль tours/v0, ADR 0088). Туры — в каталоге индексатора; на каждый тур — группа сети
// с порогом. Турист платит в свою сделку; гид, увидев оплату (сумма как в котировке), допускает сделку в группу. В
// момент решения сеть считает допущенные оплаты: набралось — тур состоится, деньги гиду по явке каждого (встреча по
// ближнему каналу); не набралось — всем всё назад само. Мест не больше max: группа полная — котировок нет.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError, offerId, unseal, verifyCredentialBundle, TrustFeed, type Credential, type Disclosure, type Did, type Json, type HashId, type ProximityLink } from 'aox-core';
import { Party, type DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, tourPlan, tourLines, rentTotal, ownGear, samePlan, type RentItem, type Trip, type Money, type TourQuoteTerms, type TourPayment } from './profile.ts';

export interface TripSpec { code: string; title: string; place: string; starts_in_ms: number; duration_ms: number; decide_before_ms: number; price: Money; no_show?: number; min: number; max: number;
  requires?: string[]; gear?: string[]; rent?: RentItem[] }
/** trust — чем проверять паспорт туриста (нужно, если у тура есть requires). */
export interface GuideOptions { chains: Did[]; trust?: TrustFeed; quote_ttl_ms?: number; log?: (s: string) => void }
interface TripState { trip: Trip; group: string; joined: Set<string>; outcome: 'reached' | 'failed' | null }

export class Guide {
  readonly trips = new Map<string, TripState>();
  private holds = new Map<string, { code: string; until: number }>();
  private joining = new Set<string>();
  /** Прокат, обещанный по принятым сделкам: сделка → тур и вещи (до закрытия сделки). */
  private rented = new Map<string, { code: string; items: string[] }>();
  /** Сколько штук каждой вещи выдать на туре (по сделкам, которые не закрыты). */
  rentals(code: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.rented.values()) if (r.code === code) for (const i of r.items) out[i] = (out[i] ?? 0) + 1;
    return out;
  }
  /** Проверенные строки оплаты по сделке: допускаем, когда пришли все. */
  private paidLines = new Map<string, Set<number>>();
  private outcomeListeners = new Set<(code: string, outcome: 'reached' | 'failed', count: number) => void>();
  /**
   * Туры (с группой и итогом) и обещанный прокат — в файле узла: после перезапуска гид их помнит. Кто допущен в
   * группу, заново узнаётся из снимка сделок сети (повтор событий).
   */
  constructor(readonly node: Node, readonly opts: GuideOptions) {
    if (!existsSync(this.stateFile)) return;
    const s = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { trips: Record<string, Omit<TripState, 'joined'>>; rented: Record<string, { code: string; items: string[] }> };
    for (const [code, t] of Object.entries(s.trips)) this.trips.set(code, { ...t, joined: new Set() });
    for (const [id, r] of Object.entries(s.rented)) this.rented.set(id, r);
  }
  private get stateFile() { return join(this.node.dir, 'tours.json'); }
  private save() {
    const trips = Object.fromEntries([...this.trips].map(([c, t]) => [c, { trip: t.trip, group: t.group, outcome: t.outcome }]));
    writeFileSync(this.stateFile, JSON.stringify({ trips, rented: Object.fromEntries(this.rented) }, null, 2) + '\n');
  }
  get did(): Did { return this.node.did; }

  /** Новый тур: группа сети с порогом и моментом решения; в каталог — если указан индексатор. */
  async addTrip(s: TripSpec, indexer?: Did): Promise<Trip> {
    const now = Date.now();
    const trip: Trip = { code: s.code, title: s.title, place: s.place, starts_at: now + s.starts_in_ms, ends_at: now + s.starts_in_ms + s.duration_ms,
      decide_at: now + s.starts_in_ms - s.decide_before_ms, price: s.price, no_show: s.no_show ?? 0, min: s.min, max: s.max, requires: s.requires ?? [], gear: s.gear ?? [], rent: s.rent ?? [] };
    for (const r of trip.rent) if (!trip.gear.includes(r.item) || !Number.isSafeInteger(r.price) || r.price < 0 || !Number.isSafeInteger(r.stock) || r.stock < 1) throw new Error(`прокат ${r.item}: вещь из списка, цена ≥ 0, штук ≥ 1`);
    if (!Number.isSafeInteger(trip.no_show) || trip.no_show < 0 || trip.no_show >= trip.price.amount) throw new Error('неустойка — меньше цены');
    if (trip.decide_at <= now) throw new Error('решение должно быть позже, чем сейчас');
    const r = await this.node.party!.openGroup(`trip:${s.code}`, { min: s.min, max: s.max, decide_at: trip.decide_at });
    if (!r.ok) throw new Error(`группа не открыта: ${r.error}`);
    this.trips.set(s.code, { trip, group: r.group, joined: new Set(), outcome: null });
    this.save();
    if (indexer) await this.node.publish(indexer, 'tours', 'tour.trip', { code: trip.code, title: trip.title, place: trip.place,
      starts_at: new Date(trip.starts_at).toISOString(), duration_min: Math.max(1, Math.round(s.duration_ms / 60_000)), price: trip.price, no_show: { amount: trip.no_show, currency: trip.price.currency }, min: trip.min, max: trip.max,
      ...(trip.requires.length ? { requires: trip.requires } : {}), ...(trip.gear.length ? { gear: trip.gear } : {}),
      ...(trip.rent.length ? { rent: trip.rent.map(r => ({ item: r.item, price: { amount: r.price, currency: trip.price.currency }, stock: r.stock })) } : {}) } as unknown as Json);
    return trip;
  }
  /** Карточка гида — в каталог индексатора (схема tours). */
  publishCard(indexer: Did, card: { name: string; description?: string }) { return this.node.publish(indexer, 'tours', 'tour.guide', card as unknown as Json); }
  /** Итог группы тура (из сети, в момент решения). */
  onOutcome(fn: (code: string, outcome: 'reached' | 'failed', count: number) => void) { this.outcomeListeners.add(fn); return () => this.outcomeListeners.delete(fn); }
  private held(code: string) { const now = Date.now(); let n = 0; for (const [k, h] of this.holds) { if (h.until <= now) this.holds.delete(k); else if (h.code === code) n++; } return n; }
  /** Сделки тура (по нашей котировке). */
  private dealsOf(code: string): HashId[] {
    return this.node.deals().deals().filter(d => d.agreement.offer.quotes.some(q => q.issuer === this.did && (q.terms as unknown as TourQuoteTerms).trip?.code === code)).map(d => d.id);
  }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const code = String((req.body as { trip?: unknown } | null)?.trip ?? '');
        const t = this.trips.get(code);
        if (!t) throw new AoxError('not_found', 'такого тура нет');
        if (t.outcome !== null || t.trip.decide_at <= Date.now()) throw new AoxError('conflict', 'запись на тур закрыта');
        if (t.joined.size + this.held(code) >= t.trip.max) throw new AoxError('sold_out', 'мест в группе нет');
        this.holds.set(req.id, { code, until: Date.now() + ttl });
        const terms: TourQuoteTerms = { trip: t.trip, group: t.group, hold: req.id, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('guide')) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'guide,tourist') throw new AoxError('forbidden', 'в туре роли tourist и guide');
        const t = q.terms as unknown as TourQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as TourPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть');
        if (p.currency !== t.trip.price.currency) throw new AoxError('forbidden', 'оплата — в валюте тура');
        if (!samePlan(p.plan, tourPlan({ group: t.group, end_at: t.trip.ends_at, no_show: t.trip.no_show > 0 }))) throw new AoxError('forbidden', `план оплаты не по профилю ${PROFILE}`);
        if (p.keys?.guide !== t.deal_key) throw new AoxError('forbidden', 'ключ гида — из нашей котировки');
        const ot = offer.terms as Record<string, Json>;
        // прокат: вещи из нашего списка, штук ещё хватает; остальное снаряжение турист подтвердил, что возьмёт своё
        const rent = (ot.rent ?? []) as string[];
        if (!Array.isArray(rent) || rentTotal(t.trip, rent) === null) throw new AoxError('forbidden', 'такого проката в туре нет');
        const now = this.rentals(t.trip.code);
        for (const i of rent) if ((now[i] ?? 0) >= t.trip.rent.find(x => x.item === i)!.stock) throw new AoxError('sold_out', `напрокат «${i}» больше нет`);
        if (!samePlan(ot.gear_ack ?? [], ownGear(t.trip, rent))) throw new AoxError('forbidden', 'турист не подтвердил список снаряжения');
        // утверждения паспорта: раскрыты нам и все true
        if (t.trip.requires.length) {
          if (!this.opts.trust) throw new AoxError('forbidden', 'нечем проверить паспорт туриста');
          const cred = await unseal(ot.tourist_credential as never, this.node.keys).catch(() => null) as unknown as { credential: Credential; disclosures: Disclosure[] } | null;
          const v = verifyCredentialBundle(cred, offer.roles.tourist!, this.opts.trust.view);
          if (!v.ok) throw new AoxError('forbidden', `паспорт туриста: ${v.errors.join('; ')}`);
          for (const f of t.trip.requires) if (v.claims[f] !== true) throw new AoxError('forbidden', `тур требует ${f}`);
        }
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did);
        const rent = ((a.offer.terms as Record<string, Json>).rent ?? []) as string[];
        if (q && rent.length) { this.rented.set(offerId(a.offer), { code: (q.terms as unknown as TourQuoteTerms).trip.code, items: rent }); this.save(); }
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as TourQuoteTerms, st = this.trips.get(qt.trip.code);
        if (!st) return;
        if (e.kind === 'joined') { st.joined.add(e.escrow); this.holds.delete(qt.hold); return; }
        if (e.kind === 'group') {
          if (st.outcome === null) { st.outcome = e.change.outcome as 'reached' | 'failed'; this.save(); for (const fn of this.outcomeListeners) fn(qt.trip.code, st.outcome, Number(e.change.count)); }
          return;
        }
        if (e.kind === 'closed') { st.joined.delete(e.escrow); if ((e.change.closure as { refunded?: boolean } | null)?.refunded && this.rented.delete(e.escrow)) this.save(); return; }
        const caps = tourLines(qt.trip, ((d!.agreement.offer.terms as Record<string, Json>).rent ?? []) as string[]);
        if (e.kind !== 'line' || !e.line || e.line.payout >= caps.length || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const op = e.line.opening;
        if (op.currency !== qt.trip.price.currency || op.cap !== caps[e.line.payout]) { this.opts.log?.(`оплата по ${e.escrow} не та — в группу не допускаем`); return; }
        const seen = this.paidLines.get(e.escrow) ?? new Set<number>();
        seen.add(e.line.payout); this.paidLines.set(e.escrow, seen);
        if (seen.size < caps.length) return;
        // повтор события (снимок после подключения): уже допущена или допускается — второй раз не просим
        if (st.joined.has(e.escrow) || this.joining.has(e.escrow)) return;
        this.joining.add(e.escrow);
        try {
          const r = await this.node.party!.joinGroup(st.group, e.escrow);
          if (r.ok || /уже в группе/.test(r.error ?? '')) st.joined.add(e.escrow);
          this.opts.log?.(r.ok ? `${qt.trip.code}: место ${st.joined.size} из ${qt.trip.max}` : `${e.escrow} не допущена: ${r.error}`);
        } finally { this.joining.delete(e.escrow); this.holds.delete(qt.hold); }
      },
      replay: true,
    };
  }

  /** Встреча с туристом на месте сбора (ближний канал, ADR 0026): «пришёл» — его оплата уходит гиду. */
  async checkIn(id: HashId, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'tourist', role: 'guide' });
    return this.node.fact(id, 'checked_in', { cosign: cosign as unknown as Json });
  }
  /**
   * Не взять туриста на месте: нет своего снаряжения из списка (то, что он подтвердил, что возьмёт). Для денег — как
   * неявка, но сразу: неустойка гиду, остальное назад. Только после набора группы и до встречи.
   */
  async turnAway(id: HashId, missing: string[]) {
    const d = this.node.deals().deal(id);
    const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
    if (!d || !q) throw new Error('нет такой сделки');
    const qt = q.terms as unknown as TourQuoteTerms;
    if (this.trips.get(qt.trip.code)?.outcome !== 'reached') throw new Error('группа ещё не набралась');
    const own = ((d.agreement.offer.terms as Record<string, Json>).gear_ack ?? []) as string[];
    if (!missing.length || missing.some(m => !own.includes(m))) throw new Error('не взять можно только за своё снаряжение из списка');
    return this.node.fact(id, 'turned_away', { missing: missing as Json[] }, 'guide');
  }
  /** Отменить тур: по каждой сделке — «отменено», всем, кто ещё не встретился с гидом, всё назад. */
  async cancelTrip(code: string) {
    const ids = this.dealsOf(code);
    for (const id of ids) await this.node.fact(id, 'cancelled', {}, 'guide').catch(() => null);
    return ids.length;
  }
}
export const groupOf = (owner: Did, code: string) => Party.groupId(owner, `trip:${code}`);
