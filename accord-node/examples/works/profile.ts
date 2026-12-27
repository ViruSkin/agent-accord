// Профиль works/v0 (accord-protocol/spec/domains/works): работы этапами — мастер на дом, удалённая работа. План оплаты по
// этапам (spec 05 §Этапы), акт этапа, допуски по видам работ, жребий арбитра. Одинаков у обеих сторон: копии в
// accord-node/examples/works и accord-agent/examples/works. ADR 0036
import { type HashId, arbiterQuoteFee, hashId, withEarnest, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, blobId,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'works/v0';
/** Плательщик блокирует свои выплаты одной операцией — до 4 строк (spec 12 §Закрытое эскроу): до 4 этапов. */
export const MAX_STAGES = 4;
/**
 * Длинная работа (ADR 0036, перенос строки — ADR 0094): больше MAX_STAGES этапов. Первая сделка — LONG_HEAD этапов и
 * строка продолжения на сумму остальных; остальные (до MAX_STAGES) — сделка продолжения, куда строка переносится
 * прямо из первой. Вся сумма заблокирована с начала работы.
 */
export const LONG_HEAD = MAX_STAGES - 1;
export const MAX_LONG = LONG_HEAD + MAX_STAGES;
/**
 * Гарантия длинной работы — у последнего этапа, то есть в продолжении: удержание едет туда в строке продолжения, этапов
 * продолжения с гарантией — не больше MAX_STAGES - 1. Задаток — в первой сделке, в счёт её первого этапа.
 */
export const nextMax = (warranty?: unknown) => MAX_STAGES - (warranty ? 1 : 0);
export const TRADES = ['plumbing', 'electric', 'gas', 'tiling', 'painting', 'design', 'code', 'text', 'translation'] as const;
export type Trade = typeof TRADES[number];
/** Работы по допуску: в паспорте исполнителя должно быть это утверждение, агент заказчика его проверяет. */
export const PERMIT: Partial<Record<Trade, string>> = { electric: 'permit_electric', gas: 'permit_gas' };

export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };
/**
 * Этап: название, срок сдачи (от блокировки оплаты, накопительно) и срок проверки (молчание заказчика — принято).
 * on_site — **сдача на месте** (ADR 0076): этап сдаётся только встречей заказчика и исполнителя по ближнему каналу под
 * хеш акта; молчанием не принимается.
 */
export interface Stage { title: string; due_ms: number; accept_ms: number; on_site?: true }
/** Акт этапа: что сделано, фото и файлы результата (хеши). Хеш акта — в фактах done_k и accepted_k. */
export interface Act { stage: number; title: string; summary: string; photos: string[]; files: { name: string; id: string }[]; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);
/** Файл результата сходится с актом: тот же отпечаток содержимого (как у файла в хранилище, spec 13 — файл МОЖЕТ лежать там). */
export const fileOk = (a: Act, name: string, data: Uint8Array) => a.files.some(f => f.name === name && f.id === blobId(data));

/** Имя факта этапа k (с нуля): done_1, accepted_1, …; поле решения арбитра — stage_1, … */
/** Гарантия после сдачи (ADR 0042): удержание с последнего этапа держится ms после его сдачи; недостаток исполнитель
 * устраняет за fix_ms. Удержание — своя строка, поэтому с гарантией этапов не больше MAX_STAGES - 1. */
export interface Warranty { ms: number; fix_ms: number }

export const ev = (e: 'done' | 'accepted' | 'stage', k: number) => `${e}_${k + 1}`;

/**
 * План оплаты по этапам (spec 05 §Этапы). Каждый этап — своя выплата исполнителю: освобождается принятием заказчика
 * или молчанием после сдачи (accept_ms), если нет спора. Несданный этап отменяется, если работу остановили или этот
 * либо прежний несданный этап просрочен; сданный этап остановкой не отменяется. Спор замораживает всё невыплаченное,
 * решение арбитра назначает сумму каждому невыплаченному этапу. Выплаченное окончательно.
 */
function worksConds(stages: Stage[]) {
  const disputed = { any: [{ fact: 'disputed', by: 'client' }, { fact: 'disputed', by: 'contractor' }] };
  const stopped = { any: [{ fact: 'stop', by: 'client' }, { fact: 'stop', by: 'contractor' }] };
  // сдача на месте: done_k несёт подтверждение встречи заказчика под хеш акта — это и сдача, и принятие
  const met = (k: number) => ({ cosigned: { fact: ev('done', k), by: 'contractor', with: 'client', near: true } });
  const done = (k: number) => stages[k]!.on_site ? met(k) : { fact: ev('done', k), by: 'contractor' };
  const accepted = (k: number) => stages[k]!.on_site ? met(k) : ({ any: [{ fact: ev('accepted', k), by: 'client' },
    { all: [{ after: { fact: ev('done', k), by: 'contractor', ms: stages[k]!.accept_ms } }, { not: disputed }] }] });
  const overdue = (k: number) => ({ any: stages.slice(0, k + 1).map((s, i) => ({ all: [{ deadline: { ms: s.due_ms } }, { not: done(i) }] })) });
  const dropped = (k: number) => ({ all: [{ not: done(k) }, { not: disputed }, { any: [stopped, overdue(k)] }] });
  return { disputed, stopped, done, accepted, overdue, dropped };
}
/**
 * Строка продолжения (длинная работа): переносится в сделку продолжения после факта `continue` исполнителя (он
 * называет её с хешем плана и ключей). Отменяется — работу остановили, последний этап первой сделки не сдан к сроку,
 * или заказчик не продолжил к сроку `continueBy` (срок сдачи последнего этапа плюс две проверки). Выплата исполнителю —
 * только решением арбитра.
 */
export const continueBy = (stages: Stage[]) => stages.at(-1)!.due_ms + 2 * stages.at(-1)!.accept_ms;
export function worksPlan(stages: Stage[], warranty?: Warranty, next?: boolean): PlanPublic {
  const max = MAX_STAGES - (warranty || next ? 1 : 0);
  if (stages.length < 1 || stages.length > max || (next && warranty)) throw new Error(`этапов от 1 до ${max}`);
  const { disputed, stopped, done, accepted, dropped } = worksConds(stages);
  const ruling = { fact: 'ruling', by: 'arbiter' };
  // удержание на гарантию: после принятия последнего этапа и срока гарантии без претензии; или претензия, исправлено и
  // исправление принято (или молчание после исправления). Не исправил к сроку — заказчику. Последний этап не сдан
  // и работа остановлена или просрочена — тоже заказчику.
  const L = stages.length - 1;
  const defect = { fact: 'defect', by: 'client' }, fixed = { fact: 'fixed', by: 'contractor' };
  const keep = warranty ? {
    release: { any: [
      { all: [accepted(L), { after: { fact: ev('done', L), by: 'contractor', ms: warranty.ms } }, { not: defect }, { not: disputed }] },
      { all: [defect, { any: [{ fact: 'fix_accepted', by: 'client' }, { all: [{ after: { fact: 'fixed', by: 'contractor', ms: stages[L]!.accept_ms } }, { not: disputed }] }] }] },
    ] },
    cancel: { any: [dropped(L), { all: [{ after: { fact: 'defect', by: 'client', ms: warranty.fix_ms } }, { not: fixed }, { not: disputed }] }] },
  } : null;
  const contCancel = { any: [{ all: [stopped, { not: disputed }] }, dropped(L), { all: [{ deadline: { ms: continueBy(stages) } }, { not: disputed }] }] };
  const cont = next ? [{ to: 'contractor', amount_from: { fact: 'ruling', by: 'arbiter', field: 'next' }, release: ruling, cancel: contCancel, move: { fact: 'continue', by: 'contractor' } }] : [];
  const retention = keep ? [{ to: 'contractor', amount_from: { fact: 'ruling', by: 'arbiter', field: 'retention' }, release: { any: [keep.release, ruling] }, cancel: keep.cancel }] : [];
  return {
    payer: 'client',
    payouts: [
      ...stages.map((_, k) => ({ to: 'contractor', amount_from: { fact: 'ruling', by: 'arbiter', field: ev('stage', k) }, release: { any: [accepted(k), ruling] }, cancel: dropped(k) })),
      ...retention,
      ...cont,
      // плата арбитру — из залогов: исполнитель вносит гарантию сразу, заказчик — открывая спор; без спора отменяется,
      // когда каждый этап (и удержание на гарантию) оплачен или отменён
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, ...stages.map((_, k) => ({ any: [accepted(k), dropped(k)] })), ...(keep ? [{ any: [keep.release, keep.cancel] }] : []), ...(next ? [contCancel] : [])] } },
    ],
    refund_all: dropped(0),
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** Выплата арбитру — последняя в плане этапов (с задатком за ней идут задаток и встречный задаток). */
export const arbiterPayout = (t: { stages: Stage[]; warranty?: Warranty; next?: Stage[] }) => t.stages.length + (t.next ? 1 : t.warranty ? 1 : 0);
/** Предварительный договор (ADR 0079): задаток в счёт первого этапа, остаток к сроку, встречный задаток исполнителя. */
export interface EarnestOffer { amount: number; due_ms: number; counter_ms: number }
export function earnestOk(t: { earnest?: EarnestOffer }, p: PricePart): boolean {
  const e = t.earnest;
  return !e || (Number.isSafeInteger(e.amount) && e.amount > 0 && e.amount < p.stages[0]!.amount && Number.isSafeInteger(e.due_ms) && Number.isSafeInteger(e.counter_ms) && e.counter_ms > 0 && e.counter_ms < e.due_ms);
}
/**
 * План заказа. С задатком — предварительный договор: исполнено для исполнителя — принят первый этап; отказ по его вине —
 * остановил работу, не сдав первый этап. Остаток — итог без задатка; первый этап платится за вычетом задатка.
 */
export function contractPlan(t: { stages: Stage[]; warranty?: Warranty; earnest?: EarnestOffer; next?: Stage[] }, total: number): PlanPublic {
  // длинная работа: гарантия — в продолжении, в первой сделке её нет
  const base = worksPlan(t.stages, t.next ? undefined : t.warranty, !!t.next);
  if (!t.earnest) return base;
  const c = worksConds(t.stages);
  return withEarnest(base as never, { to: 'contractor', due_ms: t.earnest.due_ms, counter_ms: t.earnest.counter_ms, rest: total - t.earnest.amount, counter: t.earnest.amount,
    success: c.accepted(0) as never, fault: { all: [{ fact: 'stop', by: 'contractor' }, { not: c.done(0) }] } as never }) as unknown as PlanPublic;
}
/** Строки оплаты этапов (и удержания; у длинной работы — строка продолжения с удержанием): первый — за вычетом задатка. */
export const stageLines = (p: PricePart, earnest?: EarnestOffer) =>
  p.next ? [...p.stages.map((m, k) => k === 0 ? m.amount - (earnest?.amount ?? 0) : m.amount), p.next.reduce((s, m) => s + m.amount, 0) + (p.retention?.amount ?? 0)]
    : [...p.stages.map((m, k) => k === 0 ? m.amount - (earnest?.amount ?? 0) : m.amount), ...(p.retention ? [p.retention.amount] : [])];
/** Сделка продолжения длинной работы: id задаёт исполнитель соглашением; хеш её плана и ключей — в факте continue. */
export const continueTerms = (payment: { plan: unknown; keys: Record<string, Did> }) => hashId({ plan: payment.plan, keys: payment.keys } as unknown as Json);
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- котировка исполнителя ----------

/** Цены этапов запечатаны для заказчика и исполнителя (prices). Паспорт исполнителя — с допуском, если работа по допуску. */
export interface ContractorQuoteTerms {
  trade: Trade; job: string; stages: Stage[]; prices: Json; credential: BundleT;
  /** Гарантия после сдачи; удержание — в prices.retention. */
  warranty?: Warranty;
  /** Предварительный договор: задаток, срок остатка, срок встречного задатка (ADR 0079). */
  earnest?: EarnestOffer;
  /** По итогу обратных торгов заказчика (ADR 0084): лот; итог цен — ставка исполнителя. */
  tender?: string;
  /** Доп. смета к начатой работе (ADR 0042): та же пара сторон и тот же арбитр. */
  change_of?: HashId;
  /** Длинная работа: этапы сделки продолжения (сроки — от её оплаты); цены — в prices.next. */
  next?: Stage[];
  /** Смета сделки продолжения длинной работы: этапы и цены — из первой сделки, арбитр тот же. */
  continues?: HashId;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface PricePart { stages: Money[]; total: Money; retention?: Money; next?: Money[] }
/**
 * Обратные торги (ADR 0084): лот заказчика — что сделать (about), ставка исполнителя — цена всей работы. Цены этапов
 * сметы приводятся к ставке пропорционально; остаток округления — последнему этапу.
 */
export interface TenderAbout { trade: Trade; job: string }
export function scaleTo(prices: Money[], total: number): Money[] {
  const sum = prices.reduce((s, m) => s + m.amount, 0);
  const out = prices.map(m => ({ ...m, amount: Math.max(1, Math.floor(m.amount * total / sum)) }));
  out[out.length - 1]!.amount += total - out.reduce((s, m) => s + m.amount, 0);
  return out;
}
export interface WorksPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

/** Цены сходятся: по одной на этап, одна валюта, итог — сумма (с удержанием на гарантию, если есть). */
export function pricesOk(p: PricePart, stages: Stage[], next?: Stage[]): boolean {
  if (!!p?.next !== !!next || (next && !(p.next!.length === next.length && p.next!.every(m => Number.isSafeInteger(m.amount) && m.amount > 0 && m.currency === p.total.currency)))) return false;
  if (p?.retention && !(Number.isSafeInteger(p.retention.amount) && p.retention.amount > 0 && p.retention.currency === p.total.currency)) return false;
  return Array.isArray(p?.stages) && p.stages.length === stages.length && p.stages.every(m => Number.isSafeInteger(m.amount) && m.amount > 0 && m.currency === p.total.currency)
    && p.stages.reduce((s, m) => s + m.amount, 0) + (p.retention?.amount ?? 0) + (p.next ?? []).reduce((s, m) => s + m.amount, 0) === p.total.amount;
}

// ---------- арбитр (обязателен) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
/** Исполнитель проверяет арбитра: котировки всех общих приложены, выбран тот, кого даёт жребий (в доп. смете — арбитр основной сделки). */
export function checkWorksArbiter(offer: Offer, myQuote: Quote, mine: Did[], parentArbiter?: Did): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as ContractorQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  if (parentArbiter) {
    if (offer.roles.arbiter !== parentArbiter || !fees.has(parentArbiter)) throw new Error('в доп. смете арбитр — тот же, что в основной сделке, с его котировкой');
    return fees.get(parentArbiter)!;
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  if (!pick) throw new Error('без арбитра не работаем, а подходящего общего нет');
  if (offer.roles.arbiter !== pick) throw new Error('арбитр должен быть выбран жребием среди общих');
  if (!mine.includes(pick)) throw new Error('арбитр не из нашего списка');
  return fees.get(pick)!;
}
