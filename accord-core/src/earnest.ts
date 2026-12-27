// Задаток и предварительный договор — общее правило плана (spec 05 §Задаток, ADR 0079). Профиль сферы строит свой
// обычный план, а этот помощник превращает его в предварительный договор: при открытии плательщик блокирует только
// задаток, остаток вносит залогом к сроку; получатель задатка вносит встречный задаток. Кто отказался — тот теряет.
// Ядро не знает сфер: что считать исполнением, отказом по вине получателя и «ни по чьей вине», называет профиль.
import type { Cond, AmountSource } from './fulfillment.ts';

export interface EarnestPayout { to: string; release: Cond; cancel?: Cond; from_deposit?: string; from_deposits?: boolean; amount_from?: AmountSource | AmountSource[] }
export interface EarnestPlanShape { payer: string; payouts: EarnestPayout[]; refund_all: Cond; dispute_event?: string; forfeit_from?: AmountSource }

export interface EarnestTerms {
  /** Роль, которой задаток (её выплата основного плана засчитывает его в цену). */
  to: string;
  /** Срок оплаты остатка и срок встречного задатка — от блокировки задатка. */
  due_ms: number; counter_ms: number;
  /** Остаток — сумма выплат плательщика основного плана без задатка; встречный задаток. */
  rest: number; counter: number;
  /** Исполнено для получателя задатка — условие основного плана, по которому он получает свою выплату (без решения арбитра). */
  success: Cond;
  /** Не состоялось ни по чьей вине (отказ ведомства и т. п.). */
  void?: Cond;
  /** Отказ по вине получателя, который назвал профиль (кроме его факта withdraw). */
  fault?: Cond;
}
/** Факты правила: отказ стороны до оплаты остатка; согласие разойтись (agree обеих сторон). */
export const EARNEST_WITHDRAW = 'withdraw';
export const EARNEST_RELEASE = 'release';

/** Сдвинуть все сроки условия: основной план начинается не позже срока оплаты остатка. */
export function shiftDeadlines(c: Cond, ms: number): Cond {
  if ('deadline' in c) return { deadline: { ms: c.deadline.ms + ms } };
  if ('all' in c) return { all: c.all.map(x => shiftDeadlines(x, ms)) };
  if ('any' in c) return { any: c.any.map(x => shiftDeadlines(x, ms)) };
  if ('not' in c) return { not: shiftDeadlines(c.not, ms) };
  return c;
}

/** Номера выплат задатка в плане withEarnest: после выплат основного плана. */
export const earnestPayouts = (mainPayouts: number) => ({ earnest: mainPayouts, counter: mainPayouts + 1 });

export function earnestTermsErrors(t: EarnestTerms): string[] {
  const out: string[] = [];
  for (const k of ['due_ms', 'counter_ms', 'rest', 'counter'] as const) if (!Number.isSafeInteger(t[k]) || t[k] <= 0) out.push(`${k}: целое > 0`);
  if (t.counter_ms >= t.due_ms) out.push('встречный задаток — раньше срока оплаты остатка');
  return out;
}

/**
 * Предварительный договор из плана сферы. Выплаты плательщика основного плана — из его залога (вносит остаток к
 * сроку), сроки сдвинуты на due_ms; добавлены задаток (блокируется при открытии) и встречный задаток (из залога
 * получателя). Обе стороны и сеть получают один и тот же план — сверяют его побайтно, как обычно.
 */
export function withEarnest<P extends EarnestPlanShape>(plan: P, t: EarnestTerms): P {
  const errs = earnestTermsErrors(t);
  if (errs.length) throw new Error(`задаток: ${errs.join('; ')}`);
  const X = plan.payer, R = t.to, sh = (c: Cond) => shiftDeadlines(c, t.due_ms);
  const paid: Cond = { deposited: { by: X, min: t.rest } };
  const counterIn: Cond = { deposited: { by: R, min: t.counter } };
  const withdrew = (r: string): Cond => ({ fact: EARNEST_WITHDRAW, by: r });
  const rOut: Cond = { all: [counterIn, { any: [{ all: [withdrew(R), { not: paid }] }, ...(t.fault ? [sh(t.fault)] : [])] }] };
  const xOut: Cond = { all: [counterIn, { not: paid }, { not: { all: [withdrew(R), { not: paid }] } }, { any: [withdrew(X), { deadline: { ms: t.due_ms } }] }] };
  const voided: Cond = { any: [{ all: [{ deadline: { ms: t.counter_ms } }, { not: counterIn }] }, { agree: { fact: EARNEST_RELEASE, by: [X, R] } }, ...(t.void ? [sh(t.void)] : [])] };
  const ended: Cond = { any: [xOut, rOut, voided] };
  const disputed: Cond | null = plan.dispute_event ? { any: [{ fact: plan.dispute_event, by: X }, { fact: plan.dispute_event, by: R }] } : null;
  const ruling: Cond | null = plan.forfeit_from ? { fact: plan.forfeit_from.fact, by: plan.forfeit_from.by } : null;
  const field = (f: string) => plan.forfeit_from ? { amount_from: [{ fact: plan.forfeit_from.fact, by: plan.forfeit_from.by, field: f }] } : {};
  const or = (...cs: (Cond | null | undefined)[]): Cond => { const xs = cs.filter((c): c is Cond => !!c); return xs.length === 1 ? xs[0]! : { any: xs }; };

  const main = plan.payouts.map(p => {
    const release = sh(p.release), cancel = p.cancel ? sh(p.cancel) : null;
    if (p.from_deposits) return { ...p, release, cancel: or(cancel, disputed ? { all: [{ not: disputed }, ended] } : ended) };
    const own = !p.from_deposit;
    return { ...p, ...(own ? { from_deposit: X } : {}), release, cancel: or(cancel, ended) };
  });
  const success = sh(t.success);
  return {
    ...plan,
    // «всё назад» основного плана — только после оплаты остатка: до неё исход решают правила задатка
    refund_all: or({ all: [sh(plan.refund_all), paid] }, voided),
    payouts: [
      ...main,
      // задаток — получателю: плательщик отказался или исполнено (в счёт цены); назад — отказ получателя, ни по чьей вине
      { to: R, ...field('earnest'), release: or(xOut, success, ruling), cancel: or(rOut, voided) },
      // встречный задаток — плательщику, если отказался получатель; иначе возвращается получателю
      { to: X, from_deposit: R, ...field('counter'), release: or(rOut, ruling), cancel: or(xOut, success, voided) },
    ],
  } as P;
}
