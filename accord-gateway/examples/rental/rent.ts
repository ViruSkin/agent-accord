// Пример: аренда байков и машин для ИИ-агентов через шлюз (профиль rental/v0, ADR 0013). ИИ ищет (accord_search по схеме
// rental), бронирует, показывает человеку акты выдачи и возврата и проверяет суммы. Платит и подписывает акты только
// человек: подписанный акт шлюз подтверждает на встрече по ближнему каналу (ADR 0026), с согласия человека на месте.
import { z } from 'zod';
import { request, createEnvelope, HttpChannel, unseal, type Json, type HashId, type Quote, recordId } from 'accord-core';
import { quoteRental, bookRental, checkHandover, checkReturn, disputeRental, type CheckedRental, type ChainRef, type ArbiterChoice } from '../../../accord-agent/examples/rental/rent.ts';
import { actHash, type Act, type OwnerQuoteTerms, type PricePart } from '../../../accord-agent/examples/rental/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface RentalOptions { chain: ChainRef; arbiters: ArbiterChoice }
export const RENTAL_PROFILES = ['rental/v0'];

export function rentalTools(o: RentalOptions) {
  // состояние — на всю службу шлюза (инструменты создаются заново на каждый запрос MCP)
  const rentals = new Map<string, CheckedRental>();
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'rental_prepare', title: 'Подготовить аренду',
    description: 'По находке из accord_search (схема rental, тип rental.vehicle): котировка арендодателя на даты — цена за сутки, итог, залог; шлюз проверяет паспорт транспорта (номер, категория, владелец) и выбирает арбитра жребием. Человек подтверждает оплату и залог; залог вернётся сам после возврата. Нужны права нужной категории (A — скутеры и мотоциклы, B — машины).',
    input: z.object({ hit: z.string().describe('номер находки, например h2'), days: z.number().int().min(1).max(60), from: z.string().optional().describe('начало аренды, ISO-время; по умолчанию — сейчас') }),
    async run(x) {
      const hit = book.get(String(x.hit));
      const r = await quoteRental(gw.agent, hit, { from: x.from ? new Date(String(x.from)) : new Date(), days: Number(x.days), arbiters: o.arbiters });
      const details = { plate: r.terms.plate, model: r.unit.model ?? null, category: r.unit.category ?? null, days: r.terms.days, per_day: r.price.per_day, total: r.price.total, deposit: r.price.deposit,
        arbiter_fee_if_dispute: r.arbiter.fee, return_by_ms_after_payment: r.terms.plan.return_ms } as unknown as Json;
      return askHuman(gw, `Арендовать ${r.terms.plate} (${String(r.unit.model)}) на ${r.terms.days} дн.: ${r.price.total.amount / 100} ${r.price.total.currency} + залог ${r.price.deposit.amount / 100}`, details, async () => {
        const id = await bookRental(gw.agent, r, { chain: o.chain });
        rentals.set(id, r);
        return { agreement: id, next: 'Оплата и залог заблокированы. При выдаче арендодатель составит акт — вызови rental_act, покажи человеку фото, пробег, топливо.' } as unknown as Json;
      }, { payee: payeeOf(hit), amount: { amount: r.price.total.amount + r.price.deposit.amount, currency: r.price.total.currency }, items: [{ id: recordId(hit.record), title: `${String(r.unit.model)} ${r.terms.plate}, сутки`, quantity: r.terms.days }] });
    },
  }, {
    name: 'rental_act', title: 'Акт выдачи или возврата',
    description: 'Взять у арендодателя акт, который ждёт подписи (выдачи или возврата): фото (их хеши), пробег, топливо; в акте возврата — дни, плата и доплата. Шлюз сам пересчитывает суммы: неверный акт не подписывается. Подписывает человек у себя в шлюзе.',
    input: z.object({ agreement: z.string() }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      const a = gw.agent.deals.agreement(id);
      if (!a) throw new Error('нет такой аренды');
      // после перезапуска шлюза — восстановить из соглашения: котировка арендодателя и цена (запечатана для нас)
      let r = rentals.get(id);
      if (!r) {
        const t = a.offer.terms as Record<string, Json>, q = a.offer.quotes.find(x => x.issuer === a.offer.roles.owner) as Quote;
        const price = await unseal(t.price as never, gw.agent.keys) as unknown as PricePart;
        r = { owner: a.offer.roles.owner!, url: String(t.owner_url), quote: q, terms: q.terms as unknown as OwnerQuoteTerms, price, unit: {}, unit_anchor: '' } as unknown as CheckedRental;
        rentals.set(id, r);
      }
      const res = await request(new HttpChannel(r.url), gw.agent.keys, createEnvelope(gw.agent.keys, { to: r.owner, type: 'rental.act', body: { agreement: id } }), 'rental.act');
      const b = res.body as { pending: Act | null; handover: Act | null };
      if (!b.pending) throw new Error('арендодатель ещё не составил акт');
      const act = b.pending;
      // проверка до вопроса человеку: акт этого транспорта, суммы возврата верны
      if (act.kind === 'handover') checkHandover(act, r);
      else { if (!b.handover) throw new Error('нет акта выдачи'); checkReturn(act, b.handover, r); }
      const title = act.kind === 'handover' ? `Подписать акт выдачи ${act.plate}: пробег ${act.odometer_km} км, бензин ${act.fuel_pct}%, фото ${act.photos.length}`
        : `Подписать акт возврата ${act.plate}: ${act.days_used} дн., плата ${act.rent! / 100}, доплата ${act.overtime! / 100}`;
      return askHuman(gw, title, act as unknown as Json, async () => {
        gw.approveAct(id, actHash(act), title);
        return { signed: act.kind, next: 'На встрече устройство арендодателя вызовет подтверждение по ближнему каналу — человек согласится у себя; придёт событие escrow.fact (handed или returned).' } as unknown as Json;
      });
    },
  }, {
    name: 'rental_report', title: 'Отмена или спор по аренде',
    description: 'cancel — отменить до выдачи (бесплатно); disputed — спор (отказ выдать или принять, несогласие с претензией о повреждении).',
    input: z.object({ agreement: z.string(), event: z.enum(['cancel', 'disputed']), reason: z.string().optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, ev = String(x.event);
      if (!gw.agent.deals.agreement(id)) throw new Error('нет такой аренды');
      return askHuman(gw, ev === 'cancel' ? 'Отменить аренду' : 'Открыть спор по аренде', { agreement: id, event: ev, reason: x.reason ?? null } as unknown as Json, async () => {
        if (ev === 'disputed') { const c = await disputeRental(gw.agent, id, String(x.reason ?? 'спор по аренде')); return { case: c.status } as unknown as Json; }
        const r = await gw.agent.deals.fact(id, 'cancel');
        if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
        return { ok: true } as unknown as Json;
      });
    },
  }];
}

export const rentalSphere = (o: RentalOptions): Sphere => ({
  name: 'rental', title: 'Аренда транспорта', schemas: ['rental'], tools: rentalTools(o),
  about: 'Аренда байков и машин на даты: оплата и залог, акты выдачи и возврата, отмена и спор.',
});
