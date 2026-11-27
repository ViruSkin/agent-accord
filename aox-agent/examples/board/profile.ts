// Профиль сферы «доска объявлений» (board/v0, ADR 0018): объявления людей и организаций на площадках, залог за
// объявление, сделка между людьми — безопасная (оплата в эскроу, передача на встрече по коду) или напрямую (площадка
// только сводит, расчёт вне сети). Не часть фреймворка: так можно сделать, но каждая площадка вправе по-своему.
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'board/v0';
export const SCHEMA = 'board';
export const LISTING = 'board.listing';

export interface Money { amount: number; currency: string }
/** Как сделка проходит: safe — оплата в эскроу сети до встречи; direct — площадка свела, расчёт сами. */
export type DealMode = 'safe' | 'direct';

/** Объявление — запись в журнале автора (не в сети). Площадка хранит копию и решает, показывать ли. */
export interface Listing {
  code: string;
  title: string;
  text?: string;
  price: Money;
  /** Где примерно встретиться (не точный адрес). */
  zone?: { lat_e6: number; lon_e6: number };
  /** Якорь объекта: номер, по которому вещь опознаётся независимо от фото и текста (схема:номер). */
  object?: string;
  deals: DealMode[];
  /** Сделка залога с площадкой (bond/v0): пока залог заблокирован, объявление показывают. */
  deposit: string;
  status: 'active' | 'closed';
  until: string;
}

/** Правила площадки, которые автор видит до размещения. */
/** arbiter_fee_max — какую плату арбитру площадка готова рисковать, открывая спор по жалобе. */
export interface BoardRules { max_active: number; max_per_hour: number; deposit: Money; listing_ms: number; arbiter_fee_max: number }

/** Залог за объявление — общий профиль bond/v0 (aox-agent/examples/bond): вернётся сам, потерять — только по решению арбитра. */

/** Сроки безопасной сделки. */
export interface SaleTimes { meet_ms: number; confirm_ms: number }
export const DEFAULT_SALE: SaleTimes = { meet_ms: 3 * 86_400_000, confirm_ms: 86_400_000 };

/**
 * План безопасной сделки: покупатель блокирует цену; продавец получает её, когда покупатель подтвердил получение или
 * когда передача на встрече подтверждена кодом покупателя (handed, cosigned) и после неё прошло confirm_ms без спора.
 * Встречи не было к сроку — всё назад покупателю. Спор покупателя (вещь не та, сломана) — к арбитру, выбранному жребием:
 * он решает, сколько получает продавец (остаток — покупателю), а плату ему вносит каждая сторона залогом, платит
 * проигравший.
 */
export function salePlan(t: SaleTimes = DEFAULT_SALE): PlanPublic {
  const handed = { cosigned: { fact: 'handed', by: 'seller', with: 'buyer' } };
  const received = { fact: 'received', by: 'buyer' };
  const quietly = { all: [handed, { after: { fact: 'handed', by: 'seller', ms: t.confirm_ms } }, { not: { fact: 'disputed', by: 'buyer' } }] };
  const settled = { agree: { fact: 'settlement', by: ['buyer', 'seller'] } };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'buyer', dispute_event: 'disputed', settlement_event: 'settlement',
    payouts: [
      { to: 'seller', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'seller' }, { fact: 'settlement', by: 'buyer', field: 'seller' }], release: { any: [received, quietly, settled, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [received, quietly, settled] } },
    ],
    refund_all: { all: [{ deadline: { ms: t.meet_ms } }, { not: handed }, { not: received }] },
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** Выплаты безопасной сделки. */
export const SALE_PAYOUT = { seller: 0, arbiter: 1 } as const;
/** Жребий арбитра сделки: от котировки продавца — ни продавец, ни покупатель не выбирают сами. */
export const saleSeed = (sellerQuote: string) => `sale|${sellerQuote}`;
/** Потолок платы арбитру по умолчанию — десятая часть цены. */
export const saleFeeMax = (price: number) => Math.floor(price / 10);

/** Что продавец говорит в котировке сделки. */
export interface SaleQuoteTerms {
  what: { listing: string; title: string; price: Money }; deal: DealMode; deal_key: string; pay_to: ShieldedAddress | null; times: SaleTimes;
  /** Безопасная сделка: арбитры, которым доверяет продавец, и сколько он готов платить арбитру, если проиграет спор. */
  arbiters?: string[]; arbiter_fee_max?: number;
}
