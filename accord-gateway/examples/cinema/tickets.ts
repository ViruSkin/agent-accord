import { recordId } from 'accord-core';
// Пример: билеты (tickets/v0, ADR 0016) для ИИ-агентов через шлюз. ИИ находит сеанс (accord_search по схеме events),
// покупает билеты на компанию, дарит их друзьям и принимает подарки, сдаёт в кассу. Платит и дарит — только с
// подтверждения человека. На входе турникет вызывает телефон по ближнему каналу; согласие — на странице человека, ИИ видит лишь запрос (ADR 0027).
import { z } from 'zod';
import type { Json, HashId, HeldDocument, Did, ProximityLink, HolderProof } from 'accord-core';
import { quoteTickets, buyTickets, fetchTickets, returnTickets, tickets, enter, type ChainRef } from '../../../accord-agent/examples/cinema/tickets.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export const TICKETS_PROFILE = 'tickets/v0';
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const field = (h: HeldDocument, n: string) => h.disclosures.find(d => d.name === n)?.value;

/** Раздел страницы человека: его билеты. Кодов для показа нет — на входе турникет вызывает телефон. */
export function ticketsSection(gw: Gateway): string {
  const list = tickets(gw.agent).filter(h => Date.parse(h.document.expires_at) > Date.now());
  if (!list.length) return '';
  return `<h2>Билеты</h2><p>На входе турникет вызовет ваш телефон по ближнему каналу — подтвердите вход здесь.</p><ul>${list.map(h =>
    `<li><b>${esc(String(field(h, 'title')))}</b> · ${esc(String(field(h, 'starts_at')))} · ${esc(String(field(h, 'hall')))}, ряд ${field(h, 'row')}, место ${field(h, 'seat')}${h.document.transfers ? '' : ' · именной'}</li>`).join('')}</ul>`;
}

/**
 * Вызов турникета пришёл на телефон (ближний канал, ADR 0027): шлюз выбирает билет этого кинотеатра на ближайший
 * сеанс и спрашивает человека на его странице. ИИ видит только, что вход запрошен.
 */
export function answerEntry(gw: Gateway, link: ProximityLink): Promise<HolderProof | null> {
  return enter(gw.agent, link, { confirm: h => new Promise<boolean>(resolve => {
    gw.requestConfirmation(`Вход по билету: «${String(field(h, 'title'))}», ряд ${field(h, 'row')}, место ${field(h, 'seat')}`,
      { ticket: h.document.id, starts_at: field(h, 'starts_at') ?? null, hall: field(h, 'hall') ?? null } as unknown as Json,
      async () => { resolve(true); return 'вход подтверждён'; }, () => resolve(false));
  }) });
}

export function ticketTools(o: { chain: ChainRef }) {
  // пакеты подарков, ждущие подтверждения, — по id билета (на службу, не на запрос)
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'tickets_prepare', title: 'Купить билеты',
    description: 'По находке из accord_search (схема events, тип event.session): котировка на count мест рядом (или seats: ["ряд-место"]). Организатор проверяет лимит в одни руки по паспорту человека. Человек видит цену и правила: можно ли передать билеты друзьям, когда деньги уходят организатору, до какого срока и с каким удержанием можно сдать. После подтверждения шлюз покупает и сам забирает билеты.',
    input: z.object({ hit: z.string(), count: z.number().int().min(1).max(20).optional(), seats: z.array(z.string()).optional() }),
    async run(x) {
      const hit = book.get(String(x.hit));
      const q = await quoteTickets(gw.agent, hit, { ...(x.seats ? { seats: (x.seats as string[]).map(String) } : { count: Number(x.count ?? 1) }) });
      const r = q.terms.rules;
      const details = { title: q.terms.session.title, venue: q.terms.session.venue, hall: q.terms.session.hall, starts_at: q.terms.session.starts_at, seats: q.terms.seats, total: q.price.total,
        tickets: r.transfers > 0 ? `можно передать (раз: ${r.transfers})` : 'именные, передать нельзя', per_person_limit: r.per_person,
        money_to_organizer: r.settle === 'on_issue' ? 'сразу при выдаче билетов' : 'в начале сеанса (до этого отмена — деньги назад)',
        return: r.settle === 'after_start' ? `сдать можно до ${new Date(Date.parse(q.terms.session.starts_at) - r.return_before_ms).toISOString()}, удержание ${r.return_fee_pct}%` : 'сдать через сделку нельзя' } as unknown as Json;
      return askHuman(gw, `Купить ${q.terms.seats.length} бил. «${q.terms.session.title}», ${q.terms.session.starts_at}: ${q.price.total.amount / 100} ${q.price.total.currency}`, details, async () => {
        const id = await buyTickets(gw.agent, q, { chain: o.chain });
        // организатор выдаёт билеты, когда видит оплату; забираем их по событию «выдано»
        await new Promise<void>(res => { if (gw.agent.party!.deal(id)?.facts.some(f => f.event === 'issued')) return res(); const off = gw.agent.party!.on(e => { if (e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued') { off(); res(); } }); });
        const n = await fetchTickets(gw.agent, id);
        return { agreement: id, tickets: n, next: 'Билеты у человека. Код для входа — на его странице. Подарить другу — tickets_give.' } as unknown as Json;
      }, { payee: payeeOf(hit), amount: q.price.total, items: [{ id: recordId(hit.record), title: `«${q.terms.session.title}», ${q.terms.session.starts_at}`, quantity: q.terms.seats.length }] });
    },
  }, {
    name: 'tickets_list', title: 'Мои билеты',
    description: 'Билеты человека: номер, сеанс, место, можно ли передать. Кода для входа здесь нет.',
    input: z.object({}),
    async run() {
      return { tickets: tickets(gw.agent).map(h => ({ id: h.document.id, title: field(h, 'title'), starts_at: field(h, 'starts_at'), hall: field(h, 'hall'), row: field(h, 'row'), seat: field(h, 'seat'), transferable: h.document.transfers > 0 })) } as unknown as Json;
    },
  }, {
    name: 'tickets_receive_key', title: 'Ключ, чтобы получить билет в подарок',
    description: 'Выдаёт одноразовый ключ, на который друг передаст билет. Перешли ключ тому, кто дарит (или его ИИ); потом прими пакет через tickets_accept.',
    input: z.object({}),
    async run() { return { key: gw.agent.holderKey(`gift:${crypto.randomUUID()}`) } as unknown as Json; },
  }, {
    name: 'tickets_give', title: 'Подарить билет',
    description: 'Передать билет другу: нужен его ключ (tickets_receive_key у его ИИ). Передача — операция в сети. Результат — пакет: перешли его другу, он примет его через tickets_accept. Пакет без ключа друга бесполезен.',
    input: z.object({ ticket: z.string(), to_key: z.string() }),
    async run(x) {
      const h = gw.agent.documents.get(String(x.ticket));
      if (!h) throw new Error('нет такого билета');
      if (!h.document.transfers) throw new Error('билет именной — передать нельзя');
      return askHuman(gw, `Подарить билет «${String(field(h, 'title'))}», ряд ${field(h, 'row')}, место ${field(h, 'seat')}`, { ticket: h.document.id, to_key: String(x.to_key) } as unknown as Json, async () => {
        const pkg = await gw.agent.giveDocument(h.document.id, String(x.to_key) as Did);
        return { package: pkg as unknown as Json, next: 'Перешли пакет другу целиком: его ИИ вызовет tickets_accept.' } as unknown as Json;
      });
    },
  }, {
    name: 'tickets_accept', title: 'Принять подаренный билет',
    description: 'Принять пакет с билетом от друга. Шлюз проверит в сети, что билет теперь держит ключ человека.',
    input: z.object({ package: z.any() }),
    async run(x) {
      const pkg = (typeof x.package === 'string' ? JSON.parse(x.package) : x.package) as HeldDocument;
      await gw.agent.acceptDocument(pkg);
      return { ok: true, ticket: pkg.document.id } as unknown as Json;
    },
  }, {
    name: 'tickets_return', title: 'Сдать билеты в кассу',
    description: 'Сдать все билеты покупки: организатор решит по своим правилам (срок, удержание, не передавались ли билеты). Ответ придёт событием escrow.fact: return_accepted (деньги вернутся за вычетом удержания) или return_refused с причиной.',
    input: z.object({ agreement: z.string() }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      if (!gw.agent.deals.agreement(id)) throw new Error('нет такой покупки');
      return askHuman(gw, 'Сдать билеты в кассу', { agreement: id } as unknown as Json, async () => {
        const r = await returnTickets(gw.agent, id);
        if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
        return { ok: true, next: 'Ждём ответ организатора событием escrow.fact.' } as unknown as Json;
      });
    },
  }];
}

export const ticketsSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'tickets', title: 'Билеты на мероприятия', schemas: ['events'], tools: ticketTools(o),
  about: 'Билеты на сеансы и мероприятия: покупка мест, передача другу, возврат по правилам организатора.',
});
