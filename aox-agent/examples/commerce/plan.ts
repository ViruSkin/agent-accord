import type { Did, Cond, AmountSource } from 'aox-core';
import type { PlanPublic } from '../../../aox-chain/src/index.ts';
// План оплаты профиля commerce/v1 — без сумм. Одинаковый у покупателя, магазина, доставки и арбитра:
// каждая сторона строит его сама и сверяет. Копия функции из aox-node/examples/commerce.ts:
// стороны — независимые реализации одного профиля.
export interface PlanPolicy {
  /** Сколько ждать подтверждения покупателя после «доставлено», прежде чем выплатить автоматически. */
  confirm_ms: number;
  /** За сколько магазин должен передать заказ в доставку, иначе полный возврат. */
  handover_ms: number;
}
export const DEFAULT_POLICY: PlanPolicy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };

/** Номера выплат плана. */
export const PAYOUT = { seller: 0, carrier: 1, arbiter: 2, premium: 3, indemnity: 4 } as const;

export function commercePlan(p: { arbiter: boolean; insurance: boolean; policy?: PlanPolicy }): PlanPublic {
  const pol = p.policy ?? DEFAULT_POLICY;
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller', 'carrier'] } };
  // выплата по сроку — только если «доставлено» с подтверждением встречи: подпись покупателя, полученная из рук в руки (ADR 0012);
  // без неё курьер ничего не получит, пока покупатель сам не подтвердит или не решит арбитр
  const quietly: Cond = { all: [{ cosigned: { fact: 'delivered', by: 'carrier', with: 'buyer' } }, { after: { fact: 'delivered', by: 'carrier', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const release: Cond = { any: [{ fact: 'received', by: 'buyer' }, quietly, settled, ...(p.arbiter ? [ruling] : [])] };
  const noDispute: Cond = { any: [{ fact: 'received', by: 'buyer' }, quietly, settled] };
  const from = (field: string, base: AmountSource[] = []): AmountSource[] => [
    ...(p.arbiter ? [{ fact: 'ruling', by: 'arbiter', field }] : []),
    { fact: 'settlement', by: 'buyer', field },
    ...base,
  ];
  const payouts: PlanPublic['payouts'] = [
    { to: 'seller', amount_from: from('seller', [{ fact: 'picked', by: 'seller', field: 'amount' }]), release },
    { to: 'carrier', amount_from: from('carrier'), release },
  ];
  if (p.arbiter) payouts.push({ to: 'arbiter', release: ruling, cancel: noDispute, from_deposits: true });
  if (p.arbiter && p.insurance) {
    payouts.push({ to: 'insurer', release, from_deposit: 'seller' });
    payouts.push({ to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling, cancel: noDispute, from_deposit: 'insurer' });
  }
  return {
    payer: 'buyer', payouts, dispute_event: 'disputed', settlement_event: 'settlement',
    refund_all: { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'handed_over', by: 'seller' } }] },
    ...(p.arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}

export type { Did };
