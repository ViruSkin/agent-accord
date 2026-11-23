// Факты исполнения и условия выплат (эскроу). spec: 05
import { canonicalBytes, assertAoxJson, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { rolesOf, type Offer } from './agreement.ts';

export const FACT_SIG_DOMAIN = 'aox/fact/v0\n';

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
  assertAoxJson(data);
  const u: UnsignedFact = { v: 0, agreement: input.agreement, party: keys.did, role: input.role, event: input.event, data, at: (input.now ?? new Date()).toISOString() };
  return { ...u, sig: toB64u(signBytes(keys.secretKey, factSigningBytes(u))) };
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
  if (sig.length !== 64 || !verifyBytes(f.party, sig, factSigningBytes(f))) return ['подпись факта не сходится'];
  return [];
}

// ---------- условия ----------

/** Язык условий выплат. Время отсчитывается по часам леджера (когда он получил факт). */
export type Cond =
  | { fact: string; by: string }                              // есть факт event от роли
  | { all: Cond[] } | { any: Cond[] } | { not: Cond }
  | { after: { fact: string; by: string; ms: number } }       // прошло ms с момента факта
  | { deadline: { ms: number } };                             // прошло ms с блокировки средств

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
}

export const planTotal = (p: EscrowPlan): number => p.payouts.reduce((s, x) => s + x.cap, 0);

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
  if (typeof x.currency !== 'string' || !/^[A-Z]{3}$/.test(x.currency)) out.push('currency');
  if (!Array.isArray(x.payouts) || !x.payouts.length) out.push('payouts: непустой список');
  else x.payouts.forEach((po, i) => {
    if (!roles.has(po.to)) out.push(`payouts[${i}].to: роль из соглашения`);
    if (!Number.isSafeInteger(po.cap) || po.cap < 0) out.push(`payouts[${i}].cap: целое ≥ 0`);
    if (po.amount_from !== undefined) {
      const src = Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from];
      if (!src.length || src.some(s => typeof s?.fact !== 'string' || !roles.has(s.by) || typeof s.field !== 'string')) out.push(`payouts[${i}].amount_from`);
    }
    condErrors(po.release, `payouts[${i}].release`, roles, out);
  });
  condErrors(x.refund_all, 'refund_all', roles, out);
  return out;
}

/** Факт, как его видит леджер: с моментом получения. */
export interface ReceivedFact { fact: Fact; received_at: number }

function firstFact(facts: ReceivedFact[], event: string, role: string): ReceivedFact | undefined {
  return facts.filter(f => f.fact.event === event && f.fact.role === role).sort((a, b) => a.received_at - b.received_at)[0];
}

export function evalCond(c: Cond, facts: ReceivedFact[], fundedAt: number, now: number): boolean {
  if ('fact' in c && 'by' in c) return !!firstFact(facts, c.fact, c.by);
  if ('all' in c) return c.all.every(x => evalCond(x, facts, fundedAt, now));
  if ('any' in c) return c.any.some(x => evalCond(x, facts, fundedAt, now));
  if ('not' in c) return !evalCond(c.not, facts, fundedAt, now);
  if ('after' in c) { const f = firstFact(facts, c.after.fact, c.after.by); return !!f && now - f.received_at >= c.after.ms; }
  if ('deadline' in c) return now - fundedAt >= c.deadline.ms;
  return false;
}

export function payoutAmount(po: Payout, facts: ReceivedFact[]): number {
  if (!po.amount_from) return po.cap;
  for (const s of Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) {
    const f = firstFact(facts, s.fact, s.by);
    if (!f) continue;
    const v = (f.fact.data as Record<string, unknown> | null)?.[s.field];
    return Number.isSafeInteger(v) ? Math.max(0, Math.min(po.cap, v as number)) : po.cap;
  }
  return po.cap;
}
