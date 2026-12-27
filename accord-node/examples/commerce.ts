// Общее для примеров сферы «торговля» (профиль commerce/v1). Не часть фреймворка.
// Каждая сторона видит только свою часть (spec 04): состав и цены — покупатель и магазин, цену доставки —
// покупатель и курьер, адрес — курьер. Оплата — закрытое эскроу сети Accord (ADR 0009 п. 21): в плане нет сумм,
// суммы — в строках, открытия которых получают только их получатели.
import { arbiterQuoteFee, AccordError, pickArbiter, commonArbiters, verifyQuote, withinCap, seal, unseal, isSealed, type TrustFeed, type Json, type Did, type Cond, type AmountSource, type Offer, type Quote, type ArbiterFeeCap, type KeyPair } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';

export const PROFILE = 'commerce/v1';
export interface Money { amount: number; currency: string }
export const money = (amount: number, currency: string): Money => ({ amount, currency });
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export type Body = Record<string, Json>;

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

/** Как покупатель получает заказ: доставка (с перевозчиком) или самовывоз из точки магазина. */
export type Fulfillment = 'delivery' | 'pickup';
export const fulfillmentOf = (offer: Offer): Fulfillment => (offer.terms as Body).fulfillment === 'pickup' ? 'pickup' : 'delivery';

/** Номера выплат плана — одинаковые у всех сторон. */
export const PAYOUT = { seller: 0, carrier: 1, arbiter: 2, premium: 3, indemnity: 4 } as const;
/** Номера выплат плана самовывоза: перевозчика и страховки груза нет. */
export const PAYOUT_PICKUP = { seller: 0, arbiter: 1 } as const;
export const arbiterPayout = (f: Fulfillment) => f === 'pickup' ? PAYOUT_PICKUP.arbiter : PAYOUT.arbiter;

/**
 * План оплаты commerce/v1 — без сумм: каждая сторона строит его сама и сверяет целиком.
 * Выплаты: 0 — магазину (из блокировки покупателя), 1 — доставке (оттуда же); при арбитре 2 — плата
 * арбитру (из залогов сторон, платит проигравшая); при страховке 3 — взнос страховщику (залог магазина),
 * 4 — возмещение магазину (залог страховщика, только по решению арбитра).
 * Залоги не входят в условия плана: их проверяют те, кому они нужны (магазин не передаёт товар без покрытия).
 */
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
export const samePlan = (a: PlanPublic, b: PlanPublic) => same(a, b);

/** Оплата в условиях соглашения: закрытое эскроу сети. */
export interface ChainPayment {
  mode: 'chain-escrow';
  /** Сеть: did, которым её называют соглашения (genesis.ledger), и узел для подключения. */
  chain: Did; chain_url: string; currency: string;
  plan: PlanPublic;
  /** Одноразовые ключи ролей этой сделки — из котировок сторон (покупатель — свой). */
  keys: Record<string, Did>;
  /** Закрытые адреса для выплат — из котировок сторон. */
  pay_to: Record<string, ShieldedAddress>;
}

/** Что сторона сообщает в котировке для оплаты через сеть: ключ сделки и закрытый адрес. */
export interface ChainQuoteTerms { deal_key: Did; pay_to: ShieldedAddress }

/** Проверить оплату в предложении — одинаково у всех сторон: сеть доверенная, план по профилю, наш ключ и адрес — наши. */
export function checkPayment(offer: Offer, me: { role: string; quote: Quote | null; chains: Did[]; policy: PlanPolicy; arbiter: boolean; insurance: boolean; ownKey?: Did; ownPayTo?: ShieldedAddress }): ChainPayment {
  const p = (offer.terms as Body).payment as unknown as ChainPayment;
  if (!p || p.mode !== 'chain-escrow' || !me.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата должна идти через доверенную сеть Accord (закрытое эскроу)');
  if (!samePlan(p.plan, commercePlan({ arbiter: me.arbiter, insurance: me.insurance, policy: me.policy, pickup: fulfillmentOf(offer) === 'pickup' }))) throw new AccordError('forbidden', 'план оплаты не соответствует профилю commerce/v1');
  const roles = Object.keys(offer.roles).sort();
  if (!same(Object.keys(p.keys ?? {}).sort(), roles)) throw new AccordError('forbidden', 'ключи сделки — по одному на роль');
  const qt = me.quote?.terms as unknown as ChainQuoteTerms | undefined;
  const key = me.ownKey ?? qt?.deal_key, payTo = me.ownPayTo ?? qt?.pay_to;
  if (p.keys[me.role] !== key) throw new AccordError('forbidden', 'ключ нашей роли не тот, что в нашей котировке');
  if (payTo && !same(p.pay_to?.[me.role], payTo)) throw new AccordError('forbidden', 'адрес выплат нашей роли не тот, что в нашей котировке');
  return p;
}

// ---------- запечатанные части ----------

/** Открыть запечатанное своим ключом; null — не для нас. */
export async function openPart<T>(x: unknown, keys: KeyPair): Promise<T | null> {
  if (!isSealed(x)) return null;
  try { return await unseal(x, keys) as T; } catch { return null; }
}
export const sealFor = (value: Json, to: Did[]) => seal(value, [...new Set(to)]) as unknown as Promise<Json>;

/** Состав и цены магазина (в котировке и в соглашении). */
export interface GoodsPart { items: Body[]; goods_total: Money; goods_max_total: Money }

// ---------- арбитр ----------

/** Потолок платы арбитру по умолчанию: не больше 1000 ฿ (абсолютный — его может проверить каждая сторона, не зная суммы сделки). */
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 500, max: 100_000 };
export interface ArbiterPolicy { arbiters: Did[]; require_arbiter: boolean; fee_cap?: ArbiterFeeCap }
/** Зерно жребия: id котировок магазина и доставки; при самовывозе доставки нет — вместо неё слово pickup. */
export const arbiterSeed = (sellerQuote: string, carrierQuote: string | null) => `${sellerQuote}|${carrierQuote ?? 'pickup'}`;

/**
 * Отсев и жребий — одинаково у всех сторон: общие арбитры → чья плата не больше потолка (max) каждой
 * стороны → жребий по id котировок. Сумму сделки знать не нужно.
 */
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; eligible: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, eligible, pick: pickArbiter(eligible, input.seed) };
}

/** Проверить арбитра в предложении (котировки всех общих арбитров приложены). Возвращает плату или null. */
export function checkArbiter(offer: Offer, me: ArbiterPolicy): number | null {
  const t = offer.terms as Body;
  const pickup = fulfillmentOf(offer) === 'pickup';
  const sq = offer.quotes.find(q => q.id === t.seller_quote), cq = pickup ? null : offer.quotes.find(q => q.id === t.carrier_quote);
  if (!sq || (!pickup && !cq)) throw new AccordError('forbidden', pickup ? 'нет котировки магазина' : 'нет котировок магазина и доставки');
  const st = sq.terms as Body, ct = (cq?.terms ?? null) as Body | null;
  const lists = [(st.arbiters ?? []) as Did[], ...(ct ? [(ct.arbiters ?? []) as Did[]] : []), (t.arbiter_pool ?? []) as Did[]];
  const caps = [st.arbiter_fee_cap, ...(ct ? [ct.arbiter_fee_cap] : []), t.arbiter_fee_cap].map(c => (c ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap);
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new AccordError('forbidden', `котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists, caps, fees, seed: arbiterSeed(sq.id, cq?.id ?? null) });
  if (pool.some(d => !fees.has(d))) throw new AccordError('forbidden', 'нужны котировки всех общих арбитров — иначе отсев нельзя проверить');
  const arb = offer.roles.arbiter ?? null;
  if (arb !== pick) throw new AccordError('forbidden', pick ? 'арбитр должен быть выбран жребием среди общих с подходящей платой' : 'подходящего общего арбитра нет — сделка без арбитра');
  if (!arb) {
    if (me.require_arbiter || st.require_arbiter || ct?.require_arbiter) throw new AccordError('forbidden', 'без арбитра не работаем, а подходящего общего арбитра нет');
    return null;
  }
  if (!me.arbiters.includes(arb)) throw new AccordError('forbidden', 'арбитр не из нашего списка доверенных');
  return fees.get(arb)!;
}

export function followAccreditedArbiters(feed: TrustFeed, list: Did[]): () => void {
  const sync = () => { const now = feed.arbiters().map(a => a.did); list.splice(0, list.length, ...now); };
  sync();
  return feed.onChange(sync);
}

// ---------- страховка ----------

export interface InsuranceChoice { insurer: Did; url: string; premium_cap: ArbiterFeeCap; min_goods?: number }
/** Условия страховки из котировки страховщика (запечатаны для покупателя, страховщика и магазина). */
export interface InsurancePart { coverage: Money; premium: Money }

/**
 * Страховка в предложении: есть, только если магазин назвал страховщика и в сделке есть арбитр.
 * keys — если сторона может открыть котировку страховщика (покупатель, магазин, страховщик), проверяются
 * и суммы: покрытие = стоимость груза, взнос в пределах потолка магазина. Курьер проверяет только участника.
 */
export async function checkInsurance(offer: Offer, arbiterFee: number | null, keys: KeyPair | null, goods: Money | null): Promise<InsurancePart | null> {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote);
  const choice = (sq?.terms as Body | undefined)?.insurance as unknown as InsuranceChoice | undefined;
  const ins = offer.roles.insurer;
  // страхуется груз в доставке: при самовывозе страховки нет
  if (!choice || arbiterFee === null || fulfillmentOf(offer) === 'pickup') {
    if (ins) throw new AccordError('forbidden', 'страховщик в этой сделке не предусмотрен');
    return null;
  }
  if (ins !== choice.insurer) throw new AccordError('forbidden', 'страховщик должен быть тот, кого назвал магазин');
  if (['buyer', 'seller', 'carrier', 'arbiter'].some(r => offer.roles[r] === ins)) throw new AccordError('forbidden', 'страховщик не может занимать другую роль в сделке');
  const q = offer.quotes.find(x => x.issuer === ins);
  if (!q) throw new AccordError('forbidden', 'нет котировки страховщика');
  if ((q.terms as Body).insured !== offer.roles.seller) throw new AccordError('forbidden', 'котировка страховщика — не на этот магазин');
  if (!keys) return null;
  const part = await openPart<InsurancePart>((q.terms as Body).sealed, keys);
  if (!part) throw new AccordError('forbidden', 'условия страховки не открываются нашим ключом');
  if (goods && (part.coverage.amount !== goods.amount || part.coverage.currency !== goods.currency)) throw new AccordError('forbidden', 'покрытие не равно стоимости груза');
  if (!withinCap(part.premium.amount, part.coverage.amount, choice.premium_cap)) throw new AccordError('forbidden', 'взнос страховщику выше потолка магазина');
  return part;
}

// ---------- посылка ----------

export interface Package { weight_g: number; length_mm: number; width_mm: number; height_mm: number; fragile?: boolean; storage?: Storage }
export type Storage = 'ambient' | 'cold' | 'frozen';
export interface Parcel { weight_g: number; volume_cm3: number; max_side_mm: number; fragile: boolean; storage: Storage; max_hours: number | null }
const STORAGE_RANK: Storage[] = ['ambient', 'cold', 'frozen'];

export function parcelOf(lines: { pkg: Package; units: number; max_hours?: number }[]): Parcel {
  let weight = 0, volume = 0, side = 0, fragile = false, storage: Storage = 'ambient', hours: number | null = null;
  for (const { pkg, units, max_hours } of lines) {
    weight += Math.ceil(pkg.weight_g * units);
    volume += Math.ceil(pkg.length_mm * pkg.width_mm * pkg.height_mm * units / 1000);
    side = Math.max(side, pkg.length_mm, pkg.width_mm, pkg.height_mm);
    fragile ||= !!pkg.fragile;
    if (pkg.storage && STORAGE_RANK.indexOf(pkg.storage) > STORAGE_RANK.indexOf(storage)) storage = pkg.storage;
    if (max_hours) hours = hours === null ? max_hours : Math.min(hours, max_hours);
  }
  return { weight_g: weight, volume_cm3: volume, max_side_mm: side, fragile, storage, max_hours: hours };
}

/** Перевозчик везёт ту посылку, которую посчитал магазин (посылка в котировках открыта). */
export function checkParcel(offer: Offer): void {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote), cq = offer.quotes.find(q => q.id === t.carrier_quote);
  if (!sq || !cq) throw new AccordError('forbidden', 'нет котировок магазина и доставки');
  if (!same((sq.terms as Body).parcel, (cq.terms as Body).parcel)) throw new AccordError('forbidden', 'перевозчик считал другую посылку, не ту, что магазин');
}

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
