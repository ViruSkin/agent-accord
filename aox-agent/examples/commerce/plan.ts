import type { Did, EscrowPlan, Cond } from 'aox-core';

// План оплаты профиля commerce/v0. Одинаковый у покупателя, магазина и службы доставки:
// каждая сторона строит его сама и сверяет с тем, что в предложении.
// Копия такой же функции в aox-node/examples/commerce.ts: стороны — независимые реализации одного профиля.
export interface PlanPolicy {
  /** Сколько ждать подтверждения покупателя после «доставлено», прежде чем выплатить автоматически. */
  confirm_ms: number;
  /** За сколько магазин должен передать заказ в доставку, иначе полный возврат. */
  handover_ms: number;
}
export const DEFAULT_POLICY: PlanPolicy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };

export function commercePlan(p: { ledger: Did; ledger_url: string; currency: string; goods_max: number; delivery: number; policy?: PlanPolicy }): EscrowPlan {
  const pol = p.policy ?? DEFAULT_POLICY;
  // выплаты: «получил» от покупателя; или срок после «доставлено», если нет спора; или решение арбитра
  const release: Cond = { any: [
    { fact: 'received', by: 'buyer' },
    { all: [{ after: { fact: 'delivered', by: 'carrier', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] },
    { fact: 'ruling', by: 'arbiter' },
  ] };
  return {
    mode: 'escrow', ledger: p.ledger, ledger_url: p.ledger_url, payer: 'buyer', currency: p.currency,
    payouts: [
      // сумма: решение арбитра, если оно есть; иначе фактическая сумма продавца; иначе максимум
      { to: 'seller', cap: p.goods_max, amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'seller' }, { fact: 'picked', by: 'seller', field: 'amount' }], release },
      { to: 'carrier', cap: p.delivery, amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'carrier' }], release },
    ],
    refund_all: { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'handed_over', by: 'seller' } }] },
  };
}

/** Совпадает ли план в предложении с тем, что сторона построила бы сама (адрес леджера не сравнивается). */
export function samePlan(a: EscrowPlan, b: EscrowPlan): boolean {
  const strip = ({ ledger_url: _u, ...x }: EscrowPlan) => x;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}
