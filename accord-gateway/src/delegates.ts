// Delegates: the person's devices, vehicles and bots that order things through the person's agent (spec 01 §Delegates,
// ADR 0110). A delegate only states a need. The offer is found here, the rules are checked here, the money and the keys
// stay here. What a sphere can do for delegates is a DelegateService from examples/.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AccordError, replyTo, isDid, staffAssignment, MT_STAFF_WATCH, MT_STAFF_ASSIGN, MT_STAFF_RELEASE, MT_DELEGATE_NEED, MT_DELEGATE_WATCH, MT_DELEGATE_STATUS, MT_DELEGATE_ACT,
  policyErrors, decideNeed, describePolicy, type ActStatus, type DelegateNeed, type DelegateOffer, type DelegatePolicy, type DelegateRule, type DelegateSpend, type NeedStatus,
  type Did, type Json, type MessageHandler, type StreamHandler } from 'accord-core';
import type { Gateway } from './gateway.ts';
import { askHuman, type Tool } from './tools.ts';
import type { PaymentRequest } from './ap2/mandates.ts';

/** An offer found for a need: what to show the person and how to conclude the deal. */
export interface PreparedOffer extends DelegateOffer {
  title: string; details: Json;
  payment?: PaymentRequest;
  /** Until when the quotes hold; after that the offer is looked for again. */
  valid_until: number;
  /** Conclude the deal and lock the money: the agreement and the person's role in it. */
  run(): Promise<{ agreement: string; role: string }>;
}
export interface DelegateService {
  name: string;
  /** Find an offer. want comes from the device: check it as input from a stranger. */
  prepare(gw: Gateway, want: Record<string, Json>): Promise<PreparedOffer>;
  /** May the delegate sign this act of its deal: true, or what the person has to look at. Throws — no. */
  act?(gw: Gateway, agreement: string, act: string): Promise<true | { title: string; details: Json }>;
  /** Started with the gateway (deal events). mine — is this deal entrusted to a delegate through this service. */
  start?(gw: Gateway, mine: (agreement: string) => boolean): void;
}

interface Task { agreement: string; role: string; service: string; meets: boolean; acts: Record<string, ActStatus['state']> }
interface Saved { did: Did; name: string; policy: DelegatePolicy; granted_at: string; revoked_at: string | null; spent: DelegateSpend[]; needs: NeedStatus[]; tasks: Task[] }

/** So many needs of one delegate may be open at once: a hacked device must not flood the person with questions. */
const OPEN_NEEDS = 5;
const KEEP_NEEDS = 200;
const isOpen = (n: NeedStatus) => n.state === 'working' || n.state === 'asked';

export class Delegates {
  private all: Saved[];
  private services = new Map<string, DelegateService>();
  private statusSinks = new Map<Did, Set<(type: string, body: Json) => void>>();
  private taskSinks = new Map<Did, Set<(type: string, body: Json) => void>>();

  constructor(private readonly gw: Gateway) {
    this.all = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Saved[] : [];
    // questions to the person do not survive a restart. An order cut off in the middle may have gone through: its amount stays counted
    for (const d of this.all) for (const n of d.needs) if (isOpen(n)) Object.assign(n, { state: 'failed', reason: 'the gateway was restarted: state the need again' });
  }
  private get file() { return join(this.gw.dir, 'delegates.json'); }
  private save() { writeFileSync(this.file, JSON.stringify(this.all, null, 2) + '\n', { mode: 0o600 }); }
  private active(did: Did): Saved { const d = this.all.find(x => x.did === did && !x.revoked_at); if (!d) throw new AccordError('forbidden', 'this is not a delegate of the person'); return d; }

  register(services: DelegateService[]): void {
    for (const s of services) { this.services.set(s.name, s); s.start?.(this.gw, id => this.all.some(d => d.tasks.some(t => t.agreement === id && t.service === s.name))); }
  }
  serviceNames(): string[] { return [...this.services.keys()]; }

  // ---------- the person's side ----------

  list() { return this.all.map(d => ({ did: d.did, name: d.name, granted_at: d.granted_at, revoked_at: d.revoked_at, rules: describePolicy(d.policy), needs: d.needs.slice(-10) })); }
  check(did: string, policy: DelegatePolicy): void {
    if (!isDid(did) || did === this.gw.agent.did) throw new Error('did: the did of the device');
    const e = policyErrors(policy);
    for (const r of e.length ? [] : policy.rules) if (!this.services.has(r.service)) e.push(`rule "${r.name}": no service ${r.service}; available: ${this.serviceNames().join(', ') || 'none'}`);
    if (e.length) throw new Error(e.join('; '));
  }
  /** Add a delegate or replace its rules (what it has already spent stays counted). Only after the person's decision. */
  grant(did: Did, name: string, policy: DelegatePolicy): void {
    this.check(did, policy);
    const old = this.all.find(x => x.did === did);
    if (old) Object.assign(old, { name, policy, granted_at: new Date().toISOString(), revoked_at: null });
    else this.all.push({ did, name, policy, granted_at: new Date().toISOString(), revoked_at: null, spent: [], needs: [], tasks: [] });
    this.save();
  }
  /** Take the permission back: at once, and questions already asked are void. Role keys of open deals work until those deals close. */
  revoke(did: Did): void {
    const d = this.active(did);
    d.revoked_at = new Date().toISOString();
    for (const n of d.needs) if (n.state === 'asked') this.set(d, n, { state: 'refused', reason: 'the permission was revoked' });
    for (const t of d.tasks) this.toTasks(did, MT_STAFF_RELEASE, { escrow: t.agreement });
    d.tasks = [];
    this.save();
    for (const s of [...(this.statusSinks.get(did) ?? []), ...(this.taskSinks.get(did) ?? [])]) s('accord.error', { code: 'forbidden', message: 'the permission was revoked' });
    this.statusSinks.delete(did); this.taskSinks.delete(did);
  }

  // ---------- needs ----------

  private set(d: Saved, n: NeedStatus, x: Partial<NeedStatus>): void {
    Object.assign(n, x, { at: new Date().toISOString() });
    if (x.state && x.state !== 'asked' && x.reason === undefined) delete n.reason;
    this.save();
    this.gw.push('delegate.need', { delegate: d.name, ...n } as unknown as Json);
    for (const s of this.statusSinks.get(d.did) ?? []) s(MT_DELEGATE_STATUS, { needs: [n] } as unknown as Json);
  }

  private need(from: Did, body: unknown): NeedStatus {
    const d = this.active(from), b = (body ?? {}) as Partial<DelegateNeed>;
    if (typeof b.id !== 'string' || !b.id || b.id.length > 64 || typeof b.service !== 'string' || !b.want || typeof b.want !== 'object' || Array.isArray(b.want) || (b.reason !== undefined && (typeof b.reason !== 'string' || b.reason.length > 300)))
      throw new AccordError('bad_request', '{ id, service, want, reason? }');
    const known = d.needs.find(n => n.id === b.id);
    if (known) return { ...known };
    if (d.needs.filter(isOpen).length >= OPEN_NEEDS) throw new AccordError('rate_limited', `no more than ${OPEN_NEEDS} open needs`);
    const n: NeedStatus = { id: b.id, state: 'working', at: new Date().toISOString() };
    d.needs.push(n);
    if (d.needs.length > KEEP_NEEDS) d.needs.splice(0, d.needs.length - KEEP_NEEDS);
    this.save();
    void this.serve(d, n, b as DelegateNeed).catch(e => this.set(d, n, { state: 'failed', reason: (e as Error).message }));
    return { ...n };
  }

  private async serve(d: Saved, n: NeedStatus, need: DelegateNeed): Promise<void> {
    const svc = this.services.get(need.service);
    if (!svc || (d.policy.otherwise === 'refuse' && !d.policy.rules.some(r => r.service === need.service))) return this.set(d, n, { state: 'refused', reason: 'not allowed' });
    const found = await svc.prepare(this.gw, need.want);
    // from here to the reservation there is no await: two needs at once cannot both take the rest of a limit
    if (d.revoked_at) return this.set(d, n, { state: 'refused', reason: 'the permission was revoked' });
    const v = decideNeed(d.policy, found, d.spent, Date.now());
    if (v.decision === 'refuse') return this.set(d, n, { state: 'refused', reason: v.reason });
    if (v.decision === 'auto') {
      const spend: DelegateSpend = { need: n.id, rule: v.rule!.name, amount: found.amount, at: Date.now() };
      d.spent.push(spend); this.save();
      return this.conclude(d, n, svc, v.rule, found);
    }
    this.set(d, n, { state: 'asked', reason: v.reason });
    this.gw.requestConfirmation(`${d.name} asks: ${found.title}, up to ${found.amount.amount / 100} ${found.amount.currency}`,
      { delegate: d.name, why_asked: v.reason, ...(need.reason ? { delegate_says: need.reason } : {}), offer: found.details } as unknown as Json, async () => {
        if (n.state !== 'asked') throw new Error('the need is no longer open');
        this.set(d, n, { state: 'working' });
        try {
          let offer = found;
          if (Date.now() >= found.valid_until) {
            offer = await svc.prepare(this.gw, need.want);
            if (offer.seller !== found.seller || offer.amount.currency !== found.amount.currency || offer.amount.amount > found.amount.amount) throw new Error('the offer has changed since the question: state the need again');
          }
          await this.conclude(d, n, svc, v.rule, offer);
        } catch (e) { if (isOpen(n)) this.set(d, n, { state: 'failed', reason: (e as Error).message }); throw e; }
        return { delegate: d.name, need: n.id, agreement: n.agreement ?? null } as unknown as Json;
      }, () => { if (n.state === 'asked') this.set(d, n, { state: 'refused', reason: 'the person declined' }); }, found.payment);
  }

  private async conclude(d: Saved, n: NeedStatus, svc: DelegateService, rule: DelegateRule | null, o: PreparedOffer): Promise<void> {
    // a failure here does not free the limit: the money may already be locked, and the person will see it
    const r = await o.run();
    const t: Task = { agreement: r.agreement, role: r.role, service: svc.name, meets: !!rule?.meets && !d.revoked_at, acts: {} };
    d.tasks.push(t);
    this.set(d, n, { state: 'done', agreement: r.agreement });
    if (t.meets) this.toTasks(d.did, MT_STAFF_ASSIGN, { tasks: [await this.assignment(d.did, t)] } as unknown as Json);
  }

  // ---------- meetings: the role key of one deal ----------

  private toTasks(did: Did, type: string, body: Json) { for (const s of this.taskSinks.get(did) ?? []) s(type, body); }
  private assignment(did: Did, t: Task) {
    const offer = this.gw.agent.deals.agreement(t.agreement as never)!.offer;
    const peers = ((offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
    return staffAssignment(did, { escrow: t.agreement, role: t.role, seed: this.gw.agent.party!.dealSeed(t.agreement), peers });
  }
  /** A deal has closed: the delegate forgets its key. */
  dealClosed(agreement: string): void {
    for (const d of this.all) if (d.tasks.some(t => t.agreement === agreement)) { d.tasks = d.tasks.filter(t => t.agreement !== agreement); this.save(); this.toTasks(d.did, MT_STAFF_RELEASE, { escrow: agreement }); }
  }

  private async act(from: Did, body: unknown): Promise<ActStatus> {
    const d = this.active(from), b = (body ?? {}) as { agreement?: unknown; act?: unknown };
    const agreement = String(b.agreement), act = String(b.act), t = d.tasks.find(x => x.agreement === agreement && x.meets), svc = t && this.services.get(t.service);
    if (!t || !svc?.act) throw new AccordError('forbidden', 'the deal is not entrusted to this delegate');
    if (t.acts[act]) return { agreement, act, state: t.acts[act]! };
    let v: true | { title: string; details: Json };
    try { v = await svc.act(this.gw, agreement, act); } catch (e) { return { agreement, act, state: 'refused', reason: (e as Error).message }; }
    const set = (state: ActStatus['state']) => { t.acts[act] = state; this.save(); if (state !== 'asked') for (const s of this.statusSinks.get(d.did) ?? []) s(MT_DELEGATE_STATUS, { acts: [{ agreement, act, state }] } as unknown as Json); };
    if (v === true) { set('approved'); return { agreement, act, state: 'approved' }; }
    if (!t.acts[act]) {
      set('asked');
      this.gw.requestConfirmation(`${d.name}: ${v.title}`, { agreement, act, ...(v.details as Record<string, Json>) }, async () => { set('approved'); return 'the act is approved'; }, () => set('refused'));
    }
    return { agreement, act, state: t.acts[act]! };
  }

  // ---------- wiring into the gateway's server ----------

  handlers(): Record<string, MessageHandler> {
    const keys = this.gw.agent.keys;
    return {
      [MT_DELEGATE_NEED]: async env => replyTo(keys, env, { type: MT_DELEGATE_STATUS, body: this.need(env.from, env.body) as unknown as Json }),
      [MT_DELEGATE_ACT]: async env => replyTo(keys, env, { type: MT_DELEGATE_ACT, body: await this.act(env.from, env.body) as unknown as Json }),
    };
  }
  streams(): Record<string, StreamHandler> {
    const sink = (map: Map<Did, Set<(type: string, body: Json) => void>>, did: Did, send: (type: string, body: Json) => void) => {
      const s = map.get(did) ?? new Set(); s.add(send); map.set(did, s);
      return () => { s.delete(send); };
    };
    return {
      [MT_DELEGATE_WATCH]: (env, send) => {
        const d = this.active(env.from), off = sink(this.statusSinks, d.did, send);
        send(MT_DELEGATE_STATUS, { needs: d.needs, acts: d.tasks.flatMap(t => Object.entries(t.acts).map(([act, state]) => ({ agreement: t.agreement, act, state }))) } as unknown as Json);
        return off;
      },
      [MT_STAFF_WATCH]: (env, send) => {
        const d = this.active(env.from), off = sink(this.taskSinks, d.did, send);
        void Promise.all(d.tasks.filter(t => t.meets).map(t => this.assignment(d.did, t))).then(tasks => send(MT_STAFF_ASSIGN, { tasks } as unknown as Json), () => {});
        return off;
      },
    };
  }
}

const money = z.object({ amount: z.number().int().positive().describe('in minor units (cents, satang)'), currency: z.string() });
const limit = z.object({ per_ms: z.number().int().positive(), amount: money.optional(), count: z.number().int().positive().optional() });

/** Tools for the AI: propose rules for a device and see what devices did. The person approves every change. */
export function delegateTools(gw: Gateway): Tool[] {
  const D = gw.delegates;
  if (!D.serviceNames().length) return [];
  return [{
    name: 'accord_delegates', title: 'The person\'s devices and bots',
    description: `Devices, vehicles and bots allowed to order through this gateway: their rules and latest needs. Services they can use: ${D.serviceNames().join(', ')}.`,
    input: z.object({}),
    async run() { return { delegates: D.list(), services: D.serviceNames() } as unknown as Json; },
  }, {
    name: 'accord_delegate_grant', title: 'Allow a device or a bot to order',
    description: 'Set what a device (by its did) may order: the first fitting rule applies. mode auto — without asking, within max per order and limits per period (both are mandatory); ask — the person is asked every time; refuse — never. filters are conditions on the found offer in the format of accord_search. meets — the device itself accepts the delivery or hands itself over. A new grant replaces the previous rules. The person confirms it.',
    input: z.object({ did: z.string(), name: z.string().describe('what the person calls the device'), policy: z.object({
      rules: z.array(z.object({ name: z.string(), service: z.string(), filters: z.array(z.record(z.string(), z.any())).optional(), sellers: z.array(z.string()).optional(), mode: z.enum(['auto', 'ask', 'refuse']), max: money.optional(), limits: z.array(limit).optional(), meets: z.boolean().optional() })),
      limits: z.array(limit).optional().describe('over all automatic orders together'), otherwise: z.enum(['ask', 'refuse']), until: z.string().describe('ISO date') }) }),
    async run(x) {
      const did = String(x.did) as Did, name = String(x.name), policy = x.policy as unknown as DelegatePolicy;
      D.check(did, policy);
      return askHuman(gw, `Allow "${name}" to order by these rules`, { did, name, rules: describePolicy(policy) } as unknown as Json, async () => { D.grant(did, name, policy); return { granted: name } as unknown as Json; });
    },
  }, {
    name: 'accord_delegate_revoke', title: 'Take the permission back',
    description: 'The device can no longer order anything, at once. The person confirms it; they can also do it themselves on their page.',
    input: z.object({ did: z.string() }),
    async run(x) {
      const d = D.list().find(y => y.did === x.did && !y.revoked_at);
      if (!d) throw new Error('no such delegate');
      return askHuman(gw, `Take the permission back from "${d.name}"`, { did: d.did } as unknown as Json, async () => { D.revoke(d.did); return { revoked: d.name } as unknown as Json; });
    },
  }];
}
