// Профиль bond/v0: залог автора площадке с жалобой через арбитра. Общий для любой площадки, которой нужно, чтобы за
// записью стоял риск автора: объявление на доске (ADR 0018), факт очевидца в новостях (ADR 0020). Не часть фреймворка:
// так можно сделать, но каждая площадка вправе по-своему.
//
// Роли: author — платит залог, host — площадка (индексатор или узел), arbiter — выбран жребием из общих.
//   — Жалоб нет: залог возвращается автору сам — снял запись, площадка отпустила, кончился срок.
//   — Жалоба: площадка решает, стоит ли она дела, вносит плату арбитру своим залогом и сообщает о споре. С этой
//     минуты сам залог не вернётся — до решения арбитра.
//   — Арбитр решает: сколько из залога автора получает площадка (host), чей залог платит арбитру (forfeit).
//     Прав автор — площадка ничего не получает и платит арбитру. Неправ — площадка получает залог автора.
// Отнять залог в одиночку площадка не может: решения арбитра без спора не бывает, а спор стоит ей платы арбитру.
import type { Did, Json } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const BOND_PROFILE = 'bond/v0';
/** Выплаты плана: из залога автора — площадке (по решению), плата арбитру — из залогов сторон. */
export const BOND_PAYOUT = { host: 0, arbiter: 1 } as const;
/** Жалоба площадке на запись, за которой стоит залог. */
export const MT_BOND_COMPLAINT = 'bond.complaint';
export const MT_BOND_COMPLAINT_OK = 'bond.complaint.ok';

export interface Money { amount: number; currency: string }
/** Правила залога площадки: сколько, на какой срок, какой платы арбитру площадка готова рисковать. */
export interface BondRules { deposit: Money; term_ms: number; arbiter_fee_max: number }
/** Что площадка говорит в котировке залога. arbiters — кому из арбитров она доверяет (жребий — среди общих с автором). */
export interface BondQuoteTerms { what: Json; deposit: Money; term_ms: number; arbiters: Did[]; arbiter_fee_max: number; deal_key: Did; pay_to: ShieldedAddress; rules?: Json }

/** Жалоба: о какой записи, что не так, доказательства. Её видит площадка; к арбитру она идёт, если площадка откроет спор. */
export interface Complaint { id: string; from: Did; about: string; bond: string | null; text: string; evidence: string[]; at: string; status: 'new' | 'disputed' | 'upheld' | 'rejected' | 'dismissed' }

export function bondPlan(term_ms: number): PlanPublic {
  const disputed = { fact: 'disputed', by: 'host' };
  const calm = (c: unknown) => ({ all: [c, { not: disputed }] });
  const back = { any: [calm({ fact: 'withdrawn', by: 'author' }), { fact: 'released', by: 'host' }, calm({ deadline: { ms: term_ms } })] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'author',
    payouts: [
      { to: 'host', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'host' }], release: ruling },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: back },
    ],
    refund_all: back,
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** Жребий арбитра для залога: от котировки площадки — ни автор, ни площадка не выбирают сами. */
export const bondSeed = (hostQuote: string) => `bond|${hostQuote}`;
