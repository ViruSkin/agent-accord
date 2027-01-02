// The gateway lets any external AI agent act in Accord on behalf of a person.
// The person's keys, passport and account stay in the gateway. The AI asks; the gateway signs by the person's rules.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atTime, isDid, readJson, toB64u, writeFileAtomic, writeJson, type Did, type Json, type TrustedChain, type MeetingToken, type ProximityLink } from 'accord-core';
import { Agent } from '../../accord-agent/src/index.ts';
import { Ap2 } from './ap2/ap2.ts';
import { Devices } from './devices.ts';
import type { PaymentRequest } from './ap2/mandates.ts';

/** What the person has allowed and what the gateway knows about them. It never goes to the AI in full. */
export interface Owner {
  /** An approximate point for searching nearby and for delivery quotes (not the exact address). */
  zone: { lat_e6: number; lon_e6: number } | null;
  /** The exact address: goes only to the carrier, sealed. The AI does not see it. */
  address: Record<string, Json> | null;
  /** Every payment only after the person's confirmation (always true at the concept stage). */
  require_confirmation: true;
}

/** The network to connect to. light, copy — see Agent.connectChain. */
export type ChainAt = { did: Did } & Parameters<Agent['connectChain']>[0];

export interface GatewayEvent { seq: number; at: string; kind: string; data: Json;
  /** The AI connection whose request this is about: others do not see it. None — about the person's affairs in general (deals, account, devices). */
  client?: string }

/** Events kept for those who read by number; older ones are dropped. */
export const MAX_EVENTS = 1000;
/** Requests of one AI connection waiting for the person at the same time. */
export const MAX_PENDING = 50;
/** Decided requests kept for the person's page. */
export const MAX_DECIDED = 200;
/** A request nobody answered: the prices and circumstances have changed, it must not be approved by accident days later. */
export const CONFIRMATION_TTL_MS = 24 * 3_600_000;
const MAX_NAMES = 5000;

export interface PendingConfirmation {
  id: string;
  title: string;
  details: Json;
  created_at: string;
  status: 'pending' | 'confirmed' | 'declined' | 'expired';
  /** Payment: to whom, how much, for what. If present, it can be paid by AP2 mandates (ap2_checkout, ap2_pay). */
  payment?: PaymentRequest;
  /** Confirmed only on the person's device — by its signature under the user credential (ADR 0069), not on the page. */
  device?: true;
}

/** An AI agent's connection: a name for the person and the hash of the key. */
export interface AiClient { id: string; name: string; hash: string; created_at: string; revoked_at: string | null }
const hashToken = (t: string) => new Bun.CryptoHasher('sha256').update(t).digest('hex');

export class Gateway {
  readonly agent: Agent;
  /** The person's link to the confirmations page. The AI does not receive it. */
  readonly ownerToken: string;
  private events: GatewayEvent[] = [];
  private seq = 0;
  private waiters = new Set<(e: GatewayEvent) => void>();
  private pending = new Map<string, PendingConfirmation & { action: () => Promise<Json>; declined?: () => void; client?: string; stop?: () => void }>();
  private decided: string[] = [];
  /** Which AI connection the current call came from. */
  private caller = new AsyncLocalStorage<string>();
  /** Names from passports the gateway has verified itself (authors of finds). */
  private names = new Map<string, string>();
  private ledgerStops: (() => void)[] = [];
  /** The gateway's address for other participants (set by the service at startup): they fetch the person's journal and request quotes there. */
  url: string | null = null;
  /** Networks whose closure certificates we trust when computing reputation (the network's did and its validators). */
  trustedChains: TrustedChain[] = [];
  /** AP2: mandates, receipts, payment without the person within open mandates (ADR 0033). */
  readonly ap2: Ap2 = new Ap2(this);
  /** The person's device agents: they order by themselves by the person's rules (ADR 0110). */
  readonly devices: Devices;

  private constructor(readonly dir: string, agent: Agent, token: string) { this.agent = agent; this.ownerToken = token; this.devices = new Devices(this); }

  static paths(dir: string) { return { owner: join(dir, 'owner.json'), token: join(dir, 'owner-token'), clients: join(dir, 'clients.json'), spheres: join(dir, 'spheres-open.json') }; }

  static async init(dir: string, owner: Partial<Owner> = {}): Promise<Gateway> {
    await Agent.init(dir);
    writeJson(Gateway.paths(dir).owner, { zone: null, address: null, require_confirmation: true, ...owner });
    return Gateway.open(dir);
  }

  static async open(dir: string): Promise<Gateway> {
    const agent = await Agent.open(dir);
    const tp = Gateway.paths(dir).token;
    if (!existsSync(tp)) writeFileAtomic(tp, toB64u(crypto.getRandomValues(new Uint8Array(24))) + '\n');
    return new Gateway(dir, agent, readFileSync(tp, 'utf8').trim());
  }

  owner(): Owner { return readJson<Owner>(Gateway.paths(this.dir).owner, { zone: null, address: null, require_confirmation: true }); }
  setOwner(o: Partial<Owner>) { writeJson(Gateway.paths(this.dir).owner, { ...this.owner(), ...o, require_confirmation: true }); }

  get did(): Did { return this.agent.did; }

  // ---------- connections of AI agents ----------
  // An AI connects only with a key issued by the person. The gateway stores not the key but its hash.
  // The list is read on every request: a revocation from the command line takes effect from the next request.

  clients(): AiClient[] { return readJson<AiClient[]>(Gateway.paths(this.dir).clients, []); }
  private saveClients(c: AiClient[]) { writeJson(Gateway.paths(this.dir).clients, c); }

  /** Issue a connection key to an AI agent. The key is shown once. */
  addClient(name: string): { id: string; token: string } {
    const token = 'accord_' + toB64u(crypto.getRandomValues(new Uint8Array(32)));
    const id = toB64u(crypto.getRandomValues(new Uint8Array(6)));
    this.saveClients([...this.clients(), { id, name, hash: hashToken(token), created_at: new Date().toISOString(), revoked_at: null }]);
    return { id, token };
  }

  /** Revoke a key: this AI can no longer connect. */
  revokeClient(id: string): void {
    const all = this.clients();
    const c = all.find(x => x.id === id);
    if (!c) throw new Error('no such connection');
    c.revoked_at ??= new Date().toISOString();
    this.saveClients(all);
  }

  /** Whose key this is: an active connection or null. */
  authenticate(token: string): AiClient | null {
    const h = hashToken(token);
    return this.clients().find(c => c.hash === h && !c.revoked_at) ?? null;
  }

  // ---------- open spheres of each connection ----------
  // Which sphere tool sets the AI has already opened: each connection has its own, and they survive a gateway restart.

  private openAll(): Record<string, string[]> { return readJson<Record<string, string[]>>(Gateway.paths(this.dir).spheres, {}); }
  openSpheres(client: string): string[] { return this.openAll()[client] ?? []; }
  /** Open a sphere for a connection; true — if it was closed. */
  openSphere(client: string, name: string): boolean {
    const all = this.openAll(), mine = all[client] ?? [];
    if (mine.includes(name)) return false;
    all[client] = [...mine, name];
    writeJson(Gateway.paths(this.dir).spheres, all);
    return true;
  }

  // ---------- events for the AI ----------

  private pushListeners = new Set<(e: GatewayEvent) => void>();
  /** Every new event, immediately (to send to MCP subscribers). */
  onPush(fn: (e: GatewayEvent) => void): () => void { this.pushListeners.add(fn); return () => this.pushListeners.delete(fn); }

  /** Run a call of an AI connection: its requests and their outcomes are visible only to it. */
  asClient<T>(client: string | null, fn: () => T): T { return client ? this.caller.run(client, fn) : fn(); }
  /** The AI connection of the current call; undefined — the gateway itself. */
  client(): string | undefined { return this.caller.getStore(); }

  /** Put an event into the inbox. Those waiting and subscribers get it immediately. confirmation — the request the event is about. */
  push(kind: string, data: Json, confirmation?: string): GatewayEvent {
    const client = confirmation === undefined ? undefined : this.pending.get(confirmation)?.client;
    const e: GatewayEvent = { seq: ++this.seq, at: new Date().toISOString(), kind, data, ...(client ? { client } : {}) };
    this.events.push(e);
    if (this.events.length > MAX_EVENTS) this.events.shift();
    for (const w of [...this.waiters]) w(e);
    for (const fn of this.pushListeners) { try { fn(e); } catch { /* */ } }
    return e;
  }

  /** The latest events (for the resource accord://events). client — only what this AI connection may see. */
  recentEvents(n = 50, client?: string): GatewayEvent[] { return this.events.filter(e => Gateway.sees(client, e)).slice(-n); }
  private static sees(client: string | undefined, e: GatewayEvent) { return client === undefined || e.client === undefined || e.client === client; }

  /** The next event after number after. If there is none yet, wait until it appears (without polling). */
  nextEvent(after = 0, client?: string): Promise<GatewayEvent> {
    const fits = (e: GatewayEvent) => e.seq > after && Gateway.sees(client, e);
    const ready = this.events.find(fits);
    if (ready) return Promise.resolve(ready);
    return new Promise(res => { const w = (e: GatewayEvent) => { if (fits(e)) { this.waiters.delete(w); res(e); } }; this.waiters.add(w); });
  }

  lastSeq(): number { return this.seq; }

  // ---------- who is who, for the person ----------

  /** Remember a name from a verified passport (of the author of a find). */
  learnName(did: Did, claims: unknown): void {
    const c = (claims ?? {}) as { legal_name?: unknown; name?: unknown }, name = c.legal_name ?? c.name;
    if (typeof name !== 'string' || !name) return;
    this.names.delete(did); this.names.set(did, name);
    if (this.names.size > MAX_NAMES) this.names.delete(this.names.keys().next().value!);
  }
  /**
   * A participant in words for a confirmation: the name from a passport the gateway has verified, and always the did, which is what
   * actually gets the money. A name from the AI or from an offer is not shown at all: even with a warning, a familiar name covers another did.
   */
  who(did: Did): string {
    const own = isDid(did) ? this.agent.nodes.get(did) : null, name = this.names.get(did) ?? (own && !own.dropped ? own.claims.legal_name : undefined);
    return typeof name === 'string' ? `${name} (${did})` : `${did} (the name is not verified: check who this is before you agree)`;
  }

  /** Connect to the Accord network: events of the person's deals and their shielded balance go into the inbox immediately. */
  async connectChain(chain: ChainAt): Promise<void> {
    const p = await this.agent.connectChain(chain);
    // validators — as reported by the network node we connected to
    if (!this.trustedChains.some(c => c.chain === chain.did)) this.trustedChains.push(await p.trustedChain());
    const balances = () => p.wallet.balances() as unknown as Json;
    this.push('account', { balances: balances() });
    this.ledgerStops.push(p.on(e => {
      this.push(`escrow.${e.kind}`, { agreement: e.escrow, change: (e.kind === 'fact' ? { event: (e.change.fact as { event?: string } | null)?.event ?? null } : { kind: e.kind }) as Json });
      if (e.kind === 'claimed' || e.kind === 'opened' || e.kind === 'deposit') void p.wallet.flush().then(() => this.push('account', { balances: balances() }));
    }));
  }

  // ---------- the person's confirmations ----------

  /**
   * Ask the person to confirm an action (a payment, for example). The AI cannot confirm by itself:
   * a confirmation comes only from the gateway's page through the person's personal link.
   */
  requestConfirmation(title: string, details: Json, action: () => Promise<Json>, declined?: () => void, payment?: PaymentRequest, o: { device?: true } = {}): PendingConfirmation {
    const id = toB64u(crypto.getRandomValues(new Uint8Array(9))), client = this.client();
    if (client && [...this.pending.values()].filter(p => p.client === client && p.status === 'pending').length >= MAX_PENDING) throw new Error('too many requests are already waiting for the person: ask them to decide those first');
    // a device is connected — only it confirms a payment (by signing the closed mandates), the gateway's page does not
    const device = o.device ?? (payment && this.ap2.device() ? true : undefined);
    const p = { id, title, details, created_at: new Date().toISOString(), status: 'pending' as const, action, ...(declined ? { declined } : {}), ...(payment ? { payment } : {}), ...(device ? { device } : {}), ...(client ? { client } : {}),
      stop: atTime(Date.now() + CONFIRMATION_TTL_MS, () => this.expire(id), { unref: true }) };
    this.pending.set(id, p);
    this.push('confirmation.requested', { id, title, details, ...(payment ? { payment: payment as unknown as Json } : {}), ...(device ? { sign_on: 'device' } : {}) }, id);
    if (payment && device && !o.device) void this.ap2.askDevice(id).catch(e => this.push('ap2.device_error', { id, error: (e as Error).message }, id));
    return { id, title, details, created_at: p.created_at, status: 'pending', ...(payment ? { payment } : {}), ...(device ? { device } : {}) };
  }

  /** A confirmation by number (without the action). */
  confirmation(id: string): PendingConfirmation | null { const p = this.pending.get(id); if (!p) return null; const { action: _a, declined: _d, client: _c, stop: _s, ...x } = p; return x; }

  confirmations(): PendingConfirmation[] { return [...this.pending.keys()].map(id => this.confirmation(id)!); }

  /** The person has not answered in time: the same as a refusal. */
  private expire(id: string): void {
    const p = this.pending.get(id);
    if (!p || p.status !== 'pending') return;
    p.status = 'expired';
    this.push('confirmation.expired', { id, title: p.title }, id);
    p.declined?.();
    this.retire(id);
  }
  /** A finished request stays on the page for a while; the oldest ones are forgotten. */
  private retire(id: string): void {
    this.decided.push(id);
    if (this.decided.length > MAX_DECIDED) { const old = this.decided.shift()!; this.pending.delete(old); this.ap2.forget(old); }
  }

  /**
   * A decision on a confirmation. by: 'human' — the person on their page; 'mandate' — the gateway itself, under open AP2 mandates
   * the person signed in advance (ap2_pay has already checked their constraints); 'device' — a signature of the person's device under
   * its user credential (ADR 0069).
   */
  async decide(id: string, confirm: boolean, by: 'human' | 'mandate' | 'device' = 'human'): Promise<void> {
    const p = this.pending.get(id);
    if (!p || p.status !== 'pending') throw new Error('no such pending confirmation');
    if (by === 'human' && p.device) throw new Error('this is confirmed on the person\'s device');
    p.status = confirm ? 'confirmed' : 'declined';
    p.stop?.();
    this.push(confirm ? 'confirmation.confirmed' : 'confirmation.declined', { id, title: p.title, by }, id);
    if (!confirm) { p.declined?.(); this.retire(id); return; }
    if (by === 'human' && p.payment) await this.ap2.humanConfirmed(id).catch(() => {});
    try { const result = await p.action(); this.push('action.done', { id, result }, id); if (p.payment) await this.ap2.settled(id, true); }
    catch (e) { this.push('action.failed', { id, error: (e as Error).message }, id); if (p.payment) await this.ap2.settled(id, false, (e as Error).message); }
    finally { this.retire(id); }
  }

  // ---------- meeting over the near channel ----------

  /**
   * A meeting challenge came over the near channel (Bluetooth LE, NFC) from the party to the deal that is nearby (ADR 0026). Only the
   * person can sign the confirmation, on their page; the AI sees only that a meeting was requested.
   */
  answerMeeting(link: ProximityLink): Promise<MeetingToken | null> {
    return this.agent.answerMeeting(link, r => {
      // a meeting for an act (handover, return): only for an act the person has already reviewed and signed on their side
      const act = r.about !== undefined ? this.acts.find(a => a.agreement === r.escrow && a.hash === r.about) : undefined;
      if (r.about !== undefined && !act) return false;
      return new Promise<boolean>(resolve => {
        this.requestConfirmation(`Meeting for the deal: nearby is ${r.peerRole}${act ? ` — ${act.title}` : ''}`, { agreement: r.escrow, my_role: r.role, peer_role: r.peerRole, ...(r.about ? { act: r.about } : {}) } as unknown as Json,
          async () => { resolve(true); return 'meeting confirmed'; }, () => resolve(false));
      });
    });
  }

  // ---------- signed acts ----------
  // Acts (of handover, of return) the person has reviewed and signed: at a meeting the device confirms only these.
  private acts: { agreement: string; hash: string; title: string; at: string }[] = [];
  /** The person signed an act for a deal: a meeting for this act will be confirmed (after their consent on the spot). */
  approveAct(agreement: string, hash: string, title: string) { this.acts.unshift({ agreement, hash, title, at: new Date().toISOString() }); this.acts.splice(20); }
  signedActs() { return this.acts.map(a => ({ ...a })); }

  stop() { this.devices.stop(); for (const p of this.pending.values()) p.stop?.(); for (const s of this.ledgerStops) s(); this.ledgerStops = []; this.agent.disconnectChain(); }
}
