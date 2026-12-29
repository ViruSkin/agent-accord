// The owner's side of device agents (spec 01 §Device agents, ADR 0110). A device is a participant itself: it searches, agrees and
// pays without this gateway. Here the person takes a device as their own, gives it a power of attorney, an allowance and
// rules, answers its questions and takes the permission back.
import { join } from 'node:path';
import { z } from 'zod';
import { AccordError, HttpChannel, createEnvelope, isDid, replyTo, request, seal, subscribeStream, describePolicy, policyErrors, parseTime, readJson, writeJson, MT_DEVICE_ANSWER, MT_DEVICE_GRANT, MT_DEVICE_HELLO, MT_DEVICE_PROBLEM, MT_DEVICE_PAIR, MT_DEVICE_STATUS, MT_DEVICE_WATCH,
  type DeviceMoney, type DevicePolicy, type DeviceQuestion, type DeviceStatus, type Did, type Json, type MessageHandler, type NeedStatus, type StreamSubscription } from 'accord-core';
import type { DeviceGrant } from '../../accord-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { askHuman, type Tool } from './tools.ts';

/** Shown by the device: where it is and the code that proves the person has it in their hands. */
export interface DeviceLink { did: Did; url: string; code?: string }
interface Saved {
  did: Did; url: string; name: string; policy: DevicePolicy; power: string; allowance: string; granted_at: string; revoked_at: string | null;
  /** The device is a common one: its money comes from this joint purse and goes back to it. */ purse?: string;
  orders: NeedStatus[];
  /** Answers already given: repeated if the device was offline. allowance — opened for this one order. */
  answers: Record<string, { ok: boolean; allowance?: string; need?: string; settled?: true }>;
}

export class Devices {
  private all: Saved[];
  private subs = new Map<Did, StreamSubscription>();
  private online = new Set<Did>();
  /** Questions already on the person's page. */
  private shown = new Set<string>();
  private stopped = false;

  constructor(private readonly gw: Gateway) { this.all = readJson<Saved[]>(this.file, []); }
  private get file() { return join(this.gw.dir, 'devices.json'); }
  private save() { writeJson(this.file, this.all); }
  private active(did: string): Saved { const d = this.all.find(x => x.did === did && !x.revoked_at); if (!d) throw new Error('no such device'); return d; }
  private async send(url: string, to: Did, type: string, body: Json): Promise<Json> { return (await request(new HttpChannel(url), this.gw.agent.keys, createEnvelope(this.gw.agent.keys, { to, type, body }), type)).body; }

  list() { return this.all.map(d => ({ did: d.did, name: d.name, online: this.online.has(d.did), granted_at: d.granted_at, revoked_at: d.revoked_at, rules: describePolicy(d.policy), orders: d.orders.slice(-10) })); }

  /** The gateway is online: hear out every device — what it bought meanwhile and what it wants to ask. */
  async start(): Promise<void> { await Promise.all(this.all.filter(d => !d.revoked_at).map(d => this.connect(d).catch(() => { /* the device is offline: it will say so itself when it is back */ }))); }
  stop(): void { this.stopped = true; for (const s of this.subs.values()) s.close(); this.subs.clear(); }

  private async connect(d: Saved): Promise<void> {
    if (this.stopped) return;
    const old = this.subs.get(d.did);
    const sub: StreamSubscription = subscribeStream(d.url, this.gw.agent.keys, d.did, MT_DEVICE_WATCH, { url: this.gw.url } as Json, {
      onEvent: env => { if (env.type === MT_DEVICE_STATUS) this.heard(d, env.body as unknown as DeviceStatus); },
      keep: 'always',
      onDown: () => this.online.delete(d.did), onUp: () => this.online.add(d.did),
      onClose: () => { if (this.subs.get(d.did) === sub) { this.subs.delete(d.did); this.online.delete(d.did); } },
    });
    // one subscription per device; if it is offline now, this one gets through when the device is back
    this.subs.set(d.did, sub);
    old?.close();
    await sub.ready;
  }

  static check(policy: DevicePolicy, allowance: DeviceMoney): void {
    const e = policyErrors(policy);
    if (!Number.isSafeInteger(allowance.amount) || allowance.amount < 1 || !allowance.currency) e.push('allowance: { amount, currency }');
    if (!e.length && !((parseTime(policy.until) ?? 0) > Date.now())) e.push('until: a date in the future');
    if (e.length) throw new Error(e.join('; '));
  }
  /**
   * Give a device the right to order: a power of attorney for the spheres of the rules and an allowance on the network. Again for the same
   * device — new rules and a new allowance; the previous ones are closed. Only after the person's decision.
   */
  async grant(link: DeviceLink, name: string, policy: DevicePolicy, allowance: DeviceMoney, purse?: string): Promise<void> {
    Devices.check(policy, allowance);
    const a = this.gw.agent, owner = this.gw.owner(), old = this.all.find(x => x.did === link.did && !x.revoked_at);
    const p = await this.send(link.url, link.did, MT_DEVICE_PAIR, { ...(link.code ? { code: link.code } : {}), url: this.gw.url }) as unknown as { ref: string; key: Did; pay_to: never; services: string[] };
    const missing = policy.rules.filter(r => !p.services.includes(r.service)).map(r => r.service);
    if (missing.length) throw new Error(`the device cannot order: ${missing.join(', ')}; it can: ${p.services.join(', ')}`);
    const profiles = policy.otherwise === 'ask' ? p.services : [...new Set(policy.rules.filter(r => r.mode !== 'refuse').map(r => r.service))];
    const power = a.grantPowerKit(link.did, { profiles, roles: ['*'] }, { ttlMs: Date.parse(policy.until) - Date.now() });
    const escrow = await a.openAllowance(p, { ...allowance, power: power.power, ...(purse ? { purse: { id: purse, title: name } } : {}) });
    const g: DeviceGrant = { name, policy, power, allowance: escrow, ref: p.ref, place: { zone: owner.zone, address: owner.address }, ...(purse ? { back: a.purses.address(purse) } : {}) };
    try { await this.send(link.url, link.did, MT_DEVICE_GRANT, { sealed: await seal(g as unknown as Json, [link.did]) } as unknown as Json); }
    catch (e) { await a.revokePower(power.power.document.id); throw e; }                 // the allowance closes with it
    this.all = this.all.filter(x => x !== old);
    const d: Saved = { did: link.did, url: link.url, name, policy, power: power.power.document.id, allowance: escrow, granted_at: new Date().toISOString(), revoked_at: null, ...(purse ? { purse } : {}), orders: old?.orders ?? [], answers: {} };
    this.all.push(d); this.save();
    if (old) await a.revokePower(old.power);
    await this.connect(d);
  }
  /** Take the permission back: a network operation. Counterparties refuse the device from that moment, its allowances close and the money returns, whether it is online or not. */
  async revoke(did: Did): Promise<void> {
    const d = this.active(did), r = await this.gw.agent.revokePower(d.power);
    if (!r.ok) throw new Error(r.error ?? 'the network did not accept the revocation');
    d.revoked_at = new Date().toISOString(); this.save();
    this.subs.get(did)?.close(); this.subs.delete(did);
  }

  /** What a dispute over an order would cost; nothing is changed yet. */
  async disputeCost(did: Did, order: string, reason: string): Promise<{ title: string; fee: DeviceMoney }> {
    const d = this.active(did);
    return await this.send(d.url, d.did, MT_DEVICE_PROBLEM, { need: order, reason }) as unknown as { title: string; fee: DeviceMoney };
  }
  /** Something is wrong with an order: the device stops the payout, the arbiter's fee is put up from our money. Only after the person's decision. */
  async dispute(did: Did, order: string, reason: string, fee: DeviceMoney): Promise<void> {
    const d = this.active(did);
    const { question: q } = await this.send(d.url, d.did, MT_DEVICE_PROBLEM, { need: order, reason, confirm: true }) as unknown as { question: DeviceQuestion | null };
    if (!q) throw new Error('this order is already disputed');
    if (q.amount?.amount !== fee.amount || q.amount.currency !== fee.currency) throw new Error('the arbiter\'s fee is not the one confirmed');
    this.shown.add(`${d.did} ${q.id}`);
    await this.answer(d, q, true);
  }

  private heard(d: Saved, s: DeviceStatus): void {
    if (d.revoked_at) return;
    for (const n of s.needs ?? []) {
      const i = d.orders.findIndex(x => x.id === n.id);
      if (i >= 0 && d.orders[i]!.at === n.at) continue;
      if (i >= 0) d.orders[i] = n; else d.orders.push(n);
      d.orders.splice(0, d.orders.length - 200);
      this.gw.push('device.order', { device: d.name, ...n } as unknown as Json);
      // money given for one order and not needed for it comes back
      if (['done', 'refused', 'failed'].includes(n.state)) for (const x of Object.values(d.answers)) if (x.need === n.id && x.allowance && !x.settled) {
        x.settled = true;
        if (!this.gw.agent.party?.deal(x.allowance)?.closed) void this.gw.agent.closeAllowance(x.allowance).catch(() => {});
      }
    }
    for (const n of s.notices ?? []) this.gw.push('device.notice', { device: d.name, ...n } as unknown as Json);
    this.save();
    for (const q of s.questions ?? []) this.question(d, q);
  }

  private question(d: Saved, q: DeviceQuestion): void {
    if (d.answers[q.id]) { void this.reply(d, q.id).catch(() => {}); return; }
    const key = `${d.did} ${q.id}`;
    if (this.shown.has(key)) return;
    this.shown.add(key);
    // the device's own words go under its key: they must not replace what the gateway says about the question
    this.gw.requestConfirmation(`${d.name}: ${q.title}${q.amount ? `, up to ${q.amount.amount / 100} ${q.amount.currency}` : ''}`,
      { device: d.name, did: d.did, why_asked: q.why, ...(q.says ? { device_says: q.says } : {}), order: (q.details ?? null) as Json },
      async () => { await this.answer(d, q, true); return { device: d.name, answered: 'yes' } as unknown as Json; }, () => { void this.answer(d, q, false).catch(() => {}); });
  }
  private async answer(d: Saved, q: DeviceQuestion, ok: boolean): Promise<void> {
    if (d.revoked_at) throw new Error('the permission has already been taken back');
    let allowance: string | undefined;
    if (ok && q.amount && q.pay) {
      const power = this.gw.agent.powersGranted().find(h => h.document.id === d.power)!;
      allowance = await this.gw.agent.openAllowance(q.pay as never, { ...q.amount, power, ...(d.purse ? { purse: { id: d.purse, title: `${d.name}: ${q.title}` } } : {}) });
    }
    d.answers[q.id] = { ok, ...(allowance ? { allowance } : {}), ...(q.need ? { need: q.need } : {}) }; this.save();
    // offline right now — it will repeat the question when it is back and get the same answer
    await this.reply(d, q.id).catch(() => {});
  }
  private async reply(d: Saved, id: string): Promise<void> { const { ok, allowance } = d.answers[id]!; await this.send(d.url, d.did, MT_DEVICE_ANSWER, { question: id, ok, ...(allowance ? { allowance } : {}) }); }

  handlers(): Record<string, MessageHandler> {
    return { [MT_DEVICE_HELLO]: async env => {
      const d = this.all.find(x => x.did === env.from && !x.revoked_at), url = (env.body as { url?: unknown } | null)?.url;
      if (!d || typeof url !== 'string') throw new AccordError('forbidden', 'this is not the person\'s device');
      d.url = url; this.save();
      void this.connect(d).catch(() => {});
      return replyTo(this.gw.agent.keys, env, { type: MT_DEVICE_HELLO, body: { ok: true } });
    } };
  }
}

const money = z.object({ amount: z.number().int().positive().describe('in minor units (cents, satang)'), currency: z.string() });
const limit = z.object({ per_ms: z.number().int().positive(), amount: money.optional(), count: z.number().int().positive().optional() });

/** Tools for the AI: propose rules for a device and see what devices bought. The person approves every change. */
export function deviceTools(gw: Gateway): Tool[] {
  const D = gw.devices;
  return [{
    name: 'accord_devices', title: 'The person\'s devices',
    description: 'Appliances, vehicles and bots that order by themselves for the person: their rules, whether they are online, latest orders. Their questions come as confirmations.',
    input: z.object({}),
    async run() { return { devices: D.list() } as unknown as Json; },
  }, {
    name: 'accord_device_grant', title: 'Let a device order by itself',
    description: 'Give a device (link — the did, address and code it shows) a power of attorney, an allowance on the network (the most it can spend without asking) and rules. The first fitting rule applies: mode auto — by itself, within max per order and limits per period (both are mandatory); ask — asks the person every time, and a "yes" gives it the money for that order; refuse — never. service — a sphere profile without a version (commerce, repair…); filters — conditions on the found offer in the format of accord_search. Repeat to change the rules or top up. The person confirms it.',
    input: z.object({ link: z.object({ did: z.string(), url: z.string(), code: z.string().optional() }), name: z.string().describe('what the person calls the device'), allowance: money, policy: z.object({
      rules: z.array(z.object({ name: z.string(), service: z.string(), filters: z.array(z.record(z.string(), z.any())).optional(), sellers: z.array(z.string()).optional(), mode: z.enum(['auto', 'ask', 'refuse']), max: money.optional(), limits: z.array(limit).optional() })),
      limits: z.array(limit).optional().describe('over all its own orders together'), otherwise: z.enum(['ask', 'refuse']), until: z.string().describe('ISO date') }), purse: z.string().optional().describe('a common device: a joint purse from accord_purses pays, by its rules') }),
    async run(x) {
      const link = x.link as unknown as DeviceLink, name = String(x.name), policy = x.policy as unknown as DevicePolicy, allowance = x.allowance as DeviceMoney;
      if (!isDid(link.did)) throw new Error('link: the did of the device');
      Devices.check(policy, allowance);
      return askHuman(gw, `Let the device ${link.did} order by itself; you will see it as "${name}"`, { did: link.did, address: link.url, name, allowance: allowance as unknown as Json, ...(x.purse ? { from_purse: String(x.purse) } : {}), rules: describePolicy(policy) } as unknown as Json, async () => { await D.grant(link, name, policy, allowance, x.purse as string | undefined); return { granted: name } as unknown as Json; });
    },
  }, {
    name: 'accord_device_problem', title: 'Something is wrong with what a device ordered',
    description: 'Wrong item, damage, not delivered, an inflated bill: the device stops the payout and opens a dispute with the arbiter. order — its id from accord_devices. The person confirms it: the arbiter\'s fee is a deposit from their money, it comes back if they are right.',
    input: z.object({ did: z.string(), order: z.string(), reason: z.string().min(1).describe('what is wrong, in the person\'s words') }),
    async run(x) {
      const did = x.did as Did, order = String(x.order), reason = String(x.reason), d = D.list().find(y => y.did === did && !y.revoked_at);
      if (!d) throw new Error('no such device');
      const { title, fee } = await D.disputeCost(did, order, reason);
      return askHuman(gw, `Open a dispute about "${title}" ordered by ${d.name} (deposit ${fee.amount / 100} ${fee.currency} — it returns if you are right)`, { device: d.name, order, reason, deposit: fee } as unknown as Json,
        async () => { await D.dispute(did, order, reason, fee); return { disputed: title, next: 'The outcome will come as an event of the device.' } as unknown as Json; });
    },
  }, {
    name: 'accord_device_revoke', title: 'Take the permission back',
    description: 'The device can no longer order anything and its unspent money returns, at once, even if the device is offline. The person confirms it; they can also do it themselves on their page.',
    input: z.object({ did: z.string() }),
    async run(x) {
      const d = D.list().find(y => y.did === x.did && !y.revoked_at);
      if (!d) throw new Error('no such device');
      return askHuman(gw, `Take the permission back from "${d.name}"`, { did: d.did } as unknown as Json, async () => { await D.revoke(d.did); return { revoked: d.name } as unknown as Json; });
    },
  }];
}
