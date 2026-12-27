import type { Did, Cond, AmountSource } from 'accord-core';
import type { PlanPublic } from '../../../accord-chain/src/index.ts';
// План оплаты профиля commerce/v1 — без сумм. Одинаковый у покупателя, магазина, доставки и арбитра:
// каждая сторона строит его сама и сверяет. Копия функции из accord-node/examples/commerce.ts:
// стороны — независимые реализации одного профиля.
export interface PlanPolicy {
  /** Сколько ждать подтверждения покупателя после «доставлено», прежде чем выплатить автоматически. */
  confirm_ms: number;
  /** За сколько магазин должен передать заказ в доставку (при самовывозе — подготовить к выдаче), иначе полный возврат. */
  handover_ms: number;
  /** Самовывоз: сколько заказ ждёт покупателя с момента оплаты; не забрал — полный возврат. По умолчанию — 5 суток. */
  pickup_ms?: number;
}
export const DEFAULT_POLICY: PlanPolicy = { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
export const DEFAULT_PICKUP_MS = 5 * 86_400_000;
export type Fulfillment = 'delivery' | 'pickup';

/** Номера выплат плана. */
export const PAYOUT = { seller: 0, carrier: 1, arbiter: 2, premium: 3, indemnity: 4 } as const;
/** Номера выплат плана самовывоза: перевозчика и страховки груза нет. */
export const PAYOUT_PICKUP = { seller: 0, arbiter: 1 } as const;
export const arbiterPayout = (f: Fulfillment) => f === 'pickup' ? PAYOUT_PICKUP.arbiter : PAYOUT.arbiter;

export function commercePlan(p: { arbiter: boolean; insurance: boolean; policy?: PlanPolicy; pickup?: boolean }): PlanPublic {
  const pol = p.policy ?? DEFAULT_POLICY;
  if (p.pickup) return pickupPlan(p.arbiter, pol);
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller', 'carrier'] } };
  // выплата по сроку — только если «доставлено» с подтверждением встречи: подпись покупателя, полученная из рук в руки (ADR 0012);
  // без неё курьер ничего не получит, пока покупатель сам не подтвердит или не решит арбитр
  const quietly: Cond = { all: [{ cosigned: { fact: 'delivered', by: 'carrier', with: 'buyer', near: true } }, { after: { fact: 'delivered', by: 'carrier', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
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
    // полный возврат: магазин не передал заказ к сроку или покупатель отменил заказ до передачи (кто первый в сети)
    refund_all: { any: [
      { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'handed_over', by: 'seller' } }] },
      { all: [{ fact: 'cancel', by: 'buyer' }, { not: { fact: 'handed_over', by: 'seller' } }] },
    ] },
    ...(p.arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}

/**
 * План самовывоза: 0 — магазину, при арбитре 1 — плата арбитру (из залогов сторон).
 * Выдача у прилавка — факт магазина `collected` с подтверждением встречи (ближний канал, ADR 0012, 0026);
 * по сроку без спора выплата идёт только при нём. Полный возврат — если магазин не подготовил заказ (`ready`)
 * к сроку или покупатель не забрал его к сроку самовывоза. «Выдано» без кода покупателя возврату не мешает.
 */
function pickupPlan(arbiter: boolean, pol: PlanPolicy): PlanPublic {
  const handed: Cond = { cosigned: { fact: 'collected', by: 'seller', with: 'buyer', near: true } };
  const settled: Cond = { agree: { fact: 'settlement', by: ['buyer', 'seller'] } };
  const quietly: Cond = { all: [handed, { after: { fact: 'collected', by: 'seller', ms: pol.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const received: Cond = { fact: 'received', by: 'buyer' };
  const release: Cond = { any: [received, quietly, settled, ...(arbiter ? [ruling] : [])] };
  const noDispute: Cond = { any: [received, quietly, settled] };
  const payouts: PlanPublic['payouts'] = [{ to: 'seller', amount_from: [...(arbiter ? [{ fact: 'ruling', by: 'arbiter', field: 'seller' }] : []), { fact: 'settlement', by: 'buyer', field: 'seller' }, { fact: 'picked', by: 'seller', field: 'amount' }], release }];
  if (arbiter) payouts.push({ to: 'arbiter', release: ruling, cancel: noDispute, from_deposits: true });
  const notTaken: Cond[] = [{ not: handed }, { not: received }];
  return {
    payer: 'buyer', payouts, dispute_event: 'disputed', settlement_event: 'settlement',
    refund_all: { any: [
      { all: [{ deadline: { ms: pol.handover_ms } }, { not: { fact: 'ready', by: 'seller' } }, ...notTaken] },
      { all: [{ deadline: { ms: pol.pickup_ms ?? DEFAULT_PICKUP_MS } }, ...notTaken] },
      // покупатель отменил заказ, пока его не выдали
      { all: [{ fact: 'cancel', by: 'buyer' }, ...notTaken] },
    ] },
    ...(arbiter ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  };
}
export type { Did };

// ---------- возврат купленного (commerce/return/v1) ----------
export const RETURN_PROFILE = 'commerce/return/v1';
/** Правила возврата магазина — открыто в его котировке и потому в соглашении покупки: сколько дней после закрытия
 * сделки можно вернуть и сколько ждать, пока покупатель принесёт товар. Весовой товар не возвращается. */
export interface ReturnPolicy { days: number; bring_ms: number }
/** Номер выплаты возврата покупателю. */
export const PAYOUT_RETURN = { buyer: 0 } as const;
/**
 * План возврата: платит магазин. Деньги уходят покупателю, когда он отдал товар у прилавка: факт `handed_back`
 * покупателя с подтверждением встречи магазина (терминал подписал приём по ближнему каналу). Подпись магазина остаётся
 * у покупателя, поэтому магазин не может забрать товар и не вернуть деньги. Не принёс к сроку — деньги магазину назад.
 */
export function returnPlan(bring_ms: number): PlanPublic {
  const back: Cond = { cosigned: { fact: 'handed_back', by: 'buyer', with: 'seller', near: true } };
  return { payer: 'seller', payouts: [{ to: 'buyer', release: back }], refund_all: { all: [{ deadline: { ms: bring_ms } }, { not: back }] } } as PlanPublic;
}
