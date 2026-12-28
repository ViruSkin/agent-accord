// Факты исполнения и условия выплат (эскроу). spec: 05
import { canonicalBytes, assertAccordJson, hashId, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { rolesOf, type Offer } from './agreement.ts';
import { isAssetCode } from './asset.ts';

export const FACT_SIG_DOMAIN = 'accord/fact/v0\n';

// ---------- факт исполнения ----------

export interface UnsignedFact {
  v: 0;
  agreement: HashId;
  party: Did;
  role: string;     // в какой роли участник это утверждает
  event: string;    // что произошло — словарь задаёт профиль сферы
  data: Json;       // подробности (например, фактическая сумма)
  at: string;       // время по часам участника
}
export interface Fact extends UnsignedFact { sig: string }

const FACT_FIELDS = ['v', 'agreement', 'party', 'role', 'event', 'data', 'at'] as const;
const EVENT_RE = /^[a-z][a-z0-9_]*$/;

export function factSigningBytes(f: UnsignedFact): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of FACT_FIELDS) u[k] = f[k];
  return concat(utf8(FACT_SIG_DOMAIN), canonicalBytes(u));
}

export function signFact(keys: KeyPair, input: { agreement: HashId; role: string; event: string; data?: Json; now?: Date }): Fact {
  if (!EVENT_RE.test(input.event)) throw new TypeError('event: [a-z][a-z0-9_]*');
  const data = input.data ?? null;
  assertAccordJson(data);
  const u: UnsignedFact = { v: 0, agreement: input.agreement, party: keys.did, role: input.role, event: input.event, data, at: (input.now ?? new Date()).toISOString() };
  return { ...u, sig: toB64u(signBytes(keys, factSigningBytes(u))) };
}

/** Проверка факта по соглашению: подпись и то, что участник действительно занимает эту роль. */
export function verifyFact(raw: unknown, offer: Offer, agreementId: HashId): string[] {
  const f = raw as Fact;
  if (typeof raw !== 'object' || raw === null) return ['факт — объект'];
  for (const k of Object.keys(f)) if (![...FACT_FIELDS, 'sig'].includes(k as never)) return [`${k}: лишнее поле`];
  if (f.v !== 0 || !isDid(f.party) || typeof f.role !== 'string' || typeof f.event !== 'string' || !EVENT_RE.test(f.event)) return ['структура факта'];
  if (f.agreement !== agreementId) return ['факт о другом соглашении'];
  if (!rolesOf(offer, f.party).includes(f.role)) return ['участник не занимает эту роль'];
  let sig: Uint8Array;
  try { sig = fromB64u(f.sig); } catch { return ['sig']; }
  if (!verifyBytes(f.party, sig, factSigningBytes(f))) return ['подпись факта не сходится'];
  return [];
}

// ---------- условия ----------

/** Язык условий выплат. Время отсчитывается по часам леджера (когда он получил факт). */
export type Cond =
  | { fact: string; by: string }                              // есть факт event от роли
  | { all: Cond[] } | { any: Cond[] } | { not: Cond }
  | { after: { fact: string; by: string; ms: number } }       // прошло ms с момента факта
  | { deadline: { ms: number } }                               // прошло ms с блокировки средств
  | { agree: { fact: string; by: string[] } }                  // все роли подписали факт с одинаковыми данными
  /** Роль внесла в сделку залог не меньше min; commit — скрытое условие (хеш суммы, валюты и соли): засчитываются только залоги, доказанно ему отвечающие (ADR 0087). */
  | { deposited: { by: string; min: number; commit?: string } }
  /** Факт роли by с подтверждением встречи от роли with (сеть проверила подпись при приёме). near — только полученное по ближнему каналу (ADR 0026). */
  | { cosigned: { fact: string; by: string; with: string; near?: boolean } }
  /**
   * Итог группы сети (spec 12 §Группы, ADR 0088): reached — к моменту решения в группе не меньше min сделок, допущенных
   * её организатором, и эта сделка среди них; failed — группа решена, а порог не набран или сделка в неё не допущена.
   */
  | { group: { id: string; outcome: 'reached' | 'failed' } }
  /** Наступило время at по часам сети (мс от эпохи): общий для всех сделок срок, например конец тура. */
  | { time: { at: number } };

/** Итоги групп, на которые ссылается план, для этой сделки: id → reached, failed или null (ещё не решена). */
export type GroupOutcomes = Record<string, 'reached' | 'failed' | null>;

export interface AmountSource { fact: string; by: string; field: string }

export interface Payout {
  to: string;            // роль получателя
  cap: number;           // максимум, в минимальных единицах
  /**
   * Сумма из факта: целое поле data[field] факта event от роли by, но не больше cap.
   * Можно дать список — действует первый источник, факт которого есть (например, сначала
   * решение арбитра, потом фактическая сумма продавца). Нет ни одного факта — cap.
   */
  amount_from?: AmountSource | AmountSource[];
  release: Cond;
  /** Выплата отменяется (не нужна), если выполнилось это раньше release. Например, плата арбитру без спора. */
  cancel?: Cond;
  /**
   * Выплата из залогов сторон, внесённых по ходу сделки (например, плата арбитру — её вносит открывший спор).
   * Не входит в сумму, которую плательщик блокирует при открытии эскроу.
   */
  from_deposits?: boolean;
  /**
   * Выплата из залога конкретной роли (например, страховое возмещение — из депозита страховщика,
   * страховой взнос — из залога застрахованного). Не больше внесённого этой ролью; при закрытии
   * залог этой роли возвращается за вычетом таких выплат. Не входит в блокировку плательщика.
   */
  from_deposit?: string;
}

export interface EscrowPlan {
  mode: 'escrow';
  ledger: Did;
  ledger_url?: string;   // подсказка, где искать леджер
  payer: string;         // роль плательщика
  currency: string;
  payouts: Payout[];
  /** Если выполнилось до первой выплаты — всё возвращается плательщику. */
  refund_all: Cond;
  /**
   * Залоги сторон в сделке (например, плата арбитру при споре) возвращаются внёсшим, кроме ролей,
   * перечисленных в этом поле факта (например, решения арбитра: forfeit = ["seller"]).
   */
  forfeit_from?: AmountSource;
  /** Каким событием сфера называет спор и мировой исход — для справки о закрытии (раздел 07). */
  dispute_event?: string;
  settlement_event?: string;
}

/** Сколько плательщик блокирует при открытии: сумма выплат, кроме тех, что из залогов. */
export const planTotal = (p: EscrowPlan): number => p.payouts.filter(x => !x.from_deposits && x.from_deposit === undefined).reduce((s, x) => s + x.cap, 0);

function condErrors(c: unknown, path: string, roles: Set<string>, out: string[]): void {
  if (typeof c !== 'object' || c === null || Array.isArray(c)) { out.push(`${path}: условие`); return; }
  const o = c as Record<string, unknown>;
  const role = (r: unknown) => { if (typeof r !== 'string' || !roles.has(r)) out.push(`${path}: роль ${String(r)} не из соглашения`); };
  const keys = Object.keys(o).sort().join(',');
  if (keys === 'by,fact') { if (typeof o.fact !== 'string') out.push(`${path}.fact`); role(o.by); return; }
  if (keys === 'all' || keys === 'any') {
    const v = o[keys];
    if (!Array.isArray(v)) out.push(`${path}.${keys}: список`); else v.forEach((x, i) => condErrors(x, `${path}.${keys}[${i}]`, roles, out));
    return;
  }
  if (keys === 'not') { condErrors(o.not, `${path}.not`, roles, out); return; }
  if (keys === 'after') {
    const v = o.after as Record<string, unknown> | null;
    if (typeof v?.fact !== 'string' || !Number.isSafeInteger(v.ms) || (v.ms as number) < 0) out.push(`${path}.after: { fact, by, ms }`);
    role(v?.by);
    return;
  }
  if (keys === 'agree') {
    const v = o.agree as Record<string, unknown> | null;
    if (typeof v?.fact !== 'string' || !Array.isArray(v.by) || v.by.length < 2) out.push(`${path}.agree: { fact, by: [роль, роль, …] }`);
    else (v.by as unknown[]).forEach(role);
    return;
  }
  if (keys === 'deposited') {
    const v = o.deposited as Record<string, unknown> | null;
    if (!Number.isSafeInteger(v?.min) || (v!.min as number) < 0) out.push(`${path}.deposited: { by, min, commit? }`);
    if (v?.commit !== undefined && (typeof v.commit !== 'string' || !/^0x[0-9a-f]{64}$/.test(v.commit) || /^0x0+$/.test(v.commit))) out.push(`${path}.deposited.commit: хеш условия (0x…, 64 знака)`);
    role(v?.by);
    return;
  }
  if (keys === 'cosigned') {
    const v = o.cosigned as Record<string, unknown> | null;
    if (typeof v?.fact !== 'string') out.push(`${path}.cosigned: { fact, by, with, near? }`);
    if (v?.near !== undefined && typeof v.near !== 'boolean') out.push(`${path}.cosigned.near: boolean`);
    role(v?.by); role(v?.with);
    return;
  }
  if (keys === 'group') {
    const v = o.group as Record<string, unknown> | null;
    if (typeof v?.id !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v.id) || (v.outcome !== 'reached' && v.outcome !== 'failed')) out.push(`${path}.group: { id, outcome: reached | failed }`);
    return;
  }
  if (keys === 'time') {
    const v = o.time as Record<string, unknown> | null;
    if (!Number.isSafeInteger(v?.at) || (v!.at as number) <= 0) out.push(`${path}.time: { at }`);
    return;
  }
  if (keys === 'deadline') {
    const v = o.deadline as Record<string, unknown> | null;
    if (!Number.isSafeInteger(v?.ms) || (v!.ms as number) < 0) out.push(`${path}.deadline: { ms }`);
    return;
  }
  out.push(`${path}: неизвестное условие ${keys}`);
}

export function planErrors(p: unknown, offer: Offer): string[] {
  const out: string[] = [];
  const x = p as EscrowPlan;
  if (typeof p !== 'object' || p === null || x.mode !== 'escrow') return ['payment: ожидается { mode: "escrow", … }'];
  const roles = new Set(Object.keys(offer.roles));
  if (!isDid(x.ledger)) out.push('ledger: did');
  if (!roles.has(x.payer)) out.push('payer: роль из соглашения');
  if (!isAssetCode(x.currency)) out.push('currency');
  if (!Array.isArray(x.payouts) || !x.payouts.length) out.push('payouts: непустой список');
  else x.payouts.forEach((po, i) => {
    if (!roles.has(po.to)) out.push(`payouts[${i}].to: роль из соглашения`);
    if (!Number.isSafeInteger(po.cap) || po.cap < 0) out.push(`payouts[${i}].cap: целое ≥ 0`);
    if (po.amount_from !== undefined) {
      const src = Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from];
      if (!src.length || src.some(s => typeof s?.fact !== 'string' || !roles.has(s.by) || typeof s.field !== 'string')) out.push(`payouts[${i}].amount_from`);
    }
    condErrors(po.release, `payouts[${i}].release`, roles, out);
    if (po.cancel !== undefined) condErrors(po.cancel, `payouts[${i}].cancel`, roles, out);
    if (po.from_deposits !== undefined && typeof po.from_deposits !== 'boolean') out.push(`payouts[${i}].from_deposits`);
    if (po.from_deposit !== undefined && (typeof po.from_deposit !== 'string' || !roles.has(po.from_deposit))) out.push(`payouts[${i}].from_deposit: роль из соглашения`);
    if (po.from_deposit !== undefined && po.from_deposits) out.push(`payouts[${i}]: from_deposit и from_deposits вместе`);
  });
  condErrors(x.refund_all, 'refund_all', roles, out);
  if (x.forfeit_from !== undefined && (typeof x.forfeit_from?.fact !== 'string' || !roles.has(x.forfeit_from.by) || typeof x.forfeit_from.field !== 'string')) out.push('forfeit_from');
  return out;
}

/** Факт, как его видит леджер: с моментом получения. */
export interface ReceivedFact { fact: Fact; received_at: number }

// порядок фактов — порядок, в котором их получил леджер (при равном времени тоже однозначен)
function lastFact(facts: ReceivedFact[], event: string, role: string): ReceivedFact | undefined {
  return facts.filter(f => f.fact.event === event && f.fact.role === role).at(-1);
}

function firstFact(facts: ReceivedFact[], event: string, role: string): ReceivedFact | undefined {
  return facts.find(f => f.fact.event === event && f.fact.role === role);
}

/** Группы, на которые ссылаются условия (spec 12 §Группы). */
export function groupRefs(c: Cond | undefined, out = new Set<string>()): Set<string> {
  if (!c) return out;
  if ('all' in c) c.all.forEach(x => groupRefs(x, out));
  else if ('any' in c) c.any.forEach(x => groupRefs(x, out));
  else if ('not' in c) groupRefs(c.not, out);
  else if ('group' in c) out.add(c.group.id);
  return out;
}

/** Залог стороны в сделке (для условия deposited). */
export interface DepositInfo { role: string; amount: number; /** Скрытое условие, которому залог доказанно отвечает. */ cond?: string }

export function evalCond(c: Cond, facts: ReceivedFact[], fundedAt: number, now: number, deposits: DepositInfo[] = [], groups: GroupOutcomes = {}): boolean {
  if ('fact' in c && 'by' in c) return !!firstFact(facts, c.fact, c.by);
  if ('all' in c) return c.all.every(x => evalCond(x, facts, fundedAt, now, deposits, groups));
  if ('any' in c) return c.any.some(x => evalCond(x, facts, fundedAt, now, deposits, groups));
  if ('not' in c) return !evalCond(c.not, facts, fundedAt, now, deposits, groups);
  if ('deposited' in c) return deposits.filter(d => d.role === c.deposited.by && (c.deposited.commit === undefined || d.cond === c.deposited.commit)).reduce((s, d) => s + d.amount, 0) >= c.deposited.min;
  if ('after' in c) { const f = firstFact(facts, c.after.fact, c.after.by); return !!f && now - f.received_at >= c.after.ms; }
  if ('deadline' in c) return now - fundedAt >= c.deadline.ms;
  if ('group' in c) return groups[c.group.id] === c.group.outcome;
  if ('time' in c) return now >= c.time.at;
  if ('cosigned' in c) return facts.some(f => f.fact.event === c.cosigned.fact && f.fact.role === c.cosigned.by
    && ((f.fact.data as { cosign?: { role?: unknown } } | null)?.cosign?.role === c.cosigned.with)
    && (!c.cosigned.near || typeof (f.fact.data as { cosign?: { challenge?: unknown } }).cosign?.challenge === 'string'));
  if ('agree' in c) {
    // сравниваются последние подписи: стороны могут пересмотреть свои предложения, пока не сошлись
    const datas = c.agree.by.map(r => lastFact(facts, c.agree.fact, r));
    if (datas.some(f => !f)) return false;
    const canon = datas.map(f => JSON.stringify(sortKeys(f!.fact.data)));
    return canon.every(x => x === canon[0]);
  }
  return false;
}

const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;

/** Роли, чьи залоги не возвращаются (по полю факта forfeit_from). */
export function forfeitedRoles(plan: EscrowPlan, facts: ReceivedFact[]): string[] {
  const s = plan.forfeit_from;
  if (!s) return [];
  const f = lastFact(facts, s.fact, s.by);
  const v = (f?.fact.data as Record<string, unknown> | null)?.[s.field];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function payoutAmount(po: Payout, facts: ReceivedFact[]): number {
  if (!po.amount_from) return po.cap;
  for (const s of Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) {
    const f = firstFact(facts, s.fact, s.by);
    if (!f) continue;
    const v = (f.fact.data as Record<string, unknown> | null)?.[s.field];
    // нет поля или не целое — 0 (spec 05 §Этапы); сеть такой факт и не примет (amountFieldErrors)
    return Number.isSafeInteger(v) ? Math.max(0, Math.min(po.cap, v as number)) : 0;
  }
  return po.cap;
}

/**
 * Сумму роль называет один раз (spec 05, ADR 0106): второй такой же факт сменил бы её, когда срок возражения, который
 * считается от первого, уже почти вышел.
 */
export const namesAmount = (plan: Pick<EscrowPlan, 'payouts'>, fact: { event: string; role: string }): boolean =>
  plan.payouts.some(po => (po.amount_from ? (Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) : []).some(s => s.fact === fact.event && s.by === fact.role));

/**
 * Что подтверждает человек при встрече, когда вместе с актом называют суммы (spec 05, ADR 0107): акт и хеши сумм одной
 * подписью. sums — значения полей факта, из которых план берёт суммы. Сеть считает это сама и сверяет с about.
 */
export const sumsAbout = (act: string, sums: Record<string, Json>): HashId => hashId({ act, sums });
/** Ошибки факта с подтверждением встречи, который называет суммы: about ДОЛЖЕН покрывать и акт, и суммы. */
export function cosignedSumsErrors(plan: Pick<EscrowPlan, 'payouts'>, fact: { event: string; role: string; data: unknown }): string[] {
  if (!namesAmount(plan, fact)) return [];
  const data = (fact.data ?? {}) as Record<string, Json>, sums: Record<string, Json> = {};
  for (const po of plan.payouts) for (const s of po.amount_from ? (Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) : [])
    if (s.fact === fact.event && s.by === fact.role) sums[s.field] = data[s.field] ?? null;
  if (typeof data.act !== 'string' || data.about !== sumsAbout(data.act, sums)) return ['подтверждение встречи не покрывает суммы факта'];
  return [];
}

/**
 * Факт, из которого план берёт сумму выплаты (amount_from), ДОЛЖЕН нести каждое такое поле: без него нельзя понять,
 * ноль это или забытое поле (spec 05 §Этапы, 06 §Решение). valid — вид значения: целое в открытом эскроу, хеш суммы в
 * закрытом.
 */
export function amountFieldErrors(plan: Pick<EscrowPlan, 'payouts'>, fact: { event: string; role: string; data: unknown }, valid: (v: unknown) => boolean): string[] {
  const data = (fact.data && typeof fact.data === 'object' && !Array.isArray(fact.data) ? fact.data : {}) as Record<string, unknown>;
  const out: string[] = [];
  for (const po of plan.payouts) for (const s of po.amount_from ? (Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) : [])
    if (s.fact === fact.event && s.by === fact.role && !valid(data[s.field])) out.push(`${s.field}: сумма для выплаты ${po.to} обязательна`);
  return [...new Set(out)];
}
