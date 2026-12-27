// Пример узла хозяина гостиницы (ADR 0077, профиль stay/v0): категории номеров, котировка на даты с полной ценой и
// правилами отмены, проверка паспорта гостя (только поля по закону), согласие только по плану профиля с арбитром по
// жребию, залог хозяина и гарантия платы арбитру, заселение и выезд — сдача на месте (ADR 0076), цифровой ключ —
// документ у гостя, замок, который его проверяет. Хозяин ничего не списывает сам: всё решает план в сети.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyCredentialBundle, verifyDocumentPresentation, replyTo, presentDocument, draftDocument, signDocument, selectDisclosures, MT_DOCUMENT_FETCH, MT_DOCUMENTS,
  type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink, type HeldDocument } from 'accord-core';
import { documentRevokeBody, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, KEY_TYPE, MAX_NIGHTS, DEFAULT_FEE_CAP, stayPlan, stayLines, payoutsOf, samePlan, priceOk, tiersOk, checkStayArbiter, actHash,
  type Act, type BundleT, type Money, type Geo, type Tier, type StayTiming, type PricePart, type HostQuoteTerms, type StayPayment } from './profile.ts';

/** Категория номера: сколько таких номеров, цена ночи; налоги и сборы — доля от цены ночей (в котировке строками). */
export interface RoomType { code: string; property: string; title: string; capacity: number; beds: number; area_m2: number; night: Money; count: number; location: Geo }
export interface HostOptions {
  chains: Did[];
  /** Доверенные аккредиторы — паспорта гостей и арбитры (живой список). */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Длина ночи (в тестах — секунды), окно заезда (конец дня заезда), срок претензии, льгота выезда. */
  night_ms: number; checkin_window_ms: number; claim_ms: number; grace_ms: number;
  /** Правила отмены: за сколько до заезда какая доля возвращается (от раннего к позднему). */
  cancel: { before_ms: number; refund_bp: number }[];
  /** Налоги и сборы: доля от цены ночей, базисные пункты. */
  taxes?: { name: string; bp: number }[];
  /** Залог гостя — в ночах (больше одной), залог хозяина — в ночах (не меньше одной). */
  deposit_nights?: number; bond_nights?: number;
  /** Поля паспорта гостя, которые требует закон. */
  requires?: string[];
  /** Документ о собственности по месту (частник без лицензии). */
  titles?: Record<string, HeldDocument>;
  /** Продавать сверх свободных номеров (для проверки отказа в размещении). */
  overbook?: boolean;
  log?: (s: string) => void;
}

interface DealFile { room_type: string; guest: Did; from: number; to: number; room?: string; pending?: Act; checkin?: Act; checkout?: Act; key?: string }

export class Host {
  readonly rooms = new Map<string, RoomType>();
  private readonly revoked = new Set<string>();
  constructor(readonly node: Node, readonly opts: HostOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'stay'); }
  private file(id: string) { return join(this.dDir, `${id.replace(':', '-')}.json`); }
  deal(id: string): DealFile | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as DealFile : null; }
  private save(id: string, d: DealFile) { writeFileSync(this.file(id), JSON.stringify(d, null, 2) + '\n'); }
  private update(id: string, f: (d: DealFile) => DealFile) { const d = this.deal(id); if (d) this.save(id, f(d)); }
  private get busyFile() { return join(this.dDir, 'busy.json'); }
  private busy(): { room_type: string; from: number; to: number; quote: string }[] { return existsSync(this.busyFile) ? JSON.parse(readFileSync(this.busyFile, 'utf8')) : []; }
  private setBusy(b: ReturnType<Host['busy']>) { writeFileSync(this.busyFile, JSON.stringify(b, null, 2) + '\n'); }
  private freeCount(code: string, from: number, to: number) {
    const rt = this.rooms.get(code)!;
    return rt.count - this.busy().filter(b => b.room_type === code && b.from < to && from < b.to).length;
  }
  addRoom(r: RoomType) { this.rooms.set(r.code, r); }

  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у хозяина нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', 'lodging_license', 'human']) };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { room?: unknown; checkin?: unknown; nights?: unknown; guests?: unknown };
        const rt = typeof b.room === 'string' ? this.rooms.get(b.room) : undefined;
        if (!rt) throw new AccordError('not_found', 'такой категории номеров нет');
        const nights = Number(b.nights), guests = Number(b.guests ?? 1), checkin = Date.parse(String(b.checkin));
        if (!Number.isSafeInteger(nights) || nights < 1 || nights > MAX_NIGHTS) throw new AccordError('bad_request', `nights 1..${MAX_NIGHTS}`);
        if (!Number.isSafeInteger(guests) || guests < 1 || guests > rt.capacity) throw new AccordError('bad_request', `в номере до ${rt.capacity} гостей`);
        const now = Date.now();
        if (!Number.isFinite(checkin) || checkin < now) throw new AccordError('bad_request', 'checkin — время заезда в будущем');
        const to = checkin + nights * this.opts.night_ms;
        if (!this.opts.overbook && this.freeCount(rt.code, checkin, to) <= 0) throw new AccordError('conflict', 'на эти даты мест нет');
        const n = rt.night.amount, cur = rt.night.currency;
        const taxes = (this.opts.taxes ?? []).map(x => ({ name: x.name, amount: { amount: Math.floor(n * nights * x.bp / 10_000), currency: cur } })).filter(x => x.amount.amount > 0);
        const total = n * nights + taxes.reduce((s, x) => s + x.amount.amount, 0);
        const price: PricePart = { night: rt.night, nights, taxes, total: { amount: total, currency: cur },
          deposit: { amount: n * (this.opts.deposit_nights ?? 2), currency: cur }, bond: { amount: n * (this.opts.bond_nights ?? 1), currency: cur } };
        if (!priceOk(price)) throw new AccordError('internal', 'цена не сходится');
        const ci = checkin - now;
        const timing: StayTiming = { checkin_ms: ci, noshow_ms: ci + this.opts.checkin_window_ms, checkout_ms: ci + nights * this.opts.night_ms, claim_ms: this.opts.claim_ms, grace_ms: this.opts.grace_ms };
        // ступени, срок которых уже прошёл, в котировку не идут
        const cancel: Tier[] = this.opts.cancel.map(c => ({ until_ms: ci - c.before_ms, refund_bp: c.refund_bp })).filter(c => c.until_ms > 0);
        if (!tiersOk(cancel, timing) || stayLines(total, cancel).some(l => l.amount <= 0)) throw new AccordError('internal', 'правила отмены не сходятся');
        const title = this.opts.titles?.[rt.property];
        const terms: HostQuoteTerms = { property: rt.property, room: rt.code, room_type: rt.title, checkin: new Date(checkin).toISOString(), nights, guests,
          price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json, cancel, timing,
          credential: this.passport(), ...(title ? { title: presentDocument(title, ['property', 'kind', 'description']) as unknown as Json } : {}),
          requires: { fields: this.opts.requires ?? ['human'] },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('host') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в брони только хозяин');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,guest,host') throw new AccordError('forbidden', 'роли guest, host и arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as HostQuoteTerms, t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as StayPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        try { checkStayArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (!samePlan(p.plan, stayPlan(qt.timing, qt.cancel, stayLines(price.total.amount, qt.cancel)))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.host !== qt.deal_key || JSON.stringify(p.pay_to?.host) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter || !p.pay_to?.guest) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
        // регистрация по закону: паспорт гостя — только требуемые поля, запечатан для нас; на месте паспорт не нужен
        if (!this.opts.trust) throw new AccordError('forbidden', 'нечем проверить паспорт гостя');
        const cred = await unseal(t.guest_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        const v = verifyCredentialBundle(cred, offer.roles.guest!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `паспорт гостя: ${v.errors.join('; ')}`);
        for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `паспорт: по закону нужно поле ${f}`);
        const from = Date.parse(qt.checkin), to = from + qt.nights * this.opts.night_ms;
        if (!this.opts.overbook && this.freeCount(qt.room, from, to) <= 0) throw new AccordError('conflict', 'на эти даты мест уже нет');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!, qt = q.terms as unknown as HostQuoteTerms;
        const from = Date.parse(qt.checkin);
        this.setBusy([...this.busy(), { room_type: qt.room, from, to: from + qt.nights * this.opts.night_ms, quote: q.id }]);
      },
      escrow: async (e: DealEvent) => {
        const dl = this.node.deals().deal(e.escrow as HashId);
        if (!dl) return;
        const offer = dl.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as StayPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as HostQuoteTerms;
        if (e.kind === 'closed' || (e.kind === 'fact' && ['cancel', 'walked', 'checked_out'].includes(String((e.change.fact as { event?: string } | null)?.event)))) this.setBusy(this.busy().filter(b => b.quote !== q.id));
        if (e.kind !== 'line' || e.line?.payout !== 0 || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        if (this.deal(e.escrow)) return;
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        const lines = stayLines(price.total.amount, qt.cancel);
        if (e.line.opening.cap !== lines[0]!.amount) { this.opts.log?.(`бронь ${e.escrow}: строка не на ту сумму — не принимаем`); return; }
        const from = Date.parse(qt.checkin);
        this.save(e.escrow, { room_type: qt.room, guest: offer.roles.guest!, from, to: from + qt.nights * this.opts.night_ms });
        // залог хозяина (мест нет — гостю) и гарантия платы арбитру
        const P = payoutsOf(lines.length);
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'host', p.currency, [{ payout: P.bond, cap: price.bond.amount, to: p.pay_to.guest! }, { payout: P.arbiter, cap: fee, to: p.pay_to.arbiter! }])
          .catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `бронь ${e.escrow}: залог хозяина и гарантия арбитру внесены` : `залог не внесён: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Залог хозяина внесён — бронь принята. */
  booked(id: HashId): boolean { return !!this.deal(id); }

  /** Акт заселения: номер, категория, фото состояния. Гость смотрит его и подтверждает встречу под этот акт. */
  checkinAct(id: HashId, o: { room: string; photos: string[]; room_type?: string }): Act {
    const d = this.deal(id);
    if (!d) throw new Error('бронь не оплачена');
    const act: Act = { kind: 'checkin', room: o.room, room_type: o.room_type ?? this.rooms.get(d.room_type)!.title, photos: o.photos, at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Заселить: встреча с гостем под акт (ADR 0076), затем цифровой ключ — документ у гостя. */
  async checkIn(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'guest', role: 'host', about: actHash(act) });
    const r = await this.node.fact(id, 'checked_in', { about: actHash(act), cosign: cosign as unknown as Json }, 'host');
    if (!r.ok) return r;
    const d = this.deal(id)!;
    const access = await seal({ room: act.room, code: crypto.randomUUID() } as unknown as Json, [d.guest]);
    const { document, disclosures } = draftDocument({ type: KEY_TYPE, holder: d.guest, fields: { booking: id, room: act.room, from: new Date(d.from).toISOString(), until: new Date(d.to + this.opts.grace_ms).toISOString(), access: access as unknown as Json }, ttlMs: d.to + this.opts.grace_ms - Date.now() + 60_000, decoys: 2 });
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [this.passport()] };
    writeFileSync(join(this.dDir, `key-${id.replace(':', '-')}.json`), JSON.stringify(held));
    const { pending: _p, ...rest } = d;
    this.save(id, { ...rest, room: act.room, checkin: act, key: held.document.id });
    return r;
  }
  /** Мест нет: признать до заселения — гостю всё назад и залог хозяина. */
  walk(id: HashId, reason: string) { return this.node.fact(id, 'walked', { reason }, 'host'); }
  /** Акт выезда: номер, фото состояния. */
  checkoutAct(id: HashId, o: { photos: string[] }): Act {
    const d = this.deal(id);
    if (!d?.checkin || !d.room) throw new Error('гость не заселялся');
    const act: Act = { kind: 'checkout', room: d.room, photos: o.photos, at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Выезд: встреча под акт выезда, ключ отозван в сети и в замке. */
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
      this.opts.log?.(rv.ok ? `бронь ${id}: ключ отозван` : `отзыв ключа: ${rv.error}`);
    }
    return r;
  }
  /** Спор — к арбитру (ущерб после выезда, гость не выехал). */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }, 'host'); }

  /**
   * Замок номера: ключ предъявлен с устройства гостя (holder — ключ предъявителя), подписан нами, на этот номер, не
   * отозван и в сроке. Иначе — закрыто.
   */
  door(room: string, presentation: unknown, from: Did, now = Date.now()): { open: true } | { open: false; reason: string } {
    if (!this.opts.trust) return { open: false, reason: 'нет доверия' };
    const v = verifyDocumentPresentation(presentation, from, this.opts.trust.view);
    if (!v.ok) return { open: false, reason: v.errors.join('; ') };
    if (v.document.type !== KEY_TYPE || !v.signers.some(s => s.did === this.did)) return { open: false, reason: 'не наш ключ' };
    if (this.revoked.has(v.document.id)) return { open: false, reason: 'ключ отозван' };
    if (v.fields.room !== room) return { open: false, reason: 'ключ от другого номера' };
    if (now < Date.parse(String(v.fields.from)) - this.opts.checkin_window_ms || now > Date.parse(String(v.fields.until))) return { open: false, reason: 'ключ не в сроке' };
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
      // гость этой брони забирает акт, который ему предстоит подтвердить встречей
      'stay.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const dl = this.node.deals().deal(id);
        if (!dl || dl.agreement.offer.roles.guest !== env.from) throw new AccordError('forbidden', 'это не ваша бронь');
        const d = this.deal(id);
        return replyTo(this.node.keys, env, { type: 'stay.act', body: { pending: (d?.pending ?? null) as unknown as Json, checkin: (d?.checkin ?? null) as unknown as Json } });
      },
      // цифровые ключи гостя — запечатаны для него
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.keys(env.from) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}

/** Опубликовать места и категории номеров в каталоге индексатора (схема stay). */
export async function publishRooms(h: Host, indexer: Did, props: { property: string; name: string; kind: 'hotel' | 'guesthouse' | 'apartment' | 'room'; location: Geo; amenities?: string[] }[]) {
  for (const p of props) await h.node.publish(indexer, 'stay', 'stay.property', { ...p, ...(p.amenities ? { amenities: p.amenities.join(', ') } : {}) } as unknown as Json);
  for (const r of h.rooms.values()) await h.node.publish(indexer, 'stay', 'stay.room', {
    code: r.code, property: r.property, title: r.title, capacity: r.capacity, beds: r.beds, area_m2: r.area_m2, price_from: r.night, location: r.location,
  } as unknown as Json);
}
