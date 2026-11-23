import type { Did, EscrowPlan, Cond, AmountSource } from 'aox-core';
// План оплаты профиля commerce/v0. Одинаковый у покупателя, магазина, доставки и арбитра:
// каждая сторона строит его сама и сверяет с тем, что в предложении.
// Копия такой же функции в aox-node/examples/commerce.ts: стороны — независимые реализации одного профиля.
export interface PlanPolicy {
  /** Сколько ждать подтверждения покупателя после «доставлено», прежде чем выплатить автоматически. */
  confirm_ms: number;
  /** За сколько магазин должен передать заказ в доставку, иначе полный возврат. */
  handover_ms: number;
}
export const DEFAULT_POLICY: PlanPolicy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };

/**
 * Страхование груза магазина (только при арбитре): взнос страховщику — из залога магазина, когда
 * сделка закрыта; возмещение магазину — из депозита страховщика, только по решению арбитра (поле
 * indemnity). Покупатель за страховку не платит и ничего не теряет.
 */
export interface Insurance { premium: number; coverage: number }

/**
 * arbiter_fee — плата арбитру из его котировки; null — сделка без арбитра. При арбитре магазин и доставка
 * вносят залог-гарантию в размере платы: если проиграют спор, из него платят арбитру.
 * Пути выплат: «получил»; срок после «доставлено» без спора; мировой исход (все стороны подписали
 * одинаковый settlement); решение арбитра (если он есть).
 * В refund_all — ещё и залоги к сроку передачи: магазина (плата арбитру + взнос), доставки, страховщика (покрытие).
 */
export function commercePlan(p: { ledger: Did; ledger_url: string; currency: string; goods_max: number; delivery: number; arbiter_fee: number | null; insurance?: Insurance | null; policy?: PlanPolicy }): EscrowPlan {
  const pol = p.policy ?? DEFAULT_POLICY;
  const withArbiter = p.arbiter_fee !== null;
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller', 'carrier'] } };
  const quietly: Cond = { all: [{ after: { fact: 'delivered', by: 'carrier', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const release: Cond = { any: [{ fact: 'received', by: 'buyer' }, quietly, settled, ...(withArbiter ? [ruling] : [])] };
  const from = (field: string, base: AmountSource[] = []): AmountSource[] => [
    ...(withArbiter ? [{ fact: 'ruling', by: 'arbiter', field }] : []),
    { fact: 'settlement', by: 'buyer', field },
    ...base,
  ];
  const payouts: EscrowPlan['payouts'] = [
    { to: 'seller', cap: p.goods_max, amount_from: from('seller', [{ fact: 'picked', by: 'seller', field: 'amount' }]), release },
    { to: 'carrier', cap: p.delivery, amount_from: from('carrier'), release },
  ];
  // плата арбитру — из залогов (вносит открывший спор), только по решению; без спора или при мировом исходе отменяется
  if (withArbiter) payouts.push({ to: 'arbiter', cap: p.arbiter_fee!, amount_from: { fact: 'ruling', by: 'arbiter', field: 'arbiter' }, release: ruling,
    cancel: { any: [{ fact: 'received', by: 'buyer' }, quietly, settled] }, from_deposits: true });
  const ins = withArbiter ? p.insurance ?? null : null;
  if (ins) {
    payouts.push({ to: 'insurer', cap: ins.premium, release, from_deposit: 'seller' });
    payouts.push({ to: 'seller', cap: ins.coverage, amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling,
      cancel: { any: [{ fact: 'received', by: 'buyer' }, quietly, settled] }, from_deposit: 'insurer' });
  }
  return {
    mode: 'escrow', ledger: p.ledger, ledger_url: p.ledger_url, payer: 'buyer', currency: p.currency, payouts,
    dispute_event: 'disputed', settlement_event: 'settlement',
    // полный возврат к сроку передачи: магазин не передал заказ — или (при арбитре) магазин или доставка
    // не внесли залог-гарантию в размере платы арбитру
    refund_all: { all: [{ deadline: { ms: pol.handover_ms } }, { any: [
      { not: { fact: 'handed_over', by: 'seller' } },
      ...(withArbiter ? [{ not: { deposited: { by: 'seller', min: p.arbiter_fee! + (ins?.premium ?? 0) } } }, { not: { deposited: { by: 'carrier', min: p.arbiter_fee! } } }] : []),
      ...(ins ? [{ not: { deposited: { by: 'insurer', min: ins.coverage } } }] : []),
    ] }] },
    // залог проигравшего спор (плата арбитру) удерживается по решению арбитра
    ...(withArbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}

/** Совпадает ли план в предложении с тем, что сторона построила бы сама (адрес леджера не сравнивается). */
export function samePlan(a: EscrowPlan, b: EscrowPlan): boolean {
  const strip = ({ ledger_url: _u, ...x }: EscrowPlan) => x;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}
