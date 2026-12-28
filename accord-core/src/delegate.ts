// A delegate: a person's device, vehicle or bot that asks the person's agent to buy or order something. The delegate has
// its own key but neither money nor the person's keys: it only states a need, and the agent finds the offer, checks it
// against the rules the person set in advance and acts, asks the person, or refuses. A hacked delegate can therefore do no
// more than the rules allow. spec: 01 §Delegates, ADR 0110
import { isDid, type Did, type KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import { valuesAt, passes, type Filter } from './search.ts';
import { createEnvelope } from './envelope.ts';
import { HttpChannel, request } from './http.ts';
import { subscribeStream, type StreamSubscription } from './ws.ts';
import { watchStaffTasks, type StaffTask } from './staff.ts';
import { answerMeeting, type ProximityLink } from './proximity.ts';
import type { MeetingToken } from './meeting.ts';

/** Delegate → agent: a need. The reply is its status; further changes come over the MT_DELEGATE_WATCH stream. */
export const MT_DELEGATE_NEED = 'delegate.need';
export const MT_DELEGATE_WATCH = 'delegate.watch';
export const MT_DELEGATE_STATUS = 'delegate.status';
/** Delegate → agent: may I confirm a meeting for the act with this hash. */
export const MT_DELEGATE_ACT = 'delegate.act';

export interface DelegateMoney { amount: number; currency: string }
/** A limit over a sliding period: how much and how many times without asking. */
export interface DelegateLimit { per_ms: number; amount?: DelegateMoney; count?: number }
export interface DelegateRule {
  name: string;
  /** What the need is served by: a service the agent has (goods, repair…). */
  service: string;
  /** Conditions on what the agent found (a signed record or the terms of a quote), not on the delegate's words. */
  filters?: Filter[];
  sellers?: Did[];
  mode: 'auto' | 'ask' | 'refuse';
  /** The most one order may cost, everything included. Above it, the person is asked. */
  max?: DelegateMoney;
  limits?: DelegateLimit[];
  /** The delegate itself meets the other party (accepts the delivery, hands itself over): it gets the role key of this one deal. */
  meets?: boolean;
}
export interface DelegatePolicy {
  /** The first rule that fits applies. */
  rules: DelegateRule[];
  /** Limits over all automatic orders together. */
  limits?: DelegateLimit[];
  /** No rule fits. */
  otherwise: 'ask' | 'refuse';
  until: string;
}

export interface DelegateNeed { id: string; service: string; want: Record<string, Json>; reason?: string }
export type NeedState = 'working' | 'asked' | 'done' | 'refused' | 'failed';
export interface NeedStatus { id: string; state: NeedState; reason?: string; agreement?: string; at: string }
export interface ActStatus { agreement: string; act: string; state: 'approved' | 'asked' | 'refused'; reason?: string }

/** An automatic order already counted against the limits (rule — its name). */
export interface DelegateSpend { need: string; rule: string; amount: DelegateMoney; at: number }

const isMoney = (m: unknown): m is DelegateMoney => { const x = m as DelegateMoney | undefined; return !!x && Number.isSafeInteger(x.amount) && x.amount > 0 && typeof x.currency === 'string' && x.currency.length > 0; };
const limitErrors = (l: DelegateLimit[] | undefined, at: string): string[] => (l ?? []).flatMap(x =>
  !(Number.isSafeInteger(x.per_ms) && x.per_ms > 0) || (x.amount === undefined && x.count === undefined) || (x.amount !== undefined && !isMoney(x.amount)) || (x.count !== undefined && !(Number.isSafeInteger(x.count) && x.count > 0)) ? [`${at}: a limit is { per_ms, amount and/or count }`] : []);

export function policyErrors(p: DelegatePolicy): string[] {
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
    // without a ceiling a hacked delegate could order forever
    if (r.mode === 'auto' && !(isMoney(r.max) && (r.limits?.length || p.limits?.length))) e.push(`${at}: an automatic rule needs a ceiling per order (max) and a limit per period`);
  }
  return e;
}

/** What the agent found for the need. matches — do these conditions hold for the offer itself. */
export interface DelegateOffer { service: string; seller: Did; amount: DelegateMoney; matches(filters: Filter[]): boolean }
export interface DelegateDecision { decision: 'auto' | 'ask' | 'refuse'; rule: DelegateRule | null; reason: string }

/** The decision on an offer: a pure function of the rules, the offer and past automatic orders. */
export function decideNeed(p: DelegatePolicy, o: DelegateOffer, spent: DelegateSpend[], now: number): DelegateDecision {
  if (now >= Date.parse(p.until)) return { decision: 'refuse', rule: null, reason: 'the permission has expired' };
  const rule = p.rules.find(r => r.service === o.service && (!r.sellers || r.sellers.includes(o.seller)) && (!r.filters?.length || o.matches(r.filters))) ?? null;
  if (!rule) return { decision: p.otherwise, rule: null, reason: 'no rule covers this' };
  if (rule.mode !== 'auto') return { decision: rule.mode, rule, reason: `rule "${rule.name}"` };
  const ask = (reason: string): DelegateDecision => ({ decision: 'ask', rule, reason });
  if (o.amount.currency !== rule.max!.currency) return ask(`another currency than in rule "${rule.name}"`);
  if (o.amount.amount > rule.max!.amount) return ask(`more expensive than rule "${rule.name}" allows per order`);
  const over = (l: DelegateLimit, list: DelegateSpend[]) => {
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

/** Rules in words, for the person who approves them. */
export function describePolicy(p: DelegatePolicy): string[] {
  const money = (m: DelegateMoney) => `${m.amount / 100} ${m.currency}`;
  const period = (ms: number) => ms % 86_400_000 === 0 ? `${ms / 86_400_000} d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : `${ms / 1000} s`;
  const limit = (l: DelegateLimit) => `${[l.amount ? `up to ${money(l.amount)}` : '', l.count ? `${l.count} times` : ''].filter(Boolean).join(' and ')} per ${period(l.per_ms)}`;
  const word = { auto: 'without asking', ask: 'ask me', refuse: 'never' };
  return [...p.rules.map(r => `${r.name} (${r.service}): ${word[r.mode]}${r.max ? `, up to ${money(r.max)} per order` : ''}${r.limits?.length ? `, ${r.limits.map(limit).join(', ')}` : ''}${r.filters?.length ? `; only if ${JSON.stringify(r.filters)}` : ''}${r.sellers ? `; only from ${r.sellers.join(', ')}` : ''}${r.meets ? '; meets the other party itself' : ''}`),
    ...(p.limits?.length ? [`all automatic orders together: ${p.limits.map(limit).join(', ')}`] : []), `anything else: ${word[p.otherwise]}`, `until ${p.until}`];
}

/** The delegate's side: state needs, hear what became of them, confirm meetings of the deals entrusted to it. */
export class Delegate {
  private sub: StreamSubscription | null = null;
  private work: ReturnType<typeof watchStaffTasks> | null = null;
  private listeners = new Set<() => void>();
  private needs = new Map<string, NeedStatus>();
  private acts = new Map<string, ActStatus>();
  constructor(readonly keys: KeyPair, readonly agent: { did: Did; url: string }) {}

  /** Connect to the person's agent: current statuses come first, then every change at once. */
  async connect(): Promise<void> {
    const heard = () => { for (const f of [...this.listeners]) f(); };
    this.sub = subscribeStream(this.agent.url, this.keys, this.agent.did, MT_DELEGATE_WATCH, null, { onEvent: env => {
      if (env.type !== MT_DELEGATE_STATUS) return;
      const b = env.body as { needs?: NeedStatus[]; acts?: ActStatus[] };
      for (const n of b.needs ?? []) this.needs.set(n.id, n);
      for (const a of b.acts ?? []) this.acts.set(a.act, a);
      heard();
    } });
    this.work = watchStaffTasks(this.agent.url, this.keys, this.agent.did, { onAssign: heard, onRelease: heard });
    await Promise.all([this.sub.ready, this.work.ready]);
  }
  close() { this.sub?.close(); this.work?.close(); this.sub = this.work = null; }

  /** State a need. Repeating it with the same id is harmless: the agent answers with the status of the first one. */
  async need(n: DelegateNeed): Promise<NeedStatus> {
    const s = (await request(new HttpChannel(this.agent.url), this.keys, createEnvelope(this.keys, { to: this.agent.did, type: MT_DELEGATE_NEED, body: n as unknown as Json }), MT_DELEGATE_STATUS)).body as unknown as NeedStatus;
    if (!this.needs.has(n.id)) this.needs.set(n.id, s);
    return s;
  }
  private when<T>(get: () => T | undefined | null | false): Promise<T> {
    return new Promise(res => { const f = () => { const x = get(); if (x) { this.listeners.delete(f); res(x); } }; this.listeners.add(f); f(); });
  }
  /** Wait until the need reaches one of these states (by default, any final one). */
  until(id: string, states: NeedState[] = ['done', 'refused', 'failed']): Promise<NeedStatus> { return this.when(() => { const s = this.needs.get(id); return s && states.includes(s.state) && s; }); }
  /** The deal entrusted to this delegate, with the role key. */
  task(agreement: string): Promise<StaffTask> { return this.when(() => this.work?.task(agreement)); }
  tasks(): StaffTask[] { return this.work?.tasks() ?? []; }

  /** Ask the agent about an act; if the person has to decide, wait for the answer. */
  async mayAct(agreement: string, act: string): Promise<boolean> {
    const s = (await request(new HttpChannel(this.agent.url), this.keys, createEnvelope(this.keys, { to: this.agent.did, type: MT_DELEGATE_ACT, body: { agreement, act } }), MT_DELEGATE_ACT)).body as unknown as ActStatus;
    if (s.state !== 'asked') return s.state === 'approved';
    return (await this.when(() => { const a = this.acts.get(act); return a && a.state !== 'asked' && a; })).state === 'approved';
  }
  /** Answer a meeting over the near channel with the role key; an act is signed only if the agent approved it. */
  answerMeeting(link: ProximityLink): Promise<MeetingToken | null> {
    return answerMeeting(link, { deals: this.tasks(), confirm: r => r.about === undefined ? true : this.mayAct(r.escrow, r.about) });
  }
}
