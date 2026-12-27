// Пример: инструмент «покупка с доставкой или самовывозом» (профиль commerce/v1) для ИИ-агентов через шлюз. Оплата — закрытое эскроу сети Accord.
import { z } from 'zod';
import { openDispute, HttpChannel, type Json, type Did, type HashId, type DocumentPresentation } from 'accord-core';
import { quotePurchase, executePurchase, disputeDeposit, type ArbiterChoice, type ChainRef } from '../../../accord-agent/examples/commerce/buy.ts';
import type { PlanPolicy } from '../../../accord-agent/examples/commerce/plan.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface CommerceOptions {
  /** Сеть Accord: did сети, узел, имя. */
  chain: ChainRef;
  /** Арбитры, которым доверяет человек; конкретный выбирается жребием из общих со сторонами. */
  arbiters: ArbiterChoice;
  schema?: string;
  policy?: PlanPolicy;
}

export function commerceTools(o: CommerceOptions) {
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'commerce_prepare_purchase', title: 'Подготовить покупку с доставкой или самовывозом',
    description: 'По находке commerce.listing: котировка магазина (цена, наличие, резерв на 10 минут) и лучшая доставка до зоны человека — или, при fulfillment=pickup, ближайшая точка самовывоза. После подтверждения человеком шлюз заключает соглашение и блокирует оплату. При самовывозе магазин сообщит фактом ready, что заказ готов. Получил — accord_report received.',
    input: z.object({
      hit: z.string().describe('номер находки из accord_search, например h3'),
      variant: z.number().int().min(0).optional().describe('индекс варианта в записи; по умолчанию — первый подходящий из находки'),
      quantity: z.number().int().positive().describe('количество; для весовых товаров — в граммах'),
      service: z.enum(['standard', 'express']).optional(),
      fulfillment: z.enum(['delivery', 'pickup']).optional().describe('delivery (по умолчанию) или pickup — человек заберёт сам'),
      document: z.string().optional().describe('номер документа из docs_list (например, рецепт), если позиция продаётся по документу; шлюз покажет продавцу только нужные поля'),
    }),
    async run(x) {
      const owner = gw.owner();
      const pickup = x.fulfillment === 'pickup';
      if (!owner.zone || (!pickup && !owner.address)) throw new Error(pickup ? 'у человека не задана зона — попроси его настроить шлюз' : 'у человека не заданы зона и адрес доставки — попроси его настроить шлюз');
      const hit = book.get(String(x.hit));
      const variant = x.variant !== undefined ? Number(x.variant) : hit.variants[0] ?? 0;
      // позиция «по документу»: продавцу — только поля, которые он требует (вид, совпадающие поля, количество), не диагноз
      const need = (hit.record.body as { requires_document?: { type: string; fields?: Record<string, Json>; quantity_field?: string } }).requires_document;
      let documents: DocumentPresentation[] | undefined;
      if (need) {
        if (!x.document) throw new Error(`эта позиция продаётся по документу ${need.type} — найди его в docs_list и передай document`);
        const h = gw.agent.documents.get(String(x.document));
        if (!h || h.document.type !== need.type) throw new Error(`документ не того вида: нужен ${need.type}`);
        documents = [gw.agent.documents.present(h.document.id, [...Object.keys(need.fields ?? {}), ...(need.quantity_field ? [need.quantity_field] : [])])];
      }
      const pq = await quotePurchase(gw.agent, { hit, variant, ...(documents ? { documents } : {}), quantity: Number(x.quantity), zone: owner.zone, schema: o.schema ?? 'goods', arbiters: o.arbiters, ...(x.service ? { service: x.service as 'standard' } : {}), ...(pickup ? { fulfillment: 'pickup' as const } : {}) });
      const s = pq.summary;
      const details = { item: s.title, sku: s.sku, quantity: s.quantity, fulfillment: s.fulfillment, ship_from: s.ship_from, ...(s.pickup_at ? { pickup_at: s.pickup_at, pickup_distance_m: s.pickup_distance_m } : {}), goods_max: s.goods_max, delivery: s.delivery, total_max: s.total_max, eta_hours: s.eta_hours, reserved_until: s.reserved_until,
        arbiter: s.arbiter, arbiter_fee_if_dispute: s.arbiter_fee,
        // груз застрахован магазином: покупатель за это не платит; если груз потеряют, магазину заплатит страховщик
        cargo_insured_by_seller: s.insured } as unknown as Json;
      const c = gw.requestConfirmation(`Оплатить: ${s.title} × ${s.quantity}, до ${s.total_max.amount / 100} ${s.total_max.currency}`, details, async () => {
        const r = await executePurchase(gw.agent, pq, { address: gw.owner().address ?? {}, zone: owner.zone!, chain: o.chain, ...(o.policy ? { policy: o.policy } : {}) });
        return r as unknown as Json;
      // AP2: получатель — продавец (эскроу само разделит сумму между магазином и доставкой)
      }, undefined, { payee: payeeOf(hit), amount: s.total_max, items: [{ id: s.sku, title: s.title, quantity: s.quantity }] });
      return { confirmation: c.id, status: 'ждёт подтверждения человека', summary: details,
        next: 'Сообщи человеку сумму и попроси подтвердить в шлюзе. Затем вызывай accord_next_event: придут confirmation.confirmed/declined, затем action.done с id соглашения, затем события оплаты и доставки. Если человек выдал открытые мандаты AP2 — можно оплатить без него: ap2_checkout, затем ap2_pay.' } as unknown as Json;
    },
  }, {
    name: 'commerce_dispute', title: 'Открыть спор по сделке',
    description: 'С заказом что-то не так (не тот товар, брак, не доставлено) — спор: выплата магазину и доставке останавливается, арбитру уходит заявление; решение — событием escrow.fact ruling. Без арбитра — только мировой исход (commerce_settle).',
    input: z.object({ agreement: z.string(), reason: z.string().describe('что не так — словами человека') }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      const a = gw.agent.deals.agreement(id);
      if (!a) throw new Error('нет такой сделки');
      const fee0 = a.offer.roles.arbiter ? ((a.offer.quotes.find(q => q.issuer === a.offer.roles.arbiter)?.terms as { fee?: { amount: number } } | undefined)?.fee?.amount ?? 0) : 0;
      // спор останавливает выплату и вносит залог из денег человека — только с его подтверждения
      return askHuman(gw, `Открыть спор по сделке ${id.slice(0, 18)}…${fee0 ? ` (залог ${fee0 / 100} ₽ — вернётся, если вы правы)` : ''}`, { agreement: id, reason: String(x.reason), deposit: fee0 }, async () => {
      const arb = a.offer.roles.arbiter;
      const url = (a.offer.terms as { arbiter_url?: string }).arbiter_url;
      const e = await gw.agent.deals.fact(id, 'disputed', { reason: String(x.reason) });
      if (!e.ok) throw new Error(e.error ?? 'сеть не приняла спор');
      if (!arb || !url) return { payment: 'locked', arbiter: null, next: 'В сделке нет арбитра: автоматическая выплата остановлена, договоритесь с магазином и доставкой — commerce_settle.' } as unknown as Json;
      const fee = ((a.offer.quotes.find(q => q.issuer === arb)?.terms as { fee?: { amount: number } } | undefined)?.fee?.amount) ?? 0;
      if (fee > 0) { const d = await disputeDeposit(gw.agent, id); if (!d.ok) throw new Error(`залог не внесён: ${d.error}`); }   // залог: плата арбитру, проигравший платит
      const c = await openDispute(new HttpChannel(url), gw.agent.keys, arb, id, String(x.reason));
      return { payment: 'locked', case: c.status, arbiter: arb, deposit: fee, next: 'Решение арбитра придёт событием. Если человек прав, залог вернётся.' } as unknown as Json;
      });
    },
  }, {
    name: 'commerce_settle', title: 'Мировой исход',
    description: 'Мировой исход: сколько получат магазин и доставка, остальное вернётся человеку (при самовывозе carrier не указывай). Наступает, когда другие стороны подпишут то же; тогда выплата сразу, плата арбитру отменяется.',
    input: z.object({ agreement: z.string(), seller: z.number().int().min(0), carrier: z.number().int().min(0).optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, seller = Number(x.seller), carrier = Number(x.carrier ?? 0);
      const a = gw.agent.deals.agreement(id);
      if (!a) throw new Error('нет такой сделки');
      // суммы — скрытые: их открытия получают три стороны мировой
      const withCarrier = !!a.offer.roles.carrier;
      const all = [a.offer.roles.buyer!, a.offer.roles.seller!, ...(withCarrier ? [a.offer.roles.carrier!] : [])];
      return askHuman(gw, `Мировой исход: магазину ${seller / 100}${withCarrier ? `, доставке ${carrier / 100}` : ''}, остальное — вам`, { agreement: id, seller, ...(withCarrier ? { carrier } : {}) }, async () => {
        const e = await gw.agent.deals.fact(id, 'settlement', {}, undefined, { seller: { value: seller, to: all }, ...(withCarrier ? { carrier: { value: carrier, to: all } } : {}) });
        if (!e.ok) throw new Error(e.error ?? 'сеть не приняла предложение');
        return { payment: 'locked', next: withCarrier ? 'Ждём, когда магазин и доставка подпишут то же самое — придёт событие escrow.closed.' : 'Ждём, когда магазин подпишет то же самое — придёт событие escrow.closed.' } as unknown as Json;
      });
    },
  }];
}

export const commerceSphere = (o: CommerceOptions): Sphere => ({
  name: 'commerce', title: 'Покупки', schemas: ['goods', 'food'], tools: commerceTools(o),
  about: 'Товары и еда: покупка с доставкой или самовывозом (и позиции по документу, например по рецепту), спор, мировой исход.',
});
