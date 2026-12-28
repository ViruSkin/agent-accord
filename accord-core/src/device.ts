// A device agent: a person's appliance, vehicle or bot that is a participant of the network itself. It searches, agrees and pays
// on its owner's behalf: under a power of attorney (ADR 0096) and with an allowance on the network (ADR 0097). It does not need the
// owner's agent to be online; that one is needed only for questions, which wait on the device. This file has what the
// device and the owner's agent share: the owner's rules and the messages. spec: 01 §Device agents, ADR 0110
import { isDid, type Did } from './identity.ts';
import type { Json } from './canonical.ts';
import { valuesAt, passes, type Filter } from './search.ts';

/** Owner → device: take it as one's own (the code comes with the device) or ask for a new allowance key. */
export const MT_DEVICE_PAIR = 'device.pair';
/** Owner → device: power of attorney, allowance, rules, address — sealed. */
export const MT_DEVICE_GRANT = 'device.grant';
/** Owner → device, a subscription: device.status. */
export const MT_DEVICE_WATCH = 'device.watch';
export const MT_DEVICE_STATUS = 'device.status';
/** Owner → device: the answer to a question. */
export const MT_DEVICE_ANSWER = 'device.answer';
/** Owner → device: something is wrong with an order (or, without confirm, what a dispute would cost). */
export const MT_DEVICE_PROBLEM = 'device.problem';
/** Device → owner: I am online at this address (the owner's agent subscribes again). */
export const MT_DEVICE_HELLO = 'device.hello';

export interface DeviceMoney { amount: number; currency: string }
/** A limit over a sliding period: how much and how many times without asking. */
export interface DeviceLimit { per_ms: number; amount?: DeviceMoney; count?: number }
export interface DeviceRule {
  name: string;
  /** The sphere profile the deal is made under, without a version: the owner's power of attorney covers the same ones. */
  service: string;
  /** Conditions on the offer found (a signed record or the terms of a quote). */
  filters?: Filter[];
  sellers?: Did[];
  mode: 'auto' | 'ask' | 'refuse';
  /** The most one order may cost, everything included. Above it, the owner is asked. */
  max?: DeviceMoney;
  limits?: DeviceLimit[];
}
export interface DevicePolicy {
  /** The first rule that fits applies. */
  rules: DeviceRule[];
  /** Limits over all automatic orders together. */
  limits?: DeviceLimit[];
  /** No rule fits. */
  otherwise: 'ask' | 'refuse';
  until: string;
}

export interface DeviceNeed { id: string; service: string; want: Record<string, Json>; reason?: string }
export type NeedState = 'working' | 'asked' | 'done' | 'refused' | 'failed';
export interface NeedStatus { id: string; state: NeedState; reason?: string; title?: string; amount?: DeviceMoney; agreement?: string; at: string;
  /** Something is wrong with the order: what, or what became of the dispute. */
  problem?: string }

/**
 * A question to the owner: an order, a dispute (the amount is the arbiter's fee), an act at a meeting. It stays with the device until answered: an owner who is offline gets it on connecting.
 * pay — where to open an allowance for exactly this order: a "yes" is not a permission in words but the money for it.
 */
export interface DeviceQuestion { id: string; need?: string; title: string; why: string; says?: string; details: Json; amount?: DeviceMoney; pay?: { key: Did; pay_to: Json } }
/** Device → owner's agent over the watch: the state of affairs, then every change. */
export interface DeviceStatus { needs?: NeedStatus[]; questions?: DeviceQuestion[]; notices?: { at: string; title: string; details: Json }[] }

/** An automatic order already counted against the limits (rule — its name). */
export interface DeviceSpend { need: string; rule: string; amount: DeviceMoney; at: number }

const isMoney = (m: unknown): m is DeviceMoney => { const x = m as DeviceMoney | undefined; return !!x && Number.isSafeInteger(x.amount) && x.amount > 0 && typeof x.currency === 'string' && x.currency.length > 0; };
const limitErrors = (l: DeviceLimit[] | undefined, at: string): string[] => (l ?? []).flatMap(x =>
  !(Number.isSafeInteger(x.per_ms) && x.per_ms > 0) || (x.amount === undefined && x.count === undefined) || (x.amount !== undefined && !isMoney(x.amount)) || (x.count !== undefined && !(Number.isSafeInteger(x.count) && x.count > 0)) ? [`${at}: a limit is { per_ms, amount and/or count }`] : []);

export function policyErrors(p: DevicePolicy): string[] {
  if (!p || !Array.isArray(p.rules)) return ['rules: a list'];
  const e = limitErrors(p.limits, 'limits'), names = new Set<string>();
  if (p.otherwise !== 'ask' && p.otherwise !== 'refuse') e.push('otherwise: ask | refuse');
  if (Number.isNaN(Date.parse(p.until))) e.push('until: a date');
  for (const r of p.rules) {
    const at = `rule "${r.name}"`;
    if (typeof r.name !== 'string' || !r.name || names.has(r.name)) e.push('every rule has its own name');
    names.add(r.name);
    if (typeof r.service !== 'string' || !r.service) e.push(`${at}: service`);
    if (!['auto', 'ask', 'refuse'].includes(r.mode)) e.push(`${at}: mode is auto, ask or refuse`);
    if (r.max !== undefined && !isMoney(r.max)) e.push(`${at}: max is { amount, currency }`);
    if (r.sellers && !(Array.isArray(r.sellers) && r.sellers.every(isDid))) e.push(`${at}: sellers are dids`);
    if (r.filters && !Array.isArray(r.filters)) e.push(`${at}: filters`);
    e.push(...limitErrors(r.limits, at));
    // "by itself" without a ceiling means the whole allowance on the first mistake
    if (r.mode === 'auto' && !(isMoney(r.max) && (r.limits?.length || p.limits?.length))) e.push(`${at}: an automatic rule needs a ceiling per order (max) and a limit per period`);
  }
  return e;
}

/** What was found for the need. matches — do these conditions hold for the offer itself. */
export interface DeviceOffer { service: string; seller: Did; amount: DeviceMoney; matches(filters: Filter[]): boolean }
export interface DeviceDecision { decision: 'auto' | 'ask' | 'refuse'; rule: DeviceRule | null; reason: string }

/** The decision on an offer: a pure function of the rules, the offer and past automatic orders. */
export function decideNeed(p: DevicePolicy, o: DeviceOffer, spent: DeviceSpend[], now: number): DeviceDecision {
  if (now >= Date.parse(p.until)) return { decision: 'refuse', rule: null, reason: 'the permission has expired' };
  const rule = p.rules.find(r => r.service === o.service && (!r.sellers || r.sellers.includes(o.seller)) && (!r.filters?.length || o.matches(r.filters))) ?? null;
  if (!rule) return { decision: p.otherwise, rule: null, reason: 'no rule covers this' };
  if (rule.mode !== 'auto') return { decision: rule.mode, rule, reason: `rule "${rule.name}"` };
  const ask = (reason: string): DeviceDecision => ({ decision: 'ask', rule, reason });
  if (o.amount.currency !== rule.max!.currency) return ask(`another currency than in rule "${rule.name}"`);
  if (o.amount.amount > rule.max!.amount) return ask(`more expensive than rule "${rule.name}" allows per order`);
  const over = (l: DeviceLimit, list: DeviceSpend[]) => {
    const recent = list.filter(s => s.at > now - l.per_ms);
    if (l.count !== undefined && recent.length >= l.count) return true;
    // an amount in another currency cannot be added up, so it is not automatic
    return l.amount !== undefined && (l.amount.currency !== o.amount.currency || recent.some(s => s.amount.currency !== l.amount!.currency)
      || recent.reduce((a, s) => a + s.amount.amount, 0) + o.amount.amount > l.amount.amount);
  };
  if ((rule.limits ?? []).some(l => over(l, spent.filter(s => s.rule === rule.name)))) return ask(`the limit of rule "${rule.name}" is used up`);
  if ((p.limits ?? []).some(l => over(l, spent))) return ask('the overall limit is used up');
  return { decision: 'auto', rule, reason: `rule "${rule.name}"` };
}

/** Conditions on plain facts (terms of a quote), when what was found is not a record under a schema. */
export const factsMatch = (facts: Record<string, Json>, filters: Filter[]): boolean => filters.every(f => passes(f, valuesAt(facts, f.path.split('.'))));

/** Rules in words, for the owner who approves them. */
export function describePolicy(p: DevicePolicy): string[] {
  const money = (m: DeviceMoney) => `${m.amount / 100} ${m.currency}`;
  const period = (ms: number) => ms % 86_400_000 === 0 ? `${ms / 86_400_000} d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} s`;
  const limit = (l: DeviceLimit) => `${[l.amount ? `up to ${money(l.amount)}` : '', l.count ? `${l.count} times` : ''].filter(Boolean).join(' and ')} per ${period(l.per_ms)}`;
  const f = (x: Filter): string => {
    const o = x as { path: string; op: string; value?: unknown; values?: unknown[]; min?: number; max?: number }, what = o.path.split('.').at(-1)!.replaceAll('_', ' ');
    const plain = (v: unknown) => typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (o.op === 'eq') return `${what} is ${plain(o.value)}`;
    if (o.op === 'in') return `${what} is ${(o.values ?? []).map(plain).join(' or ')}`;
    if (o.op === 'none') return `${what} is not ${(o.values ?? []).map(plain).join(' or ')}`;
    if (o.op === 'range') return `${what} is ${[o.min === undefined ? '' : `from ${o.min}`, o.max === undefined ? '' : `up to ${o.max}`].filter(Boolean).join(' ')}`;
    return JSON.stringify(x);
  };
  const word = { auto: 'without asking', ask: 'ask me', refuse: 'never' };
  return [...p.rules.map(r => `${r.name} (${r.service}): ${word[r.mode]}${r.max ? `, up to ${money(r.max)} per order` : ''}${r.limits?.length ? `, ${r.limits.map(limit).join(', ')}` : ''}${r.filters?.length ? `; only if ${r.filters.map(f).join(' and ')}` : ''}${r.sellers ? `; only from ${r.sellers.join(', ')}` : ''}`),
    ...(p.limits?.length ? [`all automatic orders together: ${p.limits.map(limit).join(', ')}`] : []), `anything else: ${word[p.otherwise]}`, `until ${p.until.slice(0, 10)}`];
}

