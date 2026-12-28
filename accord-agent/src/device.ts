// A device agent (spec 01 §Device agents, ADR 0110): an appliance, a vehicle or a bot that searches, agrees and pays by itself,
// on its owner's behalf — under their power of attorney and from their allowance on the network. The owner's agent may be
// offline: it is needed only to answer questions, and those wait here until it connects. How the device protects its keys
// is up to its maker; what it may spend at all is held by the network.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, HttpChannel, createEnvelope, handleLogGet, isSealed, replyTo, request, serveParticipant, toB64u, unseal, decideNeed, MT_LOG_GET,
  MT_DEVICE_PAIR, MT_DEVICE_GRANT, MT_DEVICE_WATCH, MT_DEVICE_STATUS, MT_DEVICE_ANSWER, MT_DEVICE_HELLO,
  type DeviceNeed, type DeviceOffer, type DevicePolicy, type DeviceQuestion, type DeviceSpend, type DeviceStatus, type NeedStatus,
  type Did, type Json, type MeetingToken, type MessageHandler, type ProximityLink, type StreamHandler } from 'accord-core';
import { Agent, type PowerKit } from './agent.ts';

/** Where to deliver: the owner's area and exact address (the latter goes only to the carrier, sealed). */
export interface DevicePlace { zone: { lat_e6: number; lon_e6: number } | null; address: Record<string, Json> | null }
/** What the owner gives the device; sent sealed. ref — the name of the allowance key the device gave out for it. */
export interface DeviceGrant { name: string; policy: DevicePolicy; power: PowerKit; allowance: string; ref: string; place: DevicePlace }
export interface OnBehalf { principal: Did; allowance: string }

export interface PreparedOffer extends DeviceOffer {
  title: string; details: Json;
  /** Until when the quotes hold; after that the offer is looked for again. */
  valid_until: number;
  /** Conclude the deal for the owner and lock their money. */
  run(pay: OnBehalf): Promise<{ agreement: string }>;
}
/** What a service of the device works with. ask — a question to the owner that is not about money. */
export interface DeviceContext { agent: Agent; principal: Did; place: DevicePlace; ask(title: string, details: Json): Promise<boolean>; notice(title: string, details: Json): void }
/** What a device can order: one per sphere, from examples/. */
export interface DeviceService {
  /** The sphere profile without a version. */
  name: string;
  prepare(x: DeviceContext, want: Record<string, Json>): Promise<PreparedOffer>;
  /** Sign this act of our deal at a meeting? */
  act?(x: DeviceContext, agreement: string, act: string): Promise<boolean>;
  /** Watch the network events of the device's deals. */
  start?(x: { agent: Agent; context(): DeviceContext }, mine: (agreement: string) => boolean): void;
}

interface Need extends NeedStatus { need: DeviceNeed; round: number }
interface Saved {
  code: string; owner: { did: Did; url: string } | null; grant: (Omit<DeviceGrant, 'power'> & { closed?: true }) | null; refs: number;
  spent: DeviceSpend[]; needs: Need[]; questions: DeviceQuestion[]; notices: NonNullable<DeviceStatus['notices']>; deals: { agreement: string; service: string }[];
}
const KEEP_NEEDS = 200;
const publicNeed = ({ need: _n, round: _r, ...s }: Need): NeedStatus => s;

export class Device {
  private s: Saved;
  private services = new Map<string, DeviceService>();
  private offers = new Map<string, PreparedOffer>();
  private yes = new Map<string, (ok: boolean) => void>();
  private sinks = new Set<(type: string, body: Json) => void>();
  private listeners = new Set<() => void>();
  /** Purchases go one at a time: each takes the remainder the previous one left. */
  private buying: Promise<unknown> = Promise.resolve();
  private srv: ReturnType<typeof serveParticipant> | null = null;
  private off: (() => void) | null = null;

  private constructor(readonly agent: Agent, services: DeviceService[]) {
    this.s = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Saved
      : { code: toB64u(crypto.getRandomValues(new Uint8Array(16))), owner: null, grant: null, refs: 0, spent: [], needs: [], questions: [], notices: [], deals: [] };
    for (const x of services) this.services.set(x.name, x);
    // cut off in the middle of an order: the outcome is not known, so the amount stays counted. Questions about needs live on
    for (const n of this.s.needs) if (n.state === 'working') Object.assign(n, { state: 'failed', reason: 'the device was restarted: state the need again' });
    this.s.questions = this.s.questions.filter(q => q.need);
    this.save();
  }
  static async init(dir: string, services: DeviceService[]): Promise<Device> { return new Device(await Agent.init(dir), services); }
  static async open(dir: string, services: DeviceService[]): Promise<Device> { return new Device(await Agent.open(dir), services); }
  private get file() { return join(this.agent.dir, 'device.json'); }
  private save() { writeFileSync(this.file, JSON.stringify(this.s, null, 2) + '\n', { mode: 0o600 }); }

  /** Connect to the network, become reachable and tell the owner, if there is one, that we are online. */
  async start(o: { chain: { url: string; chain: string }; port: number; hostname?: string }): Promise<string> {
    const p = await this.agent.connectChain(o.chain);
    this.off = p.on(e => {
      // the owner closed the allowance (or revoked the power of attorney — then it closes by itself): nothing more to spend
      if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'close' && e.escrow === this.s.grant?.allowance) this.takenBack();
      if (e.kind === 'closed') { this.s.deals = this.s.deals.filter(d => d.agreement !== e.escrow); this.save(); }
    });
    const g = this.s.grant;
    if (g && !g.closed && p.deal(g.allowance)?.closed) this.takenBack();
    for (const [name, x] of this.services) x.start?.({ agent: this.agent, context: () => this.context() }, id => this.s.deals.some(d => d.agreement === id && d.service === name));
    this.srv = serveParticipant({ keys: this.agent.keys, handlers: this.handlers(), streams: this.streams(), log: this.agent.log, port: o.port, hostname: o.hostname ?? '127.0.0.1' });
    await this.hello();
    return this.url!;
  }
  stop() { const s = this.srv; this.srv = null; this.off?.(); s?.stop(true); this.agent.close(); }
  get url(): string | null { return this.srv ? `http://${this.srv.hostname}:${this.srv.port}` : null; }
  /** What the owner needs to take the device: shown on its screen, printed in the box, passed over the near channel. */
  pairing(): { did: Did; url: string; code: string } { return { did: this.agent.did, url: this.url!, code: this.s.code }; }

  private async hello() {
    if (!this.s.owner || !this.srv) return;
    await request(new HttpChannel(this.s.owner.url), this.agent.keys, createEnvelope(this.agent.keys, { to: this.s.owner.did, type: MT_DEVICE_HELLO, body: { url: this.url! } }), MT_DEVICE_HELLO).catch(() => { /* offline: the owner's agent will connect to us itself */ });
  }
  private takenBack() {
    if (!this.s.grant || this.s.grant.closed) return;
    this.s.grant.closed = true;
    this.s.questions = []; for (const f of this.yes.values()) f(false); this.yes.clear();
    for (const n of this.s.needs) if (n.state === 'asked') this.set(n, { state: 'refused', reason: 'the owner took the permission back' });
    this.save(); this.changed();
  }
  private grant() { const g = this.s.grant; if (!g || g.closed || !this.s.owner) throw new Error('the owner has not given the device permission to order'); return g; }
  private context(): DeviceContext {
    const g = this.grant();
    return { agent: this.agent, principal: this.s.owner!.did, place: g.place,
      ask: (title, details) => new Promise(res => { const q: DeviceQuestion = { id: toB64u(crypto.getRandomValues(new Uint8Array(12))), title, why: 'the device cannot decide this itself', details }; this.yes.set(q.id, res); this.putQuestion(q); }),
      notice: (title, details) => { const n = { at: new Date().toISOString(), title, details }; if (!this.tell({ notices: [n] })) { this.s.notices.push(n); this.save(); } } };
  }

  // ---------- needs ----------

  /** Order what is needed. Repeating with the same id does not order again. */
  need(need: DeviceNeed): NeedStatus {
    const known = this.s.needs.find(n => n.id === need.id);
    if (known) return publicNeed(known);
    this.grant();
    const n: Need = { id: need.id, state: 'working', at: new Date().toISOString(), need, round: 0 };
    this.s.needs.push(n);
    if (this.s.needs.length > KEEP_NEEDS) this.s.needs.splice(0, this.s.needs.length - KEEP_NEEDS);
    this.save();
    this.go(n, () => this.serve(n));
    return publicNeed(n);
  }
  needs(): NeedStatus[] { return this.s.needs.map(publicNeed); }
  /** Wait until the need reaches one of these states (by default, any final one). */
  until(id: string, states: NeedStatus['state'][] = ['done', 'refused', 'failed']): Promise<NeedStatus> {
    return new Promise(res => { const f = () => { const n = this.s.needs.find(x => x.id === id); if (n && states.includes(n.state)) { this.listeners.delete(f); res(publicNeed(n)); } }; this.listeners.add(f); f(); });
  }
  allowanceLeft(): number { const g = this.s.grant; return g && !g.closed ? this.agent.allowanceLeft(g.allowance) : 0; }

  private changed() { for (const f of [...this.listeners]) f(); }
  private tell(b: DeviceStatus): boolean { for (const s of this.sinks) s(MT_DEVICE_STATUS, b as unknown as Json); return this.sinks.size > 0; }
  private set(n: Need, x: Partial<NeedStatus>) {
    if (x.state && x.reason === undefined) delete n.reason;
    Object.assign(n, x, { at: new Date().toISOString() });
    this.save(); this.tell({ needs: [publicNeed(n)] }); this.changed();
  }
  private go(n: Need, f: () => Promise<void>) { void f().catch(e => this.set(n, { state: 'failed', reason: (e as Error).message })); }
  private putQuestion(q: DeviceQuestion) { this.s.questions.push(q); this.save(); this.tell({ questions: [q] }); }

  private async serve(n: Need): Promise<void> {
    const svc = this.services.get(n.need.service);
    if (!svc) throw new Error(`the device cannot order: ${n.need.service}`);
    const o = await svc.prepare(this.context(), n.need.want);
    // from here to the reservation there is no await: two needs at once cannot both take the rest of a limit
    const v = decideNeed(this.grant().policy, o, this.s.spent, Date.now());
    Object.assign(n, { title: o.title, amount: o.amount });
    if (v.decision === 'refuse') return this.set(n, { state: 'refused', reason: v.reason });
    if (v.decision === 'ask') return this.ask(n, o, v.reason);
    const spend: DeviceSpend = { need: n.id, rule: v.rule!.name, amount: o.amount, at: Date.now() };
    this.s.spent.push(spend); this.save();
    const enough = await this.buy(n, svc, o, () => this.grant().allowance);
    if (!enough) { this.s.spent = this.s.spent.filter(x => x !== spend); this.ask(n, o, 'the allowance does not have enough left'); }
  }
  /** Ask the owner; a "yes" comes with an allowance for exactly this order. */
  private ask(n: Need, o: PreparedOffer, why: string) {
    const id = `${n.id}#${++n.round}`;
    this.offers.set(id, o);
    this.set(n, { state: 'asked', reason: why });
    this.putQuestion({ id, need: n.id, title: o.title, why, ...(n.need.reason ? { says: n.need.reason } : {}), details: o.details, amount: o.amount, pay: this.agent.allowanceKey(`device:q:${id}`) as unknown as { key: Did; pay_to: Json } });
  }
  /** false — the allowance does not have enough. */
  private buy(n: Need, svc: DeviceService, o: PreparedOffer, allowance: () => string): Promise<boolean> {
    const job = this.buying.then(async () => {
      const a = allowance(), left = this.agent.allowanceLeft(a);
      if (left < o.amount.amount) return false;
      const r = await o.run({ principal: this.s.owner!.did, allowance: a });
      this.s.deals.push({ agreement: r.agreement, service: svc.name });
      this.set(n, { state: 'done', agreement: r.agreement });
      await this.seen(() => this.agent.allowanceLeft(a) !== left);
      return true;
    });
    this.buying = job.catch(() => {});
    return job;
  }
  /** Until a network event makes it so. */
  private seen(ok: () => boolean): Promise<void> {
    return new Promise(res => { if (ok()) return res(); const off = this.agent.party!.on(() => { if (ok()) { off(); res(); } }); });
  }

  private answer(b: { question?: unknown; ok?: unknown; allowance?: unknown }) {
    const q = this.s.questions.find(x => x.id === b.question);
    if (!q) return;                                                      // already answered: a repeat after a lost connection
    this.s.questions = this.s.questions.filter(x => x !== q); this.save();
    const y = this.yes.get(q.id);
    if (y) { this.yes.delete(q.id); y(b.ok === true); return; }
    const n = this.s.needs.find(x => x.id === q.need);
    if (!n || n.state !== 'asked') return;
    if (b.ok !== true) return this.set(n, { state: 'refused', reason: 'the owner declined' });
    const escrow = String(b.allowance), svc = this.services.get(n.need.service)!;
    this.agent.acceptAllowance(escrow, `device:q:${q.id}`, this.s.owner!.did);
    this.set(n, { state: 'working' });
    this.go(n, async () => {
      await this.seen(() => this.agent.allowanceLeft(escrow) >= q.amount!.amount);
      let o = this.offers.get(q.id); this.offers.delete(q.id);
      if (!o || Date.now() >= o.valid_until) {
        // the answer came later than the quotes hold: the same thing for no more money — go on, otherwise ask again
        o = await svc.prepare(this.context(), n.need.want);
        if (o.title !== q.title || o.amount.currency !== q.amount!.currency || o.amount.amount > q.amount!.amount) return this.ask(n, o, 'the offer has changed since the last question');
      }
      if (!await this.buy(n, svc, o, () => escrow)) throw new Error('the owner\'s allowance is smaller than the order');
    });
  }

  // ---------- meetings ----------

  /** Someone from our deal is nearby (a courier, a workshop). We are the party: we sign with our own role key; an act only after looking at it. */
  answerMeeting(link: ProximityLink): Promise<MeetingToken | null> {
    return this.agent.answerMeeting(link, async r => {
      if (r.about === undefined) return true;
      const d = this.s.deals.find(x => x.agreement === r.escrow);
      return !!d && await this.services.get(d.service)?.act?.(this.context(), r.escrow, r.about) === true;
    });
  }

  // ---------- messages from the owner ----------

  private owned(from: Did) { if (this.s.owner?.did !== from) throw new AccordError('forbidden', 'this is not the device\'s owner'); }
  handlers(): Record<string, MessageHandler> {
    const keys = this.agent.keys;
    return {
      [MT_LOG_GET]: env => handleLogGet(keys, this.agent.log, env),
      [MT_DEVICE_PAIR]: async env => {
        const b = (env.body ?? {}) as { code?: unknown; url?: unknown };
        if (this.s.owner) this.owned(env.from);
        else if (b.code !== this.s.code) throw new AccordError('forbidden', 'wrong code');
        if (typeof b.url !== 'string') throw new AccordError('bad_request', '{ code, url }');
        this.s.owner = { did: env.from, url: b.url };
        const ref = `device:${++this.s.refs}`; this.save();
        return replyTo(keys, env, { type: MT_DEVICE_PAIR, body: { ref, ...this.agent.allowanceKey(ref), services: [...this.services.keys()] } as unknown as Json });
      },
      [MT_DEVICE_GRANT]: async env => {
        this.owned(env.from);
        const s = (env.body as { sealed?: unknown } | null)?.sealed;
        if (!isSealed(s)) throw new AccordError('bad_request', 'the permission must be sealed');
        const { power, ...g } = await unseal(s, keys) as unknown as DeviceGrant;
        if (!this.agent.acceptPower(power)) throw new AccordError('bad_request', 'this is not a power of attorney for this device');
        this.agent.acceptAllowance(g.allowance, g.ref, env.from);
        this.s.grant = g; this.save();
        await this.seen(() => this.agent.allowanceLeft(g.allowance) > 0);
        return replyTo(keys, env, { type: MT_DEVICE_GRANT, body: { ok: true } });
      },
      [MT_DEVICE_ANSWER]: async env => {
        this.owned(env.from);
        this.answer((env.body ?? {}) as Record<string, unknown>);
        return replyTo(keys, env, { type: MT_DEVICE_ANSWER, body: { ok: true } });
      },
    };
  }
  streams(): Record<string, StreamHandler> {
    return { [MT_DEVICE_WATCH]: (env, send) => {
      this.owned(env.from);
      const url = (env.body as { url?: unknown } | null)?.url;
      if (typeof url === 'string') this.s.owner!.url = url;
      send(MT_DEVICE_STATUS, { needs: this.s.needs.slice(-20).map(publicNeed), questions: this.s.questions, notices: this.s.notices } as unknown as Json);
      this.s.notices = []; this.save();
      this.sinks.add(send);
      // the connection dropped: if the owner's agent is still there, it will subscribe again on our word
      return () => { this.sinks.delete(send); void this.hello(); };
    } };
  }
}
