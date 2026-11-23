// Пример: инструмент «покупка с доставкой» (профиль commerce/v0) для ИИ-агентов через шлюз.
import { z } from 'zod';
import { openDispute, HttpChannel, type Json, type Did, type HashId } from 'aox-core';
import { quotePurchase, executePurchase } from '../../../aox-agent/examples/commerce/buy.ts';
import type { PlanPolicy } from '../../../aox-agent/examples/commerce/plan.ts';
import type { Gateway } from '../../src/gateway.ts';
import type { HitBook, Tool } from '../../src/tools.ts';

export interface CommerceOptions { ledger: { did: Did; url: string }; arbiter: { did: Did; url: string }; schema?: string; policy?: PlanPolicy }

export function commerceTools(o: CommerceOptions) {
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'commerce_prepare_purchase', title: 'Подготовить покупку с доставкой',
    description: 'По находке из aox_search (тип commerce.listing): котировка магазина (цена, наличие, резерв на 10 минут) и лучшая доставка до зоны человека. Затем просит человека подтвердить оплату. После подтверждения шлюз сам заключает соглашение на троих (покупатель, магазин, доставка) и блокирует оплату. Следи за результатом через aox_next_event.',
    input: z.object({
      hit: z.string().describe('номер находки из aox_search, например h3'),
      variant: z.number().int().min(0).optional().describe('индекс варианта в записи; по умолчанию — первый подходящий из находки'),
      quantity: z.number().int().positive().describe('количество; для весовых товаров — в граммах'),
      service: z.enum(['standard', 'express']).optional(),
    }),
    async run(x) {
      const owner = gw.owner();
      if (!owner.zone || !owner.address) throw new Error('у человека не заданы зона и адрес доставки — попроси его настроить шлюз');
      const hit = book.get(String(x.hit));
      const variant = x.variant !== undefined ? Number(x.variant) : hit.variants[0] ?? 0;
      const pq = await quotePurchase(gw.agent, { hit, variant, quantity: Number(x.quantity), zone: owner.zone, schema: o.schema ?? 'goods', ...(x.service ? { service: x.service as 'standard' } : {}) });
      const s = pq.summary;
      const details = { item: s.title, sku: s.sku, quantity: s.quantity, ship_from: s.ship_from, goods_max: s.goods_max, delivery: s.delivery, total_max: s.total_max, eta_hours: s.eta_hours, reserved_until: s.reserved_until } as unknown as Json;
      const c = gw.requestConfirmation(`Оплатить: ${s.title} × ${s.quantity}, до ${s.total_max.amount / 100} ${s.total_max.currency}`, details, async () => {
        const r = await executePurchase(gw.agent, pq, { address: gw.owner().address!, zone: owner.zone!, ledger: o.ledger, arbiter: o.arbiter, ...(o.policy ? { policy: o.policy } : {}) });
        return r as unknown as Json;
      });
      return { confirmation: c.id, status: 'ждёт подтверждения человека', summary: { ...(details as object), arbiter: o.arbiter.did } as unknown as Json,
        next: 'Сообщи человеку сумму и попроси подтвердить в шлюзе. Затем вызывай aox_next_event: придут confirmation.confirmed/declined, затем action.done с id соглашения, затем события оплаты и доставки.' } as unknown as Json;
    },
  }, {
    name: 'commerce_dispute', title: 'Открыть спор по сделке',
    description: 'Если с заказом что-то не так (не тот товар, брак, не доставлено) — открыть спор: автоматическая выплата магазину и доставке останавливается, арбитр из соглашения получает заявление человека. Решение арбитра придёт событием (escrow.fact с событием ruling, затем выплаты). Только по словам человека.',
    input: z.object({ agreement: z.string(), reason: z.string().describe('что не так — словами человека') }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      const a = gw.agent.deals.agreement(id);
      if (!a) throw new Error('нет такой сделки');
      const arb = a.offer.roles.arbiter;
      const url = (a.offer.terms as { arbiter_url?: string }).arbiter_url;
      if (!arb || !url) throw new Error('в соглашении нет арбитра');
      const e = await gw.agent.deals.fact(id, 'disputed', { reason: String(x.reason) });
      const c = await openDispute(new HttpChannel(url), gw.agent.keys, arb, id, String(x.reason));
      return { payment: e.state, case: c.status, arbiter: arb, next: 'Решение арбитра придёт событием. Стороны могут прислать арбитру объяснения.' } as unknown as Json;
    },
  }];
}
