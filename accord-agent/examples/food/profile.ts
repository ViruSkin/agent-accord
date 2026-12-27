// Профиль food/v0 (accord-protocol/spec/domains/food): еда из ресторанов с доставкой. Составной заказ — несколько кухонь
// и курьер в одном соглашении; атомарность — подтверждением (spec 04 §Составной заказ): пока ВСЕ стороны не подтвердили
// заказ фактом accepted, никто не начинает, а не подтвердили к сроку — деньги назад целиком. После подтверждения каждая
// часть живёт сама: кухня не отдала курьеру к сроку — её часть назад, остальное доезжает. Одинаков у всех сторон:
// копии в accord-node/examples/food и accord-agent/examples/food. ADR 0038
import { hashId, canonicalBytes, toB64u, type Did, type Json, type Credential, type Disclosure, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'food/v0';
/** Кухонь в заказе: плательщик блокирует выплаты одной операцией — до 4 строк, одна из них курьеру. */
export const MAX_KITCHENS = 3;
export const CUISINES = ['thai', 'japanese', 'italian', 'indian', 'burgers', 'vegan', 'desserts', 'coffee'] as const;
export type Cuisine = typeof CUISINES[number];
/** Санитарный допуск кухни — утверждение в её паспорте. */
export const FOOD_LICENSE = 'food_license';
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Роль кухни k (с нуля): kitchen_1, kitchen_2… */
export const kitchenRole = (k: number) => `kitchen_${k + 1}`;
export const ev = (e: string, k: number) => `${e}_${k + 1}`;

/**
 * Сроки от блокировки оплаты: подтвердить заказ всем — accept_ms; отдать курьеру — ready_ms; довезти — deliver_ms.
 */
export interface FoodTiming { accept_ms: number; ready_ms: number; deliver_ms: number;
  /** Обещанный срок доставки (ADR 0045): не вручено ничего к нему — из залога курьера покупателю скидка. */
  promise_ms?: number }

/** Все подтвердили: каждая кухня и курьер — факт accepted. С этого момента заказ состоялся. */
export const committed = (kitchens: number): Cond => ({ all: [...Array.from({ length: kitchens }, (_, k) => ({ fact: 'accepted', by: kitchenRole(k) })), { fact: 'accepted', by: 'courier' }] });

/**
 * План: выплата каждой кухне и курьеру.
 * - кухне k — когда курьер вручил её пакет покупателю (delivered_k, встреча с покупателем под акт пакета) или когда
 *   курьер забрал пакет (picked_k) и прошёл срок доставки: дальше пакет — забота курьера;
 * - часть кухни k отменяется, если пакет не забран к сроку готовности;
 * - курьеру — когда вручён хоть один пакет; отменяется, если к сроку доставки не вручено ничего;
 * - всё назад — если к сроку подтверждения не все подтвердили.
 */
export function foodPlan(kitchens: number, t: FoodTiming): PlanPublic {
  const delivered = (k: number): Cond => ({ cosigned: { fact: ev('delivered', k), by: 'courier', with: 'buyer', near: true } });
  const picked = (k: number): Cond => ({ fact: ev('picked', k), by: 'courier' });
  const ks = Array.from({ length: kitchens }, (_, k) => k);
  return {
    payer: 'buyer',
    payouts: [
      ...ks.map(k => ({ to: kitchenRole(k), release: { any: [delivered(k), { all: [picked(k), { deadline: { ms: t.deliver_ms } }] }] },
        cancel: { all: [{ deadline: { ms: t.ready_ms } }, { not: picked(k) }] } })),
      { to: 'courier', release: { any: ks.map(delivered) }, cancel: { all: [{ deadline: { ms: t.deliver_ms } }, ...ks.map(k => ({ not: delivered(k) }))] } },
      // скидка за опоздание: курьер что-то забрал, но к обещанному сроку не вручил ничего — его залог покупателю
      ...(t.promise_ms ? [{ to: 'buyer', from_deposit: 'courier',
        release: { all: [{ deadline: { ms: t.promise_ms } }, { any: ks.map(picked) }, ...ks.map(k => ({ not: delivered(k) }))] },
        cancel: { any: [...ks.map(delivered), { all: [{ deadline: { ms: t.accept_ms } }, { not: committed(kitchens) }] }, { all: [{ deadline: { ms: t.ready_ms } }, ...ks.map(k => ({ not: picked(k) }))] }] } }] : []),
    ],
    refund_all: { all: [{ deadline: { ms: t.accept_ms } }, { not: committed(kitchens) }] },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Пакет кухни: что внутри и пломба. Хеш пакета — в фактах «забрал» и «вручил»; покупатель подтверждает встречу под него. */
export interface Bag { part: number; kitchen: Did; items: { code: string; qty: number }[]; seal: string; at: string }
export const bagHash = (b: Bag): string => hashId(b as unknown as Json);

// ---------- котировки ----------

export interface Item { code: string; qty: number }
/** Кухня: цены позиций и итог запечатаны для покупателя и кухни; санитарный допуск — в паспорте. */
export interface KitchenQuoteTerms { items: Item[]; price: Json; cook_ms: number; credential: BundleT; location: Geo; deal_key: Did; pay_to: ShieldedAddress }
export interface KitchenPrice { lines: { code: string; qty: number; each: Money }[]; total: Money }
/** Курьер: цена запечатана для покупателя и курьера; адрес — только курьеру. */
export interface CourierQuoteTerms { pickups: number; price: Json; deal_key: Did; pay_to: ShieldedAddress;
  /** Скидка за опоздание (запечатана для покупателя и курьера, Money) и сколько курьеру нужно от готовности до вручения. */
  late_fee?: Json; ride_ms?: number }
/** Индекс строки скидки за опоздание: после кухонь и курьера. */
export const latePayout = (kitchens: number) => kitchens + 1;
export interface FoodPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** Роль этой стороны в предложении (кухня может быть kitchen_1 или kitchen_2). */
export const myRole = (roles: Record<string, Did>, me: Did) => Object.entries(roles).filter(([, d]) => d === me).map(([r]) => r);
export const kitchensIn = (roles: Record<string, Did>) => Object.keys(roles).filter(r => /^kitchen_\d+$/.test(r)).length;
