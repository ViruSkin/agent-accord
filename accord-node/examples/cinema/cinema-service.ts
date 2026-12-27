// Пример: кинотеатр (профиль tickets/v0, ADR 0016). Сеансы — в каталоге индексатора, свободные места — в котировке.
// Правила — у организатора на каждый сеанс: передаваемые билеты (на компанию) или именные, лимит на человека по якорю
// паспорта, когда деньги уходят кинотеатру, возврат в кассу. Билет — документ у владельца на одноразовый ключ;
// передаваемый регистрируется в сети. На входе — турникет вызывает телефон по ближнему каналу: доказательство владения на этот вызов (ADR 0027).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, offerId, seal, unseal, draftDocument, signDocument, verifyCredentialBundle, selectDisclosures, replyTo, holdingTag, documentDigest, requestEntry, type ProximityLink,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type TrustView, type HeldDocument, type MessageHandler, type PresentationBody, type Document } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, TICKET_TYPE, ticketsPlan, samePlan, type TicketRules, type TicketsQuoteTerms, type TicketsPayment, type PricePart, type Money } from './profile.ts';

export interface CinemaFile {
  organization_claims: Record<string, Json>; disclose: string[];
  card: { name: string; address: string; geo: { lat_e6: number; lon_e6: number }; description?: string };
  halls: { id: string; name: string; rows: number; seats: number }[];
  films: { code: string; title: string; duration_min: number; age?: string }[];
  /** Сеансы: начало — через столько минут от запуска (пример); правила — у каждого сеанса свои. */
  sessions: { id: string; film: string; hall: string; starts_in_min: number; price: Money;
    rules: { transfers: number; per_person: number; settle: TicketRules['settle']; return_before_min: number; return_fee_pct: number } }[];
}
export interface CinemaOptions {
  chains: Did[];
  /** Картина доверия и реестры, чьи паспорта с якорем принимаем (лимит на человека). */
  view: TrustView; idRegistries: Did[];
  minute_ms?: number; log?: (s: string) => void;
}
interface Session { id: string; title: string; hall: { id: string; name: string; rows: number; seats: number }; starts_at: number; duration_min: number; price: Money; rules: TicketRules }
interface Sold { [session: string]: { [seat: string]: { deal: string; anchor: string } } }
interface Issued { [deal: string]: { buyer: Did; session: string; docs: HeldDocument[]; voided?: boolean } }

export class Cinema {
  readonly sessions = new Map<string, Session>();
  private holds = new Map<string, { session: string; seats: string[]; anchor: string; until: number }>();
  constructor(readonly node: Node, readonly data: CinemaFile, readonly opts: CinemaOptions, start = Date.now()) {
    const m = opts.minute_ms ?? 60_000;
    for (const s of data.sessions) {
      const film = data.films.find(f => f.code === s.film)!, hall = data.halls.find(h => h.id === s.hall)!;
      this.sessions.set(s.id, { id: s.id, title: film.title, hall, starts_at: start + s.starts_in_min * m, duration_min: film.duration_min, price: s.price,
        rules: { transfers: s.rules.transfers, per_person: s.rules.per_person, settle: s.rules.settle, return_before_ms: s.rules.return_before_min * m, return_fee_pct: s.rules.return_fee_pct } });
    }
  }
  get did(): Did { return this.node.did; }

  /** Добавить сеанс (начало — через starts_in_min от сейчас) и опубликовать его, если указан индексатор. */
  async addSession(s: CinemaFile['sessions'][number], indexer?: Did) {
    const m = this.opts.minute_ms ?? 60_000;
    const film = this.data.films.find(f => f.code === s.film)!, hall = this.data.halls.find(h => h.id === s.hall)!;
    this.sessions.set(s.id, { id: s.id, title: film.title, hall, starts_at: Date.now() + s.starts_in_min * m, duration_min: film.duration_min, price: s.price,
      rules: { transfers: s.rules.transfers, per_person: s.rules.per_person, settle: s.rules.settle, return_before_ms: s.rules.return_before_min * m, return_fee_pct: s.rules.return_fee_pct } });
    if (indexer) await this.publishSession(indexer, s.id);
  }
  private async publishSession(indexer: Did, id: string) {
    const s = this.sessions.get(id)!;
    const wait = this.node.watching(indexer);          // подписаны на квитанции — дождёмся, что сеанс виден в поиске
    const rec = await this.node.publish(indexer, 'events', 'event.session', {
      code: s.id, title: s.title, kind: 'cinema', venue: this.data.card.name, hall: s.hall.name, starts_at: new Date(s.starts_at).toISOString(), duration_min: s.duration_min,
      price: s.price, ticket: s.rules.transfers > 0 ? 'transferable' : 'named', geo: this.data.card.geo } as unknown as Json);
    if (wait) await this.node.indexedBy(indexer, rec);
  }
  private f(n: string) { return join(this.node.dir, n); }
  private read<T>(n: string, d: T): T { return existsSync(this.f(n)) ? JSON.parse(readFileSync(this.f(n), 'utf8')) as T : d; }
  private sold(): Sold { return this.read<Sold>('sold.json', {}); }
  private issued(): Issued { return this.read<Issued>('tickets-issued.json', {}); }
  private save(n: string, v: unknown) { writeFileSync(this.f(n), JSON.stringify(v)); }
  /** Занятые места сеанса: проданные и в резерве котировок. */
  taken(session: string): Set<string> {
    const now = Date.now(), out = new Set(Object.keys(this.sold()[session] ?? {}));
    for (const h of this.holds.values()) if (h.session === session && h.until > now) h.seats.forEach(s => out.add(s));
    return out;
  }
  /** Сколько билетов на сеанс уже у этого человека (по якорю): проданные и в резерве. */
  private perAnchor(session: string, anchor: string) {
    const now = Date.now();
    return Object.values(this.sold()[session] ?? {}).filter(x => x.anchor === anchor).length
      + [...this.holds.values()].filter(h => h.session === session && h.anchor === anchor && h.until > now).reduce((n, h) => n + h.seats.length, 0);
  }

  /** Карточка кинотеатра и сеансы — в каталог индексатора (схема events). */
  async publish(indexer: Did) {
    await this.node.publish(indexer, 'events', 'event.venue', { name: this.data.card.name, address: this.data.card.address, geo: this.data.card.geo, kind: 'cinema' } as unknown as Json);
    for (const id of this.sessions.keys()) await this.publishSession(indexer, id);
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { session?: unknown; seats?: unknown; count?: unknown; holders?: unknown; person?: unknown };
        const s = this.sessions.get(String(b.session));
        if (!s) throw new AccordError('not_found', 'такого сеанса нет');
        if (s.starts_at <= Date.now()) throw new AccordError('conflict', 'сеанс уже начался');
        const holders = Array.isArray(b.holders) ? b.holders as Did[] : [];
        // кто покупает — человек с паспортом реестра, которому мы доверяем: лимит считается по якорю, а не по аккаунту
        const p = verifyCredentialBundle(b.person, req.from, this.opts.view);
        if (!p.ok) throw new AccordError('forbidden', `паспорт покупателя: ${p.errors.join('; ')}`);
        if (!this.opts.idRegistries.includes(p.credential.issuer) || p.claims.human !== true || typeof p.claims.anchor !== 'string') throw new AccordError('forbidden', 'нужен паспорт человека с якорем из реестра, которому мы доверяем');
        const anchor = p.claims.anchor;
        const taken = this.taken(s.id);
        let seats = Array.isArray(b.seats) ? (b.seats as string[]).map(String) : [];
        if (!seats.length) {
          const n = Number(b.count);
          if (!Number.isSafeInteger(n) || n < 1) throw new AccordError('bad_request', '{ session, seats: ["ряд-место"] или count, holders: [ключ на каждый билет], person }');
          for (let r = Math.ceil(s.hall.rows / 2); seats.length < n && r <= s.hall.rows; r++) for (let c = 1; c <= s.hall.seats && seats.length < n; c++) if (!taken.has(`${r}-${c}`)) seats.push(`${r}-${c}`);
          if (seats.length < n) throw new AccordError('sold_out', 'столько свободных мест рядом нет');
        }
        if (seats.some(x => taken.has(x) || !/^\d+-\d+$/.test(x))) throw new AccordError('conflict', 'место занято или такого нет');
        if (holders.length !== seats.length || new Set(holders).size !== holders.length) throw new AccordError('bad_request', 'нужен отдельный ключ владельца на каждый билет');
        if (this.perAnchor(s.id, anchor) + seats.length > s.rules.per_person) throw new AccordError('limit', `на этот сеанс — не больше ${s.rules.per_person} билетов в одни руки`);
        const price: PricePart = { per_seat: s.price, total: { amount: s.price.amount * seats.length, currency: s.price.currency } };
        this.holds.set(req.id, { session: s.id, seats, anchor, until: Date.now() + 10 * 60_000 });
        const terms: TicketsQuoteTerms = {
          session: { id: s.id, title: s.title, venue: this.data.card.name, hall: s.hall.name, starts_at: new Date(s.starts_at).toISOString(), duration_min: s.duration_min },
          seats, holders, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json, rules: s.rules,
          plan: { issue_ms: 10 * 60_000, start_ms: Math.max(0, s.starts_at - Date.now()) }, hold: req.id, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('organizer')) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'buyer,organizer') throw new AccordError('forbidden', 'в покупке билетов роли buyer и organizer');
        const qt = q.terms as unknown as TicketsQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as TicketsPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть');
        if (!samePlan(p.plan, ticketsPlan({ ...qt.plan, settle: qt.rules.settle }))) throw new AccordError('forbidden', `план оплаты не по профилю ${PROFILE}`);
        if (p.keys?.organizer !== qt.deal_key) throw new AccordError('forbidden', 'ключ организатора — из нашей котировки');
        if (!this.holds.has(qt.hold)) throw new AccordError('expired', 'резерв мест истёк');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!, qt = q.terms as unknown as TicketsQuoteTerms;
        const h = this.holds.get(qt.hold);
        const sold = this.sold();
        for (const seat of qt.seats) (sold[qt.session.id] ??= {})[seat] = { deal: offerIdOf(a), anchor: h?.anchor ?? '' };
        this.save('sold.json', sold);
        this.holds.delete(qt.hold);
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as TicketsQuoteTerms;
        if (e.kind === 'line' && e.line?.payout === 0 && e.line.opening?.recipient.owner === this.node.payTo().owner) {
          const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
          if (e.line.opening.cap !== price.total.amount) { this.opts.log?.(`оплата по ${e.escrow} не та — билеты не выдаём`); return; }
          await this.issueTickets(e.escrow as HashId, offer.roles.buyer!, qt);
        }
        if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'return') await this.handleReturn(e.escrow as HashId, qt);
      },
    };
  }

  /** Выдать билеты: документ на каждое место, ключ владельца — из запроса; передаваемые — регистрируются в сети. */
  private async issueTickets(id: HashId, buyer: Did, qt: TicketsQuoteTerms) {
    const all = this.issued();
    if (all[id]) return;
    const s = this.sessions.get(qt.session.id)!;
    const c = this.node.credentialState()!;
    const signer: PresentationBody = { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', 'organization']) };
    const docs: HeldDocument[] = [];
    for (const [i, seat] of qt.seats.entries()) {
      const [row, place] = seat.split('-');
      const { document, disclosures } = draftDocument({ type: TICKET_TYPE, holder: qt.holders[i]!, transfers: s.rules.transfers, uses: { count: 1, interval_ms: 0 },
        ttlMs: Math.max(60_000, s.starts_at + s.duration_min * 60_000 - Date.now()),
        fields: { title: s.title, venue: this.data.card.name, hall: s.hall.name, row: Number(row), seat: Number(place), starts_at: new Date(s.starts_at).toISOString() } });
      const doc = signDocument(this.node.keys, document);
      if (doc.transfers > 0) { const r = await this.node.registerDocument(doc); if (!r.ok) { this.opts.log?.(`билет не зарегистрирован: ${r.error}`); return; } }
      docs.push({ document: doc, disclosures, signers: [signer] });
    }
    all[id] = { buyer, session: s.id, docs };
    this.save('tickets-issued.json', all);
    const r = await this.node.fact(id, 'issued', { tickets: docs.length });
    this.opts.log?.(r.ok ? `билеты по ${id} выданы: ${qt.seats.join(', ')}` : `«выдано» не принято: ${r.error}`);
  }

  /** Возврат в кассу по правилам сеанса: до срока, билеты не передавались и не использованы — аннулируем и подтверждаем. */
  private async handleReturn(id: HashId, qt: TicketsQuoteTerms) {
    const s = this.sessions.get(qt.session.id)!, all = this.issued(), it = all[id];
    const refuse = (reason: string) => this.node.fact(id, 'return_refused', { reason });
    if (!it || it.voided) return;
    if (s.rules.settle !== 'after_start') return refuse('по правилам сеанса деньги уже у кинотеатра — возврата через сделку нет');
    if (Date.now() > s.starts_at - s.rules.return_before_ms) return refuse('срок возврата прошёл');
    for (const h of it.docs) {
      if (h.document.transfers > 0 && (await this.node.documentHolding(h.document))?.hops) return refuse('билет уже передан другому — вернуть может только тот, у кого он сейчас');
      if ((await this.node.documentUseState(h.document)).used) return refuse('по билету уже прошли');
    }
    for (const h of it.docs) await this.node.useDocument(h.document);      // билеты аннулированы: по ним больше не пройти
    it.voided = true; this.save('tickets-issued.json', all);
    const sold = this.sold(); for (const seat of qt.seats) delete sold[s.id]?.[seat]; this.save('sold.json', sold);
    const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
    const fee = Math.round(price.total.amount * s.rules.return_fee_pct / 100);
    const offer = this.node.deals().deal(id)!.agreement.offer;
    return this.node.fact(id, 'return_accepted', {}, 'organizer', { fee: { value: fee, to: [offer.roles.buyer!, this.did] } });
  }

  /**
   * Контроль на входе: турникет вызывает телефон зрителя по ближнему каналу (ADR 0027). Телефон называет билет
   * подсказкой и подписывает доказательство владения на этот вызов — тем ключом, которым держит билет сейчас
   * (передаваемый — по сети). Билет гасится в сети: второй раз по нему не пройти.
   */
  async admit(link: ProximityLink): Promise<{ ok: true; ticket: Record<string, Json> } | { ok: false; error: string }> {
    const live = Object.values(this.issued()).filter(it => !it.voided).flatMap(it => it.docs);
    const tagOf = (d: Document) => d.transfers > 0 ? holdingTag(d) : documentDigest(d);
    const byTag = new Map(live.map(h => [tagOf(h.document), h] as const));
    let tag: HashId;
    try {
      ({ tag } = await requestEntry(link, { key: this.node.keys, tags: [...byTag.keys()], holderOf: async t => {
        const d = byTag.get(t)!.document;
        return d.transfers > 0 ? (await this.node.documentHolding(d))?.holder ?? null : d.holder;
      } }));
    } catch (e) { return { ok: false, error: (e as Error).message }; }
    const h = byTag.get(tag)!, doc = h.document, fields = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as Record<string, Json>;
    const r = await this.node.useDocument(doc);
    if (!r.ok) return { ok: false, error: r.error === 'документ уже погашен полностью' ? 'по этому билету уже прошли' : `не погашен: ${r.error}` };
    return { ok: true, ticket: fields };
  }

  /** Отменить сеанс: по каждой покупке — «отменено», деньги вернутся покупателям. */
  async cancelSession(session: string) {
    const ids = Object.entries(this.issued()).filter(([, x]) => x.session === session && !x.voided).map(([id]) => id as HashId);
    for (const id of ids) await this.node.fact(id, 'cancelled', { session });
    return ids.length;
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // покупатель забирает свои билеты: ответ запечатан для него
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: Object.values(this.issued()).filter(x => x.buyer === env.from && !x.voided).flatMap(x => x.docs) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}
const offerIdOf = (a: { offer: Parameters<typeof offerId>[0] }) => offerId(a.offer);

// bun examples/cinema/cinema-service.ts --data <папка> --port 7470 --chain <did>=<url> --chain-id <имя> --accreditor <did>=<url> --registry <did реестра> … [--file cinema.json]
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    accreditor: { type: 'string', multiple: true }, registry: { type: 'string', multiple: true }, file: { type: 'string' }, 'minute-ms': { type: 'string' }, indexer: { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length || !o.registry?.length) { console.error('нужны --chain <did>=<url>, --chain-id, --accreditor <did>=<url>, --registry <did>'); process.exit(2); }
  const node = await Node.open(o.data ?? 'data/cinema');
  const feed = new TrustFeed(node.keys, Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>, { verifiers: true });
  await feed.start();
  const data = JSON.parse(readFileSync(o.file ?? new URL('./cinema.json', import.meta.url).pathname, 'utf8')) as CinemaFile;
  const cinema = new Cinema(node, data, { chains: [o.chain.slice(0, o.chain.indexOf('=')) as Did], view: feed.view, idRegistries: o.registry as Did[],
    ...(o['minute-ms'] ? { minute_ms: Number(o['minute-ms']) } : {}), log: s => console.log(`${new Date().toISOString()}  ${s}`) });
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const s = startServer(node, Number(o.port ?? 7470), o.host ?? '127.0.0.1', { behavior: cinema.behavior(), extra: cinema.handlers() });
  // сеансы считаются от запуска — публикуем их сами при каждом старте (журнал пишет только эта служба)
  if (o.indexer) await cinema.publish(o.indexer as Did);
  console.log(`кинотеатр ${node.did} («${data.card.name}») продаёт билеты на http://${s.hostname}:${s.port}`);
}
