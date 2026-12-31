// Accreditor framework: applications, the journal of accreditations and revocations, arbiters' stakes. Whom to accept and
// how to decide is set by the rules of a particular accreditor (AccreditorPolicy, examples in examples/). spec: 09, 06
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ChainClient, stakeTermsError, type StakeTerms } from '../../accord-chain/src/index.ts';
import {
  MT_ACCREDITOR_ADDRESS, canonicalString, Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, replyToApart, AccordError, RT, MT_LOG_GET, isDid, recordId, toB64u, fromB64u, evaluateAnchor, type AnchorValue, anchorKey, ANCHOR_SPHERE_RE,
  TrustView, CREDENTIAL_KINDS, readJson, writeJson, withFileLock, MT_ANCHOR_REQUEST, MT_ANCHOR,
  type StreamHandler, type KeyPair, type Envelope, type MessageHandler, type CredentialKind, type Did, type RecordId, type Json,
} from 'accord-core';

export const MT_APPLY = 'accreditor.apply';
export const MT_APPLICATION = 'accreditor.application';
/** Stream: a verifier receives the decision on its application at the moment of the decision. */
export const MT_WATCH = 'accreditor.watch';

export type ApplicationStatus = 'pending' | 'approved' | 'rejected';
/** Who is being accredited: a passport verifier or an arbiter. */
export type ApplicantRole = 'verifier' | 'arbiter';

export interface Application {
  id: string;
  role: ApplicantRole;
  /** The applicant's did (the field is called verifier for compatibility). */
  verifier: Did;
  /** For an arbiter: a stake in the Accord Network in favor of the accreditor (id of the stake.lock transaction). */
  stake: StakeRef | null;
  name: string;
  kinds: CredentialKind[];
  contact: string | null;
  url: string | null;
  status: ApplicationStatus;
  created_at: string;
  decided_at: string | null;
  accreditation: RecordId | null;
  reason: string | null;
  /** The process that is making the decision right now (the service or the command line). */
  deciding?: number;
}

/** Anyone may apply with a fresh key: how many applications wait for a decision at most, how many refused ones are kept, text length. */
const MAX_PENDING = 1000, MAX_REJECTED = 1000, MAX_TEXT = 500;
/** An arbiter's address goes into the journal for ever: not more often than this. */
const ADDRESS_PAUSE_MS = 3_600_000;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === 'EPERM'; } };

const KINDS: readonly CredentialKind[] = CREDENTIAL_KINDS;

/** A stake in the Accord Network: in which network and by which transaction it is locked. The accreditor sees the amount itself over its subscription. */
export interface StakeRef { chain: Did; id: string; amount: number; currency: string; /** Whose votes take it (spec 12 §Judged stake, ADR 0165). */ judges?: Did[] }
/** What stake is required and on what terms: an applicant asks for this before locking it. */
export const MT_STAKE_TERMS = 'accreditor.stake';
export interface StakeRules { chain: { did: Did; chain: string } | null; arbiter_min_stake: { amount: number; currency: string }; verifier_min_stake: { amount: number; currency: string } | null; stake_terms: StakeTerms | null }
type Config = Omit<StakeRules, 'chain'> & { chain: { did: Did; url: string; chain: string } | null };

/** Decision on an application: accredit at once (for days days), refuse or leave to the operator. */
export type Decision = 'manual' | { approve: true; days?: number } | { reject: string };

/** Rules of a particular accreditor. By default it accepts both verifiers and arbiters, and the operator decides. */
export interface AccreditorPolicy {
  name?: string;
  /** Whom we accredit. */
  roles?: ApplicantRole[];
  /** Decision at the moment an application arrives (an arbiter's stake has already been verified by then). */
  check?(a: Application): Decision | Promise<Decision>;
}
const DAY = 86_400_000;
/** Who is accredited by a record of ours, and by what stake. */
const holderOf = (r: { type: string; body: unknown }): Did | null => r.type === RT.accreditation ? (r.body as { verifier: Did }).verifier : r.type === RT.arbiterAccreditation ? (r.body as { arbiter: Did }).arbiter : null;
const stakeOf = (body: unknown): StakeRef | null => { const b = body as { stake?: StakeRef; deposit?: StakeRef } | null, s = b?.stake ?? b?.deposit; return typeof s?.id === 'string' ? s : null; };

export class Accreditor {
  private appListeners = new Set<(a: Application) => void>();
  onApplication(fn: (a: Application) => void): () => void { this.appListeners.add(fn); return () => this.appListeners.delete(fn); }
  /** Notify subscribers of a decision (when it is made here and on a file system notification). */
  emitApplication(id: string) { let a: Application; try { a = this.application(id); } catch { return; } if (a.status !== 'pending') for (const fn of this.appListeners) { try { fn(a); } catch { /* */ } } }
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly log: Log, readonly policy: AccreditorPolicy) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), log: join(dir, 'log.jsonl'), apps: join(dir, 'applications'), config: join(dir, 'accreditor.json') };
  }

  static async init(dir: string, policy: AccreditorPolicy = {}): Promise<Accreditor> {
    const p = Accreditor.paths(dir);
    createKeyFile(p.keys, { root: true });
    return Accreditor.open(dir, policy);
  }

  static async open(dir: string, policy: AccreditorPolicy = {}): Promise<Accreditor> {
    const p = Accreditor.paths(dir);
    const keys = loadKeyFile(p.keys);
    mkdirSync(p.apps, { recursive: true });
    return new Accreditor(dir, keys, await Log.open(keys, new FileLogStorage(p.log)), policy);
  }

  get did(): Did { return this.keys.did; }

  /** Settings: the Accord Network where arbiters and verifiers hold their stakes, the minimum sizes (verifiers: null — no stake), and the judges of a stake (null — we decide alone). */
  config(): Config {
    const p = Accreditor.paths(this.dir).config;
    const c = readJson<Partial<Config>>(p, {});
    return { chain: null, arbiter_min_stake: { amount: 0, currency: 'THB' }, verifier_min_stake: null, stake_terms: null, ...c };
  }

  /** Subscription to our own account in the network: arbiters' stakes in our favor are visible at once. */
  private chainClient: ChainClient | null = null;
  async connectChain(): Promise<ChainClient> {
    if (this.chainClient) return this.chainClient;
    const c = this.config().chain;
    if (!c) throw new Error('no Accord Network is set for stakes');
    this.chainClient = await ChainClient.connect(c.url, this.keys, c.chain);
    return this.chainClient;
  }
  disconnectChain() { this.chainClient?.close(); this.chainClient = null; }

  /** Wait until the stake appears in our account (on a network event; a one-off limit on waiting). */
  private async stakeSeen(id: string, ms = 15_000) {
    const c = await this.connectChain();
    const find = () => c.account?.stakes.find(s => s.id === id) ?? null;
    if (find()) return find();
    return new Promise<ReturnType<typeof find>>(res => {
      const t = setTimeout(() => { off(); res(find()); }, ms);
      const off = c.on(() => { const s = find(); if (s) { clearTimeout(t); off(); res(s); } });
    });
  }
  setConfig(c: Partial<Config>) { const wrong = c.stake_terms ? stakeTermsError(c.stake_terms, this.did, this.did) : null; if (wrong) throw new Error(wrong); const p = Accreditor.paths(this.dir).config; withFileLock(p, () => writeJson(p, { ...this.config(), ...c })); }

  // ---------- applications ----------

  private appPath(id: string) { return join(Accreditor.paths(this.dir).apps, `${id}.json`); }

  applications(all = false): Application[] {
    const dir = Accreditor.paths(this.dir).apps;
    return readdirSync(dir).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Application)
      .filter(a => all || a.status === 'pending')
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  application(id: string): Application {
    if (!/^[A-Za-z0-9_-]{22}$/.test(id) || !existsSync(this.appPath(id))) throw new AccordError('not_found', `no application ${id}`);
    return JSON.parse(readFileSync(this.appPath(id), 'utf8')) as Application;
  }

  private save(a: Application) { writeJson(this.appPath(a.id), a); }

  private deciding = new Set<string>();
  /**
   * Decide on an application: only one decision at a time, also when the service and the command line do it at once. A decision
   * interrupted by a failure leaves the application pending.
   */
  private async decide(id: string, fn: (a: Application) => Promise<Application>): Promise<Application> {
    this.application(id);
    if (this.deciding.has(id)) throw new Error('the application is being decided');
    this.deciding.add(id);
    try {
      const a = withFileLock(this.appPath(id), () => {
        const { deciding, ...a } = this.application(id);
        if (a.status !== 'pending') throw new Error(`the application is already ${a.status}`);
        if (deciding && deciding !== process.pid && alive(deciding)) throw new Error('the application is being decided');
        this.save({ ...a, deciding: process.pid });
        return a;
      });
      let done = a;
      try { done = await fn(a); } finally { this.save(done); }
      this.emitApplication(id);
      return done;
    } finally { this.deciding.delete(id); }
  }

  async apply(verifier: Did, body: unknown, now = new Date()): Promise<Application> {
    const b = (body ?? {}) as { name?: unknown; kinds?: unknown; contact?: unknown; url?: unknown; role?: unknown; stake?: unknown };
    for (const k of ['name', 'contact', 'url'] as const) if (typeof b[k] === 'string' && (b[k] as string).length > MAX_TEXT) throw new AccordError('bad_request', `${k}: at most ${MAX_TEXT} characters`);
    if (typeof b.name !== 'string' || !b.name.trim()) throw new AccordError('bad_request', 'name: required string');
    const role: ApplicantRole = b.role === 'arbiter' ? 'arbiter' : 'verifier';
    if (this.policy.roles && !this.policy.roles.includes(role)) throw new AccordError('forbidden', `we accredit only: ${this.policy.roles.join(', ')}`);
    const pendingOf = () => {
      const all = this.applications(), mine = all.find(a => a.verifier === verifier);
      if (!mine && all.length >= MAX_PENDING) throw new AccordError('limit', 'too many applications are waiting for a decision');
      return mine;
    };
    const before = pendingOf();
    if (before) return before;
    let stake: StakeRef | null = null;
    // an arbiter needs an address
    if (role === 'arbiter' && typeof b.url !== 'string') throw new AccordError('bad_request', 'url: the arbiter\'s address is required');
    const cfg = this.config(), min = role === 'arbiter' ? cfg.arbiter_min_stake : cfg.verifier_min_stake;
    if (min) {
      // the stake is in the Accord Network in our favor (we see it ourselves over the subscription), not below the minimum, on our terms
      if (!cfg.chain) throw new AccordError('forbidden', `the accreditor does not accept ${role}s: no network is set for stakes`);
      const id = (b.stake as { id?: unknown } | null)?.id;
      if (typeof id !== 'string') throw new AccordError('bad_request', 'stake: { id of the transaction stake.lock }');
      const s = await this.stakeSeen(id);
      if (!s) throw new AccordError('bad_request', 'there is no stake with this id in our favor');
      if (s.party !== verifier || s.beneficiary !== this.did || s.state !== 'locked') throw new AccordError('bad_request', 'the stake must be locked by the applicant in favor of the accreditor');
      if (s.currency !== min.currency || s.amount < min.amount) throw new AccordError('bad_request', `the stake must be at least ${min.amount} ${min.currency}`);
      if (canonicalString((s.terms ?? null) as unknown as Json) !== canonicalString(cfg.stake_terms as unknown as Json)) throw new AccordError('bad_request', 'the stake must be locked on our terms: ask for them with accreditor.stake');
      if (s.leaving !== undefined || s.accused) throw new AccordError('conflict', 'the stake is leaving or is being judged');
      // one stake answers for one accreditation: otherwise refusing a second application would release the stake of the first one, and
      // a revoked arbiter would come back with the stake it had
      if (this.applications(true).some(a => a.stake?.id === s.id)) throw new AccordError('conflict', 'this stake has already been used in another application');
      stake = { chain: cfg.chain.did, id: s.id, amount: s.amount, currency: s.currency, ...(s.terms ? { judges: s.terms.judges } : {}) };
    }
    const kinds = role === 'arbiter' ? ['organization'] : Array.isArray(b.kinds) && b.kinds.length ? b.kinds : null;
    if (!kinds || !kinds.every(k => KINDS.includes(k as CredentialKind))) throw new AccordError('bad_request', 'kinds: list of person | organization | vehicle');
    const pending = pendingOf();   // it may have appeared while we were waiting for the stake
    if (pending) return pending;
    const a: Application = {
      id: toB64u(crypto.getRandomValues(new Uint8Array(16))),
      role, stake,
      verifier, name: b.name.trim(), kinds: [...new Set(kinds as CredentialKind[])],
      contact: typeof b.contact === 'string' ? b.contact : null,
      url: typeof b.url === 'string' ? b.url : null,
      status: 'pending', created_at: now.toISOString(), decided_at: null, accreditation: null, reason: null,
    };
    this.save(a);
    return a;
  }

  private readonly moving = new Set<Did>();
  /** An arbiter accredited by us tells its address (ADR 0146). A new one goes into the journal: everybody who trusts us learns it at once. */
  async address(arbiter: Did, body: unknown, now = new Date()): Promise<{ url: string }> {
    const url = (body as { url?: unknown } | null)?.url;
    if (typeof url !== 'string' || url.length > MAX_TEXT || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new AccordError('bad_request', 'url: an http(s) address');
    if (this.moving.has(arbiter)) throw new AccordError('limit', 'the address is being changed');
    this.moving.add(arbiter);
    try {
      const records = await this.log.list(), view = new TrustView([this.did]);
      view.ingest(records);
      const a = view.arbiterAccreditation(arbiter, now);
      if (!a) throw new AccordError('forbidden', 'you have no accreditation as an arbiter here');
      if (a.url === url) return { url };
      const last = records.filter(r => r.type === RT.arbiterAddress && (r.body as { arbiter?: unknown }).arbiter === arbiter).at(-1);
      if (last && now.getTime() - Date.parse(last.created_at) < ADDRESS_PAUSE_MS) throw new AccordError('limit', 'the address has just been changed: try again later');
      await this.log.append({ type: RT.arbiterAddress, created_at: now.toISOString(), body: { arbiter, url } });
      return { url };
    } finally { this.moving.delete(arbiter); }
  }

  /** Decision by the rules at the moment an application arrives. */
  async decideOnArrival(a: Application): Promise<Application> {
    if (a.status !== 'pending') return a;
    const d = (await this.policy.check?.(a)) ?? 'manual';
    if (d === 'manual') return a;
    if ('reject' in d) return this.reject(a.id, d.reject);
    return this.approve(a.id, d.days ? { days: d.days } : {});
  }

  /** Approve an application: the accreditation is written to the journal. */
  async approve(id: string, opts: { days?: number; kinds?: CredentialKind[]; now?: Date } = {}): Promise<Application> {
    return this.decide(id, async a => {
      const now = opts.now ?? new Date();
      const kinds = opts.kinds ?? a.kinds;
      const until = new Date(now.getTime() + (opts.days ?? 365) * DAY).toISOString();
      const rec = (a.role ?? 'verifier') === 'arbiter'
        ? await this.log.append({ type: RT.arbiterAccreditation, created_at: now.toISOString(), body: {
            arbiter: a.verifier, valid_from: now.toISOString(), valid_until: until, url: a.url!, name: a.name, stake: a.stake as unknown as Json } })
        : await this.log.append({ type: RT.accreditation, created_at: now.toISOString(), body: {
            verifier: a.verifier, kinds, valid_from: now.toISOString(), valid_until: until,
            deposit: (a.stake ?? null) as unknown as Json, name: a.name, ...(a.url ? { url: a.url } : {}) } });
      return { ...a, status: 'approved', decided_at: now.toISOString(), accreditation: recordId(rec) };
    });
  }

  async reject(id: string, reason: string, now = new Date()): Promise<Application> {
    const done = await this.decide(id, async a => {
      // refused — the stake is returned (a judged one after its time)
      if (a.stake) await this.resolve(a.stake.id, 'release');
      return { ...a, status: 'rejected', decided_at: now.toISOString(), reason };
    });
    // the applicant has already been told: only the latest refusals are kept
    const old = this.applications(true).filter(a => a.status === 'rejected').sort((a, b) => b.decided_at!.localeCompare(a.decided_at!)).slice(MAX_REJECTED);
    for (const a of old) rmSync(this.appPath(a.id), { force: true });
    return done;
  }

  private async resolve(stakeId: string, action: 'release' | 'slash') {
    const c = await this.connectChain();
    // the previous attempt was interrupted after the network had already carried it out
    const s = c.account?.stakes.find(s => s.id === stakeId);
    if (s?.state === (action === 'release' ? 'released' : 'slashed') || (action === 'release' && s?.leaving !== undefined)) return;
    const r = await c.send('stake.resolve', { id: stakeId, action });
    if (!r.ok) throw new Error(`stake: ${r.error}`);
  }

  /**
   * Revoke all active accreditations of a participant (verifier or arbiter) from the date since.
   * slash — take the stake (for bias or a violation). A stake with judges is taken only by them: see accuse.
   */
  async revoke(verifier: Did, reason: string, since?: Date, opts: { slash?: boolean } = {}): Promise<RecordId[]> {
    if (!isDid(verifier)) throw new Error('not a did');
    const records = await this.log.list();
    const revoked = new Set(records.filter(r => r.type === RT.accreditationRevoke).map(r => (r.body as { accreditation: string }).accreditation));
    const mine = (r: { type: string; body: unknown }) => (r.type === RT.accreditation && (r.body as { verifier: string }).verifier === verifier) || (r.type === RT.arbiterAccreditation && (r.body as { arbiter: string }).arbiter === verifier);
    const targetRecs = records.filter(r => mine(r) && !revoked.has(recordId(r)));
    const targets = targetRecs.map(r => recordId(r));
    if (!targets.length) throw new Error(`no active accreditations for ${verifier}`);
    if (opts.slash && targetRecs.some(r => stakeOf(r.body)?.judges)) throw new Error('the stake is taken only by its judges: accuse');
    const at = (since ?? new Date()).toISOString();
    for (const id of targets) await this.log.append({ type: RT.accreditationRevoke, body: { accreditation: id, since: at, reason } });
    if (opts.slash) for (const r of targetRecs) { const s = stakeOf(r.body); if (s) await this.resolve(s.id, 'slash'); }
    return targets;
  }

  /**
   * Accuse an arbiter or a verifier before the judges of its stake (spec 06 §Judging a stake, ADR 0165): to — whoever has suffered, the money goes to them. The accreditation is revoked
   * separately, if it cannot wait; when the judges take the stake, it is revoked by itself (watchStakes).
   */
  async accuse(who: Did, o: { amount: number; to: Did; reason: string }): Promise<string> {
    const s = (await this.log.list()).filter(r => holderOf(r) === who).map(r => stakeOf(r.body)).filter(x => x !== null).at(-1);
    if (!s) throw new Error(`${who} has no stake with us`);
    const r = await (await this.connectChain()).send('stake.accuse', { id: s.id, ...o });
    if (!r.ok) throw new Error(`the network did not accept the accusation: ${r.error}`);
    return r.id;
  }
  /** Whoever has lost a stake or has asked for it back is no longer accredited: at the moment the network says so. Returns a stop function. */
  async watchStakes(): Promise<() => void> {
    const c = await this.connectChain();
    let run: Promise<unknown> = Promise.resolve();
    const look = async () => {
      const records = await this.log.list(), cfg = this.config();
      const revoked = new Set(records.filter(r => r.type === RT.accreditationRevoke).map(r => (r.body as { accreditation: string }).accreditation));
      for (const r of records) {
        const who = holderOf(r), ref = who && !revoked.has(recordId(r)) ? stakeOf(r.body) : null, s = ref ? c.account?.stakes.find(x => x.id === ref.id) : undefined;
        if (!ref || !s) continue;
        const min = r.type === RT.arbiterAccreditation ? cfg.arbiter_min_stake : cfg.verifier_min_stake;
        const why = s.leaving !== undefined ? 'the stake is being returned' : s.state !== 'locked' ? 'there is no stake any more' : s.taken && s.amount < (min?.amount ?? 0) ? 'the judges have taken a part of the stake: it is below the minimum' : null;
        if (why) await this.log.append({ type: RT.accreditationRevoke, body: { accreditation: recordId(r), since: new Date().toISOString(), reason: why } });
      }
    };
    const kick = () => { run = run.then(look).catch(e => console.error(`stakes: ${(e as Error).message}`)); };
    const off = c.on(kick);
    kick();
    await run;
    return off;
  }

  // ---------- messages ----------

  // ---------- reputation anchor (ADR 0012) ----------

  /** Secret anchor seed: created on the first request, kept only by the accreditor; the sphere key is derived from it. */
  private anchorSeed(): Uint8Array {
    const p = join(this.dir, 'anchor-seed.json');
    return withFileLock(p, () => {
      const seed = readJson<{ seed: string } | null>(p, null)?.seed ?? toB64u(crypto.getRandomValues(new Uint8Array(32)));
      if (!existsSync(p)) writeJson(p, { seed });
      return fromB64u(seed);
    });
  }

  /**
   * Anchor by a document issued once in a lifetime (spec 09 §Reputation anchor, ADR 0067): a VOPRF with the sphere key over the blinded
   * 'country|number'. The accreditor does not see the number; without its key the anchor cannot be computed, so numbers cannot be brute-forced.
   * Only a verifier accredited by us at this moment may ask.
   */
  async anchor(from: Did, body: unknown, now = new Date()): Promise<AnchorValue> {
    const b = (body ?? {}) as { sphere?: unknown; blinded?: unknown };
    if (typeof b.sphere !== 'string' || !ANCHOR_SPHERE_RE.test(b.sphere)) throw new AccordError('bad_request', 'sphere: sphere name');
    if (typeof b.blinded !== 'string' || b.blinded.length > 64) throw new AccordError('bad_request', 'blinded: blinded document number (OPRF), a number in the clear is not accepted');
    const view = new TrustView([this.did]);
    view.ingest(await this.log.list());
    if (!KINDS.some(k => view.accreditationFor(from, k, now))) throw new AccordError('forbidden', 'an anchor is issued only to an accredited verifier');
    try { return evaluateAnchor(anchorKey(this.anchorSeed(), b.sphere), b.blinded); }
    catch { throw new AccordError('bad_request', 'blinded: not a group element'); }
  }

  private body(a: Application): Record<string, Json> { return { id: a.id, status: a.status, accreditation: a.accreditation, reason: a.reason }; }
  private reply(req: Envelope, a: Application): Promise<Envelope> { return replyToApart(this.keys, req, { type: MT_APPLICATION, body: this.body(a) }); }

  /** The accreditor.watch stream: a verifier gets the state of the application at once, then the decision at the moment it is made. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_WATCH]: (env, send) => {
        const a = this.application(String((env.body as { id?: unknown } | null)?.id ?? ''));
        if (a.verifier !== env.from) throw new Error('this is not your application');
        send(MT_APPLICATION, this.body(a));
        return this.onApplication(x => { if (x.id === a.id) send(MT_APPLICATION, this.body(x)); });
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env),
      [MT_APPLY]: async env => this.reply(env, await this.decideOnArrival(await this.apply(env.from, env.body))),
      [MT_STAKE_TERMS]: async env => { const { chain, ...c } = this.config(); return replyToApart(this.keys, env, { type: MT_STAKE_TERMS, body: { chain: chain && { did: chain.did, chain: chain.chain }, arbiter_min_stake: c.arbiter_min_stake, verifier_min_stake: c.verifier_min_stake, stake_terms: c.stake_terms } as unknown as Json }); },
      [MT_ACCREDITOR_ADDRESS]: async env => replyToApart(this.keys, env, { type: MT_ACCREDITOR_ADDRESS, body: await this.address(env.from, env.body) }),
      [MT_ANCHOR_REQUEST]: async env => replyToApart(this.keys, env, { type: MT_ANCHOR, body: await this.anchor(env.from, env.body) as unknown as Json }),
    };
  }
}
