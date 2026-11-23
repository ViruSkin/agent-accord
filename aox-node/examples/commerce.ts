// Общее для примеров сферы «торговля» (профиль commerce/v0). Не часть фреймворка.
import { AoxError, pickArbiter, commonArbiters, withinCap, verifyQuote, type TrustFeed, type Json, type Did, type EscrowPlan, type Cond, type AmountSource, type Offer, type Quote, type ArbiterFeeCap } from 'aox-core';

export const PROFILE = 'commerce/v0';
export interface Money { amount: number; currency: string }
export const money = (amount: number, currency: string): Money => ({ amount, currency });
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export type Body = Record<string, Json>;

// План оплаты профиля commerce/v0. Одинаковый у покупателя, магазина, доставки и арбитра:
// каждая сторона строит его сама и сверяет с тем, что в предложении.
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

/** Потолок платы арбитру по умолчанию: не больше 5% от сделки и не больше 1000 ₽. */
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 500, max: 100_000 };

/** Как сторона относится к арбитру: кого принимает, обязателен ли он, сколько готова за него платить. Сообщается в котировке. */
export interface ArbiterPolicy { arbiters: Did[]; require_arbiter: boolean; fee_cap?: ArbiterFeeCap }

/** Жребий: seed — id котировок магазина и доставки, его видят все стороны. */
export const arbiterSeed = (sellerQuote: string, carrierQuote: string) => `${sellerQuote}|${carrierQuote}`;

/**
 * Отсев и жребий — одинаково у всех сторон:
 *  1) общие арбитры — те, что в списках покупателя, магазина и доставки;
 *  2) из них — те, чья плата для этой сделки укладывается в потолки всех трёх;
 *  3) из оставшихся — жребий по id котировок.
 * fees — плата каждого кандидата из его подписанной котировки.
 */
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; total: number; seed: string }): { pool: Did[]; eligible: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => withinCap(input.fees.get(d)!, input.total, c)));
  return { pool, eligible, pick: pickArbiter(eligible, input.seed) };
}

/**
 * Проверить арбитра в предложении. Покупатель обязан приложить подписанные котировки **всех**
 * общих арбитров (terms.arbiter_quotes), чтобы любая сторона могла повторить отсев по плате и жребий.
 * Если подходящих нет, сделка без арбитра допустима, только если никто его не требует. Возвращает плату или null.
 */
export function checkArbiter(offer: Offer, me: ArbiterPolicy): number | null {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote), cq = offer.quotes.find(q => q.id === t.carrier_quote);
  if (!sq || !cq) throw new AoxError('forbidden', 'нет котировок магазина и доставки');
  const st = sq.terms as Body, ct = cq.terms as Body;
  const lists = [(st.arbiters ?? []) as Did[], (ct.arbiters ?? []) as Did[], (t.arbiter_pool ?? []) as Did[]];
  const caps = [st.arbiter_fee_cap, ct.arbiter_fee_cap, t.arbiter_fee_cap].map(c => (c ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap);
  const total = ((st.goods_max_total as unknown as Money).amount) + ((ct.price as unknown as Money).amount);
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new AoxError('forbidden', `котировка арбитра: ${v.errors.join('; ')}`);
    const qt = q.terms as Body;
    if ((qt.total as unknown as Money)?.amount !== total) throw new AoxError('forbidden', 'котировка арбитра — на другую сумму сделки');
    fees.set(q.issuer, (qt.fee as unknown as Money).amount);
  }
  const { pool, pick } = drawArbiter({ lists, caps, fees, total, seed: arbiterSeed(sq.id, cq.id) });
  const missing = pool.filter(d => !fees.has(d));
  if (missing.length) throw new AoxError('forbidden', 'нужны котировки всех общих арбитров — иначе отсев нельзя проверить');
  const arb = offer.roles.arbiter ?? null;
  if (arb !== pick) throw new AoxError('forbidden', pick ? 'арбитр должен быть выбран жребием среди общих с подходящей платой' : 'подходящего общего арбитра нет — сделка без арбитра');
  if (!arb) {
    if (me.require_arbiter || st.require_arbiter || ct.require_arbiter) throw new AoxError('forbidden', 'без арбитра не работаем, а подходящего общего арбитра нет');
    return null;
  }
  if (!me.arbiters.includes(arb)) throw new AoxError('forbidden', 'арбитр не из нашего списка доверенных');
  const aq = offer.quotes.find(q => q.issuer === arb);
  if (!aq || (aq.terms as Body).fee === undefined || ((aq.terms as Body).fee as unknown as Money).amount !== fees.get(arb)) throw new AoxError('forbidden', 'котировка выбранного арбитра не совпадает');
  return fees.get(arb)!;
}

/**
 * Держать список арбитров стороны равным списку аккредитованных сейчас: подписка на журналы
 * доверенных аккредиторов. Новая аккредитация или отзыв — список меняется сразу.
 */
export function followAccreditedArbiters(feed: TrustFeed, list: Did[]): () => void {
  const sync = () => { const now = feed.arbiters().map(a => a.did); list.splice(0, list.length, ...now); };
  sync();
  return feed.onChange(sync);
}

/** Какой страховщик и на каких условиях устраивает магазин (сообщается в котировке магазина). */
export interface InsuranceChoice {
  insurer: Did; url: string; premium_cap: ArbiterFeeCap;
  /** Страховать только заказы от этой суммы (мелочь страховать невыгодно: минимальный взнос больше потолка). */
  min_goods?: number;
}

/**
 * Проверить страховку в предложении — одинаково у всех сторон. Страховка есть, только если магазин
 * назвал страховщика в котировке и в сделке есть арбитр (возмещение — по его решению). Страховщик —
 * отдельный участник: не покупатель, не магазин, не доставка и не арбитр. Возвращает условия или null.
 */
export function checkInsurance(offer: Offer, arbiterFee: number | null): Insurance | null {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote);
  const choice = (sq?.terms as Body | undefined)?.insurance as unknown as InsuranceChoice | undefined;
  const ins = offer.roles.insurer;
  if (!choice || arbiterFee === null) {
    if (ins) throw new AoxError('forbidden', 'страховщик в этой сделке не предусмотрен');
    return null;
  }
  if (ins !== choice.insurer) throw new AoxError('forbidden', 'страховщик должен быть тот, кого назвал магазин');
  if (['buyer', 'seller', 'carrier', 'arbiter'].some(r => offer.roles[r] === ins)) throw new AoxError('forbidden', 'страховщик не может занимать другую роль в сделке');
  const q = offer.quotes.find(x => x.issuer === ins);
  if (!q) throw new AoxError('forbidden', 'нет котировки страховщика');
  const qt = q.terms as Body;
  const coverage = qt.coverage as unknown as Money, premium = qt.premium as unknown as Money;
  const goods = (sq!.terms as Body).goods_max_total as unknown as Money;
  if (qt.insured !== offer.roles.seller || coverage?.amount !== goods.amount || coverage.currency !== goods.currency || premium?.currency !== goods.currency)
    throw new AoxError('forbidden', 'котировка страховщика — не на груз этой сделки');
  if (!withinCap(premium.amount, coverage.amount, choice.premium_cap)) throw new AoxError('forbidden', 'взнос страховщику выше потолка магазина');
  return { premium: premium.amount, coverage: coverage.amount };
}

/** Сколько роль вносит в сделку сразу после блокировки: залог-гарантия (плата арбитру) и выплаты из её залога. */
export function depositFor(plan: EscrowPlan, role: string): number {
  const fee = plan.payouts.find(p => p.to === 'arbiter')?.cap ?? 0;
  const bond = role === 'seller' || role === 'carrier' ? fee : 0;
  return bond + plan.payouts.filter(p => p.from_deposit === role).reduce((s, p) => s + p.cap, 0);
}

// ---------- посылка ----------

/** Упаковка единицы продажи (для весовых — на 1000 единиц меры). */
export interface Package { weight_g: number; length_mm: number; width_mm: number; height_mm: number; fragile?: boolean; storage?: Storage }
export type Storage = 'ambient' | 'cold' | 'frozen';
/** Посылка заказа: её считает магазин, по ней перевозчик называет цену или отказывает. */
export interface Parcel { weight_g: number; volume_cm3: number; max_side_mm: number; fragile: boolean; storage: Storage; max_hours: number | null }
const STORAGE_RANK: Storage[] = ['ambient', 'cold', 'frozen'];

/**
 * Посылка из строк заказа: вес и объём складываются, наибольшая сторона — самая длинная у
 * предметов, хрупкая — если хрупкое хоть что-то, хранение — самое строгое, срок — самый короткий.
 * units — сколько упаковок: для штучных и фасованных — количество, для весовых — кг с допуском.
 */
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

/** Перевозчик в предложении везёт ту посылку, которую посчитал магазин. Проверяют и магазин, и перевозчик. */
export function checkParcel(offer: Offer): void {
  const t = offer.terms as Body;
  const sq = offer.quotes.find(q => q.id === t.seller_quote), cq = offer.quotes.find(q => q.id === t.carrier_quote);
  if (!sq || !cq) throw new AoxError('forbidden', 'нет котировок магазина и доставки');
  if (!same((sq.terms as Body).parcel, (cq.terms as Body).parcel)) throw new AoxError('forbidden', 'перевозчик считал другую посылку, не ту, что магазин');
}
