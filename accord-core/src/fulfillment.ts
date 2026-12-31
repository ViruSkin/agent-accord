// Fulfillment facts and payout conditions (escrow). spec: 05
import { canonicalBytes, assertAccordJson, hashId, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair, historyFor, type KeyHistories } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { rolesOf, type Offer } from './agreement.ts';
import { isAssetCode } from './asset.ts';

export const FACT_SIG_DOMAIN = 'accord/fact/v0\n';

// ---------- fulfillment fact ----------

export interface UnsignedFact {
  v: 0;
  agreement: HashId;
  party: Did;
  role: string;     // the role in which the participant states this
  event: string;    // what happened — the vocabulary is set by the sphere profile
  data: Json;       // details (for example, the actual amount)
  at: string;       // time by the participant's clock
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

/** Check a fact against the agreement: the signature and that the participant really holds this role. */
export function verifyFact(raw: unknown, offer: Offer, agreementId: HashId, o: KeyHistories = {}): string[] {
  const f = raw as Fact;
  if (typeof raw !== 'object' || raw === null) return ['the fact must be an object'];
  for (const k of Object.keys(f)) if (![...FACT_FIELDS, 'sig'].includes(k as never)) return [`${k}: extra field`];
  if (f.v !== 0 || !isDid(f.party) || typeof f.role !== 'string' || typeof f.event !== 'string' || !EVENT_RE.test(f.event)) return ['fact structure'];
  if (f.agreement !== agreementId) return ['the fact is about another agreement'];
  if (!rolesOf(offer, f.party).includes(f.role)) return ['the participant does not hold this role'];
  let sig: Uint8Array;
  try { sig = fromB64u(f.sig); } catch { return ['sig']; }
  if (!isTime(f.at)) return ['fact: at'];
  if (!verifyBytes(f.party, sig, factSigningBytes(f), { at: f.at, ...historyFor(o, f.party) })) return ['the fact signature does not match'];
  return [];
}

// ---------- conditions ----------

/** Language of payout conditions. Time is counted by the ledger's clock (when it received the fact). */
export type Cond =
  | { fact: string; by: string }                              // there is a fact event from the role
  | { all: Cond[] } | { any: Cond[] } | { not: Cond }
  | { after: { fact: string; by: string; ms: number } }       // ms have passed since the fact
  | { deadline: { ms: number } }                               // ms have passed since the funds were locked
  | { agree: { fact: string; by: string[] } }                  // all roles signed the fact with the same data
  /** The role paid a deposit of at least min into the deal; commit — a hidden condition (hash of amount, currency and salt): only deposits proven to satisfy it count (ADR 0087). */
  | { deposited: { by: string; min: number; commit?: string } }
  /** A fact of role by with a meeting proof from role with (the network checked the signature on receipt). near — only one obtained over the near channel (ADR 0026). */
  | { cosigned: { fact: string; by: string; with: string; near?: boolean } }
  /**
   * Outcome of a network group (spec 12 §Groups, ADR 0088): reached — at the moment of decision the group has at least
   * min deals admitted by its organizer, and this deal is among them; failed — the group is decided but the threshold
   * is not met or the deal is not admitted to it.
   */
  | { group: { id: string; outcome: 'reached' | 'failed' } }
  /** Time at has come by the network clock (ms since the epoch): a deadline common to all deals, for example the end of a tour. */
  | { time: { at: number } }
  /**
   * A common fact is posted in the network by the participant named in the plan (spec 12 §Common facts, ADR 0112): one record
   * settles every deal that refers to it. field with min and max — the value is within these bounds; ms — this much time has
   * passed since it was posted.
   */
  | { posted: { by: Did; topic: string; field?: string; min?: number; max?: number; ms?: number } }
  /** An earlier payout of this plan is decided this way (spec 05 §Condition language): a long schedule does not repeat the same condition in every payout. */
  | { payout: { n: number; is: PayoutOutcome } };
export type PayoutOutcome = 'released' | 'cancelled';
/** The most a plan may hold: payouts, and bytes of its canonical form (spec 05 §Network). */
export const MAX_PAYOUTS = 40, MAX_PLAN_BYTES = 64 * 1024;

/** A common fact as the network keeps it: whole numbers by name and the moment of posting. */
export interface PostedFact { values: Record<string, number>; at: number }
export type PostedLookup = (by: Did, topic: string) => PostedFact | null | undefined;
/** What a common fact is about: computed the same way by whoever posts it and by whoever refers to it. */
export const postedTopic = (about: Json): HashId => hashId({ posted: about });

/** Outcomes for this deal of the groups the plan refers to: id → reached, failed or null (not decided yet). */
export type GroupOutcomes = Record<string, 'reached' | 'failed' | null>;

export interface AmountSource { fact: string; by: string; field: string }

export interface Payout {
  to: string;            // recipient role
  cap: number;           // maximum, in minor units
  /**
   * Amount from a fact: the integer field data[field] of the fact event from role by, but at most cap.
   * A list may be given — the first source whose fact exists applies (for example, first
   * the arbiter's ruling, then the seller's actual amount). No facts at all — cap.
   */
  amount_from?: AmountSource | AmountSource[];
  release: Cond;
  /** The payout is cancelled (not needed) if this holds before release. For example, the arbiter fee without a dispute. */
  cancel?: Cond;
  /**
   * A payout from the parties' deposits paid in during the deal (for example, the arbiter fee — paid in by whoever
   * opened the dispute). Not included in the amount the payer locks when opening the escrow.
   */
  from_deposits?: boolean;
  /**
   * A payout from the deposit of a specific role (for example, an indemnity — from the insurer's deposit,
   * a premium — from the insured party's deposit). At most what this role paid in; at closing
   * the deposit of this role is returned minus such payouts. Not included in the payer's lock.
   */
  from_deposit?: string;
}

export interface EscrowPlan {
  mode: 'escrow';
  ledger: Did;
  ledger_url?: string;   // a hint where to look for the ledger
  payer: string;         // payer role
  currency: string;
  payouts: Payout[];
  /** If it holds before the first payout, everything returns to the payer. */
  refund_all: Cond;
  /**
   * The parties' deposits in the deal (for example, the arbiter fee in a dispute) return to those who paid them in,
   * except the roles listed in this field of the fact (for example, the arbiter's ruling: forfeit = ["seller"]).
   */
  forfeit_from?: AmountSource;
  /** Which event the sphere calls a dispute and which a settlement — for the closure certificate (section 07). */
  dispute_event?: string;
  settlement_event?: string;
}

/** How much the payer locks at opening: the sum of payouts except those from deposits. */
export const planTotal = (p: EscrowPlan): number => p.payouts.filter(x => !x.from_deposits && x.from_deposit === undefined).reduce((s, x) => s + x.cap, 0);

/** before — how many payouts are decided before this condition is looked at: only those may be named. */
function condErrors(c: unknown, path: string, roles: Set<string>, out: string[], before = 0): void {
  if (typeof c !== 'object' || c === null || Array.isArray(c)) { out.push(`${path}: a condition`); return; }
  const o = c as Record<string, unknown>;
  const role = (r: unknown) => { if (typeof r !== 'string' || !roles.has(r)) out.push(`${path}: role ${String(r)} is not from the agreement`); };
  const keys = Object.keys(o).sort().join(',');
  if (keys === 'by,fact') { if (typeof o.fact !== 'string') out.push(`${path}.fact`); role(o.by); return; }
  if (keys === 'all' || keys === 'any') {
    const v = o[keys];
    if (!Array.isArray(v)) out.push(`${path}.${keys}: a list`); else v.forEach((x, i) => condErrors(x, `${path}.${keys}[${i}]`, roles, out, before));
    return;
  }
  if (keys === 'not') { condErrors(o.not, `${path}.not`, roles, out, before); return; }
  if (keys === 'after') {
    const v = o.after as Record<string, unknown> | null;
    if (typeof v?.fact !== 'string' || !Number.isSafeInteger(v.ms) || (v.ms as number) < 0) out.push(`${path}.after: { fact, by, ms }`);
    role(v?.by);
    return;
  }
  if (keys === 'agree') {
    const v = o.agree as Record<string, unknown> | null;
    if (typeof v?.fact !== 'string' || !Array.isArray(v.by) || v.by.length < 2) out.push(`${path}.agree: { fact, by: [role, role, …] }`);
    else (v.by as unknown[]).forEach(role);
    return;
  }
  if (keys === 'deposited') {
    const v = o.deposited as Record<string, unknown> | null;
    if (!Number.isSafeInteger(v?.min) || (v!.min as number) < 0) out.push(`${path}.deposited: { by, min, commit? }`);
    if (v?.commit !== undefined && (typeof v.commit !== 'string' || !/^0x[0-9a-f]{64}$/.test(v.commit) || /^0x0+$/.test(v.commit))) out.push(`${path}.deposited.commit: hash of the condition (0x…, 64 characters)`);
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
  if (keys === 'posted') {
    const v = o.posted as Record<string, unknown> | null, int = (x: unknown) => x === undefined || (Number.isSafeInteger(x) && (x as number) >= 0);
    const known = v && Object.keys(v).every(k => ['by', 'topic', 'field', 'min', 'max', 'ms'].includes(k));
    if (!known || !isDid(v.by) || typeof v.topic !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v.topic) || (v.field !== undefined && (typeof v.field !== 'string' || !EVENT_RE.test(v.field)))
      || !int(v.min) || !int(v.max) || !int(v.ms) || ((v.min !== undefined || v.max !== undefined) && v.field === undefined)) out.push(`${path}.posted: { by: did, topic, field?, min?, max?, ms? }`);
    return;
  }
  if (keys === 'time') {
    const v = o.time as Record<string, unknown> | null;
    if (!Number.isSafeInteger(v?.at) || (v!.at as number) <= 0) out.push(`${path}.time: { at }`);
    return;
  }
  if (keys === 'payout') {
    const v = o.payout as Record<string, unknown> | null;
    if (!v || Object.keys(v).sort().join() !== 'is,n' || !Number.isSafeInteger(v.n) || (v.n as number) < 0 || (v.n as number) >= before || (v.is !== 'released' && v.is !== 'cancelled')) out.push(`${path}.payout: { n, is: released | cancelled } — an earlier payout`);
    return;
  }
  if (keys === 'deadline') {
    const v = o.deadline as Record<string, unknown> | null;
    if (!Number.isSafeInteger(v?.ms) || (v!.ms as number) < 0) out.push(`${path}.deadline: { ms }`);
    return;
  }
  out.push(`${path}: unknown condition ${keys}`);
}

export function planErrors(p: unknown, offer: Offer): string[] {
  const out: string[] = [];
  const x = p as EscrowPlan;
  if (typeof p !== 'object' || p === null || x.mode !== 'escrow') return ['payment: expected { mode: "escrow", … "escrow", … }'];
  const roles = new Set(Object.keys(offer.roles));
  if (!isDid(x.ledger)) out.push('ledger: did');
  if (!roles.has(x.payer)) out.push('payer: a role from the agreement');
  if (!isAssetCode(x.currency)) out.push('currency');
  if (!Array.isArray(x.payouts) || !x.payouts.length) out.push('payouts: a non-empty list');
  else if (x.payouts.length > MAX_PAYOUTS || utf8(JSON.stringify(p)).length > MAX_PLAN_BYTES) out.push(`payouts: no more than ${MAX_PAYOUTS}, the plan no longer than ${MAX_PLAN_BYTES} bytes`);
  else x.payouts.forEach((po, i) => {
    if (!roles.has(po.to)) out.push(`payouts[${i}].to: a role from the agreement`);
    if (!Number.isSafeInteger(po.cap) || po.cap < 0) out.push(`payouts[${i}].cap: an integer ≥ 0`);
    if (po.amount_from !== undefined) {
      const src = Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from];
      if (!src.length || src.some(s => typeof s?.fact !== 'string' || !roles.has(s.by) || typeof s.field !== 'string')) out.push(`payouts[${i}].amount_from`);
    }
    condErrors(po.release, `payouts[${i}].release`, roles, out, i);
    if (po.cancel !== undefined) condErrors(po.cancel, `payouts[${i}].cancel`, roles, out, i);
    if (po.from_deposits !== undefined && typeof po.from_deposits !== 'boolean') out.push(`payouts[${i}].from_deposits`);
    if (po.from_deposit !== undefined && (typeof po.from_deposit !== 'string' || !roles.has(po.from_deposit))) out.push(`payouts[${i}].from_deposit: a role from the agreement`);
    if (po.from_deposit !== undefined && po.from_deposits) out.push(`payouts[${i}]: from_deposit and from_deposits together`);
  });
  condErrors(x.refund_all, 'refund_all', roles, out);
  if (x.forfeit_from !== undefined && (typeof x.forfeit_from?.fact !== 'string' || !roles.has(x.forfeit_from.by) || typeof x.forfeit_from.field !== 'string')) out.push('forfeit_from');
  return out;
}

/** A fact as the ledger sees it: with the moment of receipt. */
export interface ReceivedFact { fact: Fact; received_at: number }

// the order of facts is the order in which the ledger received them (unambiguous even at equal time)
function lastFact(facts: ReceivedFact[], event: string, role: string): ReceivedFact | undefined {
  return facts.filter(f => f.fact.event === event && f.fact.role === role).at(-1);
}

function firstFact(facts: ReceivedFact[], event: string, role: string): ReceivedFact | undefined {
  return facts.find(f => f.fact.event === event && f.fact.role === role);
}

/** Groups the conditions refer to (spec 12 §Groups). */
export function groupRefs(c: Cond | undefined, out = new Set<string>()): Set<string> {
  if (!c) return out;
  if ('all' in c) c.all.forEach(x => groupRefs(x, out));
  else if ('any' in c) c.any.forEach(x => groupRefs(x, out));
  else if ('not' in c) groupRefs(c.not, out);
  else if ('group' in c) out.add(c.group.id);
  return out;
}

/** Common facts the conditions refer to (spec 12 §Common facts). */
export function postedRefs(c: Cond | undefined, out: { by: Did; topic: string }[] = []): { by: Did; topic: string }[] {
  if (!c) return out;
  if ('all' in c) c.all.forEach(x => postedRefs(x, out));
  else if ('any' in c) c.any.forEach(x => postedRefs(x, out));
  else if ('not' in c) postedRefs(c.not, out);
  else if ('posted' in c) out.push({ by: c.posted.by, topic: c.posted.topic });
  return out;
}

/** A party's deposit in the deal (for the deposited condition). */
export interface DepositInfo { role: string; amount: number; /** Hidden condition the deposit is proven to satisfy. */ cond?: string }

export function evalCond(c: Cond, facts: ReceivedFact[], fundedAt: number, now: number, deposits: DepositInfo[] = [], groups: GroupOutcomes = {}, posted: PostedLookup = () => null, decided: (n: number) => PayoutOutcome | null = () => null): boolean {
  if ('fact' in c && 'by' in c) return !!firstFact(facts, c.fact, c.by);
  if ('all' in c) return c.all.every(x => evalCond(x, facts, fundedAt, now, deposits, groups, posted, decided));
  if ('any' in c) return c.any.some(x => evalCond(x, facts, fundedAt, now, deposits, groups, posted, decided));
  if ('not' in c) return !evalCond(c.not, facts, fundedAt, now, deposits, groups, posted, decided);
  if ('deposited' in c) return deposits.filter(d => d.role === c.deposited.by && (c.deposited.commit === undefined || d.cond === c.deposited.commit)).reduce((s, d) => s + d.amount, 0) >= c.deposited.min;
  if ('after' in c) { const f = firstFact(facts, c.after.fact, c.after.by); return !!f && now - f.received_at >= c.after.ms; }
  if ('payout' in c) return decided(c.payout.n) === c.payout.is;
  if ('deadline' in c) return now - fundedAt >= c.deadline.ms;
  if ('group' in c) return groups[c.group.id] === c.group.outcome;
  if ('time' in c) return now >= c.time.at;
  if ('posted' in c) {
    const p = c.posted, f = posted(p.by, p.topic);
    if (!f || now - f.at < (p.ms ?? 0)) return false;
    if (p.field === undefined) return true;
    const v = f.values[p.field];
    return v !== undefined && v >= (p.min ?? 0) && v <= (p.max ?? Number.MAX_SAFE_INTEGER);
  }
  if ('cosigned' in c) return facts.some(f => f.fact.event === c.cosigned.fact && f.fact.role === c.cosigned.by
    && ((f.fact.data as { cosign?: { role?: unknown } } | null)?.cosign?.role === c.cosigned.with)
    && (!c.cosigned.near || typeof (f.fact.data as { cosign?: { challenge?: unknown } }).cosign?.challenge === 'string'));
  if ('agree' in c) {
    // the latest signatures are compared: the parties may revise their proposals until they agree
    const datas = c.agree.by.map(r => lastFact(facts, c.agree.fact, r));
    if (datas.some(f => !f)) return false;
    const canon = datas.map(f => JSON.stringify(sortKeys(f!.fact.data)));
    return canon.every(x => x === canon[0]);
  }
  return false;
}

const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;

/** Roles whose deposits are not returned (by the forfeit_from field of the fact). */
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
    // the field is missing or not an integer — 0 (spec 05 §Stages); the network will not accept such a fact anyway
    // (amountFieldErrors)
    return Number.isSafeInteger(v) ? Math.max(0, Math.min(po.cap, v as number)) : 0;
  }
  return po.cap;
}

/**
 * A role names an amount once (spec 05, ADR 0106): a second fact of the same kind would change it when the objection
 * period, which is counted from the first one, has almost run out.
 */
export const namesAmount = (plan: Pick<EscrowPlan, 'payouts'>, fact: { event: string; role: string }): boolean =>
  plan.payouts.some(po => (po.amount_from ? (Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) : []).some(s => s.fact === fact.event && s.by === fact.role));

/**
 * What a person confirms at a meeting when amounts are named together with the act (spec 05, ADR 0107): the act and the
 * hashes of the amounts with one signature. sums — the values of the fact fields the plan takes amounts from. The
 * network computes this itself and compares it with about.
 */
export const sumsAbout = (act: string, sums: Record<string, Json>): HashId => hashId({ act, sums });
/** Errors of a fact with a meeting proof that names amounts: about MUST cover both the act and the amounts. */
export function cosignedSumsErrors(plan: Pick<EscrowPlan, 'payouts'>, fact: { event: string; role: string; data: unknown }): string[] {
  if (!namesAmount(plan, fact)) return [];
  const data = (fact.data ?? {}) as Record<string, Json>, sums: Record<string, Json> = {};
  for (const po of plan.payouts) for (const s of po.amount_from ? (Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) : [])
    if (s.fact === fact.event && s.by === fact.role) sums[s.field] = data[s.field] ?? null;
  if (typeof data.act !== 'string' || data.about !== sumsAbout(data.act, sums)) return ['the meeting proof does not cover the amounts of the fact'];
  return [];
}

/**
 * A fact from which the plan takes a payout amount (amount_from) MUST carry every such field: without it one cannot
 * tell whether it is zero or a forgotten field (spec 05 §Stages, 06 §Ruling). valid — the kind of value: an integer in
 * an open escrow, a hash of the amount in a private one.
 */
export function amountFieldErrors(plan: Pick<EscrowPlan, 'payouts'>, fact: { event: string; role: string; data: unknown }, valid: (v: unknown) => boolean): string[] {
  const data = (fact.data && typeof fact.data === 'object' && !Array.isArray(fact.data) ? fact.data : {}) as Record<string, unknown>;
  const out: string[] = [];
  for (const po of plan.payouts) for (const s of po.amount_from ? (Array.isArray(po.amount_from) ? po.amount_from : [po.amount_from]) : [])
    if (s.fact === fact.event && s.by === fact.role && !valid(data[s.field])) out.push(`${s.field}: the amount for the payout to ${po.to} is required`);
  return [...new Set(out)];
}
