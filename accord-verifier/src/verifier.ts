// Verifier framework: applications, passport issue, revocation log, accreditation. How to check and
// which claims to derive is set by the rules of a particular verifier (VerifierPolicy, examples in examples/). spec: 09
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, replyTo, createEnvelope, request, HttpChannel, AccordError,
  issueCredential, isDid, toB64u, RT, MT_LOG_GET, CREDENTIAL_KINDS, requestAnchor,
  subscribeStream, type StreamHandler,
  issueCredentialCopies, issueUserCredential, MT_VERIFIER_USER_CREDENTIAL, MT_VERIFIER_USER_CREDENTIAL_ISSUED, credentialSigningBytes, disclosureDigest, verifyBytes, fromB64u, MT_VERIFIER_COPIES, MT_VERIFIER_COPIES_ISSUED,
  type KeyPair, type Envelope, type MessageHandler, type CredentialKind, type Did, type Json, type Credential, type Disclosure, type Channel,
} from 'accord-core';

export const MT_APPLY = 'verifier.apply';
export const MT_APPLICATION = 'verifier.application';
// messages to the accreditor (accord-accreditor)
export const MT_ACC_APPLY = 'accreditor.apply';
export const MT_ACC_APPLICATION = 'accreditor.application';
export const MT_ACC_WATCH = 'accreditor.watch';
/** Stream: the applicant receives the decision on their application (and the passport) at the moment of the decision. */
export const MT_WATCH = 'verifier.watch';

const DAY = 86_400_000;
export const DEFAULT_TTL_DAYS = 30;
export const AUDIENCE_TTL_DAYS = 1;
export const AUDIENCE_MAX_TTL_DAYS = 7;
const KINDS: readonly CredentialKind[] = CREDENTIAL_KINDS;

export type Status = 'pending' | 'approved' | 'rejected';

export interface Application {
  id: string;
  subject: Did;
  kind: CredentialKind;
  /** What the applicant reported about themselves. In the concept the operator checks it by eye. */
  claims: Record<string, Json>;
  audience: Did | null;
  status: Status;
  created_at: string;
  decided_at: string | null;
  reason: string | null;
  credential_id: string | null;
}

/** An issued passport in internal records: without claim values. */
export interface IssuedEntry {
  id: string; subject: Did; kind: CredentialKind; audience: Did | null; claim_names: string[];
  issued_at: string; expires_at: string; application: string; revoked: { at: string; reason: string } | null;
  /** Copies of this passport on one-time keys (ADR 0065): revoked together with it. */
  copies?: string[];
}

export interface AccreditationState {
  accreditor: Did; url: string; application_id: string; status: string; accreditation: string | null; checked_at: string;
}

/** Decision on an application: issue at once, refuse or leave to the operator. */
export type Decision = 'manual' | { approve: true; days?: number } | { reject: string };

/** Rules of a particular verifier. Everything is optional: by default the operator decides and the claims are as reported. */
export interface VerifierPolicy {
  /** Name in the participant's profile. */
  name?: string;
  /** Whom we check: people, organizations or both. */
  kinds?: CredentialKind[];
  /** Decision at the moment an application arrives (for example, a check against a registry). */
  check?(a: Application): Decision | Promise<Decision>;
  /** Claims for the passport: derived from the reported ones (for example, 'over 18' instead of the date of birth). */
  derive?(kind: CredentialKind, claims: Record<string, Json>, now: Date, ctx: DeriveContext): Record<string, Json> | Promise<Record<string, Json>>;
}

/** What the verifier can do at issue: for example, get a reputation anchor from its accreditor (ADR 0012). */
export interface DeriveContext { anchor(sphere: string, country: string, number: string): Promise<string> }

/** The kind mark that every verifier sets: human — a person is behind the agent, organization — an organization, vehicle — a car, device — a device. */
export const markKind = (kind: CredentialKind, claims: Record<string, Json>): Record<string, Json> =>
  ({ ...claims, ...(kind === 'person' ? { human: true } : kind === 'vehicle' ? { vehicle: true } : kind === 'device' ? { device: true } : { organization: true }) });

export class Verifier {
  private appListeners = new Set<(a: Application) => void>();
  /** A change of an application (approved, rejected) — at the moment of the decision. Decisions from the command line arrive through watchApplications. */
  onApplication(fn: (a: Application) => void): () => void { this.appListeners.add(fn); return () => this.appListeners.delete(fn); }
  /** Notify subscribers of a change of an application (called on a decision and on a file system notification). */
  emitApplication(id: string) { let a: Application; try { a = this.application(id); } catch { return; } for (const fn of this.appListeners) { try { fn(a); } catch { /* */ } } }
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly log: Log, readonly policy: VerifierPolicy) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), log: join(dir, 'revocations.jsonl'), apps: join(dir, 'applications'),
      issued: join(dir, 'issued'), bundles: join(dir, 'bundles'), accreditation: join(dir, 'accreditation.json') };
  }

  static async init(dir: string, policy: VerifierPolicy = {}): Promise<Verifier> {
    createKeyFile(Verifier.paths(dir).keys);
    return Verifier.open(dir, policy);
  }

  static async open(dir: string, policy: VerifierPolicy = {}): Promise<Verifier> {
    const p = Verifier.paths(dir);
    const keys = loadKeyFile(p.keys);
    for (const d of [p.apps, p.issued, p.bundles]) mkdirSync(d, { recursive: true });
    return new Verifier(dir, keys, await Log.open(keys, new FileLogStorage(p.log)), policy);
  }

  get did(): Did { return this.keys.did; }

  private read<T>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  private writeJson(path: string, v: unknown, secret = false) { writeFileSync(path, JSON.stringify(v, null, 2) + '\n', secret ? { mode: 0o600 } : {}); }
  private list<T>(dir: string): T[] { return readdirSync(dir).filter(f => f.endsWith('.json')).map(f => this.read<T>(join(dir, f))); }
  private appPath(id: string) { return join(Verifier.paths(this.dir).apps, `${id}.json`); }

  // ---------- accreditation ----------

  accreditation(): AccreditationState | null {
    const p = Verifier.paths(this.dir).accreditation;
    return existsSync(p) ? this.read<AccreditationState>(p) : null;
  }

  async applyForAccreditation(channel: Channel, accreditor: Did, url: string, body: { name: string; kinds: CredentialKind[]; contact?: string; url?: string }): Promise<AccreditationState> {
    const res = await request(channel, this.keys, createEnvelope(this.keys, { to: accreditor, type: MT_ACC_APPLY, body: body as unknown as Json }), MT_ACC_APPLICATION);
    const b = res.body as { id: string; status: string; accreditation: string | null };
    const st: AccreditationState = { accreditor, url, application_id: b.id, status: b.status, accreditation: b.accreditation, checked_at: new Date().toISOString() };
    this.writeJson(Verifier.paths(this.dir).accreditation, st);
    return st;
  }

  /** Wait for the accreditor's decision on our application: it arrives over the subscription at the moment it is made. */
  awaitAccreditation(): Promise<AccreditationState> {
    const cur = this.accreditation();
    if (!cur) return Promise.reject(new Error('no accreditation application has been submitted'));
    return new Promise((resolve, reject) => {
      let done = false;
      const sub = subscribeStream(cur.url, this.keys, cur.accreditor, MT_ACC_WATCH, { id: cur.application_id }, {
        onEvent: env => {
          const b = env.body as { status: string; accreditation: string | null };
          if (env.type !== MT_ACC_APPLICATION || b.status === 'pending') return;
          const st: AccreditationState = { ...cur, status: b.status, accreditation: b.accreditation, checked_at: new Date().toISOString() };
          this.writeJson(Verifier.paths(this.dir).accreditation, st);
          done = true; sub.close(); resolve(st);
        },
        onError: e => { if (!done) reject(e); },
        onClose: () => { if (!done) reject(new Error('the connection to the accreditor was closed before the decision')); },
      });
    });
  }

  // ---------- passport applications ----------

  applications(all = false): Application[] {
    return this.list<Application>(Verifier.paths(this.dir).apps).filter(a => all || a.status === 'pending')
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  application(id: string): Application {
    if (!/^[A-Za-z0-9_-]{22}$/.test(id) || !existsSync(this.appPath(id))) throw new AccordError('not_found', `no application ${id}`);
    return this.read<Application>(this.appPath(id));
  }

  apply(subject: Did, body: unknown, now = new Date()): Application {
    const b = (body ?? {}) as { kind?: unknown; claims?: unknown; audience?: unknown };
    if (!KINDS.includes(b.kind as CredentialKind)) throw new AccordError('bad_request', 'kind: person | organization | vehicle');
    if (this.policy.kinds && !this.policy.kinds.includes(b.kind as CredentialKind)) throw new AccordError('forbidden', `we check only: ${this.policy.kinds.join(', ')}`);
    if (typeof b.claims !== 'object' || b.claims === null || Array.isArray(b.claims)) throw new AccordError('bad_request', 'claims: object');
    if (b.audience !== undefined && b.audience !== null && !isDid(b.audience)) throw new AccordError('bad_request', 'audience: did');
    const a: Application = {
      id: toB64u(crypto.getRandomValues(new Uint8Array(16))), subject, kind: b.kind as CredentialKind,
      claims: b.claims as Record<string, Json>, audience: (b.audience as Did | undefined) ?? null,
      status: 'pending', created_at: now.toISOString(), decided_at: null, reason: null, credential_id: null,
    };
    this.writeJson(this.appPath(a.id), a, true);
    return a;
  }

  /** Approve: issue the passport. Without a valid accreditation — refusal. */
  async approve(id: string, opts: { days?: number; now?: Date; decoys?: number } = {}): Promise<{ application: Application; credential: Credential }> {
    const acc = this.accreditation();
    if (acc?.status !== 'approved') throw new Error('the verifier is not accredited (check: accreditation-status)');
    const a = this.application(id);
    if (a.status !== 'pending') throw new Error(`the application is already ${a.status}`);
    const now = opts.now ?? new Date();
    const days = opts.days ?? (a.audience ? AUDIENCE_TTL_DAYS : DEFAULT_TTL_DAYS);
    if (a.audience && days > AUDIENCE_MAX_TTL_DAYS) throw new Error(`an audience-bound passport lasts at most ${AUDIENCE_MAX_TTL_DAYS} days`);
    const ctx: DeriveContext = { anchor: (sphere, country, number) => requestAnchor(new HttpChannel(acc.url), this.keys, acc.accreditor, { sphere, country, number }) };
    const claims = markKind(a.kind, this.policy.derive ? await this.policy.derive(a.kind, a.claims, now, ctx) : a.claims);
    const { credential, disclosures } = issueCredential(this.keys, {
      subject: a.subject, kind: a.kind, claims, audience: a.audience, ttlMs: days * DAY, now, decoys: opts.decoys ?? 4,
    });
    const p = Verifier.paths(this.dir);
    this.writeJson(join(p.bundles, `${a.id}.json`), { credential, disclosures }, true);
    const entry: IssuedEntry = { id: credential.id, subject: a.subject, kind: a.kind, audience: a.audience, claim_names: Object.keys(claims).sort(),
      issued_at: credential.issued_at, expires_at: credential.expires_at, application: a.id, revoked: null };
    this.writeJson(join(p.issued, `${credential.id}.json`), entry);
    // the verifier does not keep claim values after issue
    const done: Application = { ...a, claims: {}, status: 'approved', decided_at: now.toISOString(), credential_id: credential.id };
    this.writeJson(this.appPath(a.id), done, true);
    this.emitApplication(a.id);
    return { application: done, credential };
  }

  reject(id: string, reason: string, now = new Date()): Application {
    const a = this.application(id);
    if (a.status !== 'pending') throw new Error(`the application is already ${a.status}`);
    const done: Application = { ...a, claims: {}, status: 'rejected', decided_at: now.toISOString(), reason };
    this.writeJson(this.appPath(a.id), done, true);
    this.emitApplication(a.id);
    return done;
  }

  /** Decision by the rules at the moment an application arrives. If not accredited, the application waits for the operator. */
  async decideOnArrival(a: Application): Promise<Application> {
    const d = (await this.policy.check?.(a)) ?? 'manual';
    if (d === 'manual') return a;
    if ('reject' in d) return this.reject(a.id, d.reject);
    try { return (await this.approve(a.id, d.days ? { days: d.days } : {})).application; } catch { return this.application(a.id); }
  }

  issued(): IssuedEntry[] { return this.list<IssuedEntry>(Verifier.paths(this.dir).issued).sort((a, b) => a.issued_at.localeCompare(b.issued_at)); }

  /** Passport revocation: a record in the public revocation log — only the number and the reason. */
  async revoke(credentialId: string, reason: string, now = new Date()): Promise<void> {
    const p = join(Verifier.paths(this.dir).issued, `${credentialId}.json`);
    if (!/^[A-Za-z0-9_-]{22}$/.test(credentialId) || !existsSync(p)) throw new Error(`passport ${credentialId} was not issued by this verifier`);
    const e = this.read<IssuedEntry>(p);
    if (e.revoked) throw new Error('the passport is already revoked');
    // the mark is set before the journal write and with no await between read and write: copies and user credentials for the passport being revoked
    // are no longer issued, and all those issued before it get into copies of the revocation record (spec 09 §Passport revocation)
    this.writeJson(p, { ...e, revoked: { at: now.toISOString(), reason } });
    try { await this.log.append({ type: RT.credentialRevoke, created_at: now.toISOString(), body: { credential: credentialId, reason, ...(e.copies?.length ? { copies: e.copies } : {}) } }); }
    catch (err) { this.writeJson(p, e); throw err; }
  }

  /**
   * Copies of a passport on the holder's one-time keys (spec 09 §Batch of passport copies, ADR 0065). The holder (the did in the
   * passport) asks and attaches the passport and the disclosed claims: the verifier does not keep the values, and they cannot be forged —
   * each is checked against a hash in the passport. The passport is ours, valid, not audience-bound. The ids of the copies are remembered with the passport.
   */
  issueCopies(from: Did, body: unknown, now = new Date()): { credential: Credential; disclosures: Disclosure[] }[] {
    const b = (body ?? {}) as { credential?: Credential; disclosures?: Disclosure[]; keys?: unknown };
    const { c, p, e } = this.ownedBase(from, b.credential, now);
    const claims: Record<string, Json> = {};
    for (const d of Array.isArray(b.disclosures) ? b.disclosures : []) {
      if (!d || typeof d.name !== 'string' || !c.digests.includes(disclosureDigest(d))) throw new AccordError('bad_request', `claim ${String(d?.name)}: not from this passport`);
      claims[d.name] = d.value;
    }
    const keys = Array.isArray(b.keys) && b.keys.every(isDid) ? b.keys as Did[] : [];
    let copies: { credential: Credential; disclosures: Disclosure[] }[];
    // the time bound of issue is the first issued passport: common to all copies, no earlier than the accreditation
    const first = this.issued()[0];
    try { copies = issueCredentialCopies(this.keys, { base: c, claims, keys, now, ...(first ? { notBefore: new Date(first.issued_at) } : {}) }); } catch (err) { throw new AccordError('bad_request', (err as Error).message); }
    this.writeJson(p, { ...e, copies: [...(e.copies ?? []), ...copies.map(x => x.credential.id)] });
    return copies;
  }

  /** A valid passport of this verifier presented by the holder: the passport, the path of the issue record, the record. */
  private ownedBase(from: Did, c: Credential | undefined, now: Date): { c: Credential; p: string; e: IssuedEntry } {
    if (!c || c.issuer !== this.did || typeof c.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(c.id)) throw new AccordError('bad_request', 'a passport of this verifier is required');
    let sig: Uint8Array;
    try { sig = fromB64u(c.sig); } catch { throw new AccordError('bad_request', 'passport signature'); }
    if (!verifyBytes(this.did, sig, credentialSigningBytes(c))) throw new AccordError('bad_request', 'the passport signature does not verify');
    if (c.subject !== from) throw new AccordError('forbidden', 'only the passport holder may ask');
    const p = join(Verifier.paths(this.dir).issued, `${c.id}.json`);
    if (!existsSync(p)) throw new AccordError('not_found', 'no such passport was issued');
    const e = this.read<IssuedEntry>(p);
    if (e.revoked) throw new AccordError('forbidden', 'passport revoked');
    if (Date.parse(c.expires_at) <= now.getTime()) throw new AccordError('forbidden', 'passport expired');
    return { c, p, e };
  }

  /**
   * A user credential for AP2 mandates on the key of the holder's device (spec 14 §Mandates from a user credential,
   * ADR 0069). The passport holder asks; the credential's id is remembered with the passport, as with copies: revoking the passport
   * revokes it too.
   */
  issueUserCredentialFor(from: Did, body: unknown, now = new Date()): string {
    const b = (body ?? {}) as { credential?: Credential; device?: unknown };
    const { c, p, e } = this.ownedBase(from, b.credential, now);
    if (!isDid(b.device)) throw new AccordError('bad_request', 'device: did of the device key');
    let r: { sdjwt: string; id: string };
    try { r = issueUserCredential(this.keys, { base: c, device: b.device, now }); } catch (err) { throw new AccordError('bad_request', (err as Error).message); }
    this.writeJson(p, { ...e, copies: [...(e.copies ?? []), r.id] });
    return r.sdjwt;
  }

  // ---------- messages ----------

  private applicationBody(a: Application): Record<string, Json> {
    const body: Record<string, Json> = { id: a.id, status: a.status, reason: a.reason };
    if (a.status === 'approved') {
      const bp = join(Verifier.paths(this.dir).bundles, `${a.id}.json`);
      if (existsSync(bp)) {
        const bundle = this.read<{ credential: Credential; disclosures: Disclosure[] }>(bp);
        body.credential = bundle.credential as unknown as Json;
        body.disclosures = bundle.disclosures as unknown as Json;
      }
    }
    return body;
  }

  private reply(req: Envelope, a: Application): Envelope { return replyTo(this.keys, req, { type: MT_APPLICATION, body: this.applicationBody(a) }); }

  /** The verifier.watch stream: the applicant gets the current state of the application at once, then the decision at the moment it is made. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_WATCH]: (env, send) => {
        const a = this.application(String((env.body as { id?: unknown } | null)?.id ?? ''));
        if (a.subject !== env.from) throw new Error('this is not your application');
        send(MT_APPLICATION, this.applicationBody(a));
        return this.onApplication(x => { if (x.id === a.id) send(MT_APPLICATION, this.applicationBody(x)); });
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env),
      [MT_APPLY]: async env => this.reply(env, await this.decideOnArrival(this.apply(env.from, env.body))),
      [MT_VERIFIER_USER_CREDENTIAL]: async env => replyTo(this.keys, env, { type: MT_VERIFIER_USER_CREDENTIAL_ISSUED, body: { user_credential: this.issueUserCredentialFor(env.from, env.body) } }),
      [MT_VERIFIER_COPIES]: async env => replyTo(this.keys, env, { type: MT_VERIFIER_COPIES_ISSUED, body: { copies: this.issueCopies(env.from, env.body) } as unknown as Json }),
    };
  }
}
