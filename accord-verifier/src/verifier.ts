// Фреймворк верификатора: заявки, выдача паспортов, журнал отзывов, аккредитация. Как проверять и
// какие утверждения выводить — правила конкретного верификатора (VerifierPolicy, примеры в examples/). spec: 09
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
// сообщения к аккредитору (accord-accreditor)
export const MT_ACC_APPLY = 'accreditor.apply';
export const MT_ACC_APPLICATION = 'accreditor.application';
export const MT_ACC_WATCH = 'accreditor.watch';
/** Поток: заявитель получает решение по своей заявке (и паспорт) в момент решения. */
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
  /** Что заявитель сообщил о себе. В концепте оператор проверяет это «на глаз». */
  claims: Record<string, Json>;
  audience: Did | null;
  status: Status;
  created_at: string;
  decided_at: string | null;
  reason: string | null;
  credential_id: string | null;
}

/** Выданный паспорт во внутреннем учёте: без значений утверждений. */
export interface IssuedEntry {
  id: string; subject: Did; kind: CredentialKind; audience: Did | null; claim_names: string[];
  issued_at: string; expires_at: string; application: string; revoked: { at: string; reason: string } | null;
  /** Копии этого паспорта на одноразовые ключи (ADR 0065): отзываются вместе с ним. */
  copies?: string[];
}

export interface AccreditationState {
  accreditor: Did; url: string; application_id: string; status: string; accreditation: string | null; checked_at: string;
}

/** Решение по заявке: выдать сразу, отказать или оставить оператору. */
export type Decision = 'manual' | { approve: true; days?: number } | { reject: string };

/** Правила конкретного верификатора. Всё необязательно: по умолчанию — решает оператор, утверждения как сообщены. */
export interface VerifierPolicy {
  /** Имя в карточке участника. */
  name?: string;
  /** Кого проверяем: людей, организации или обоих. */
  kinds?: CredentialKind[];
  /** Решение в момент поступления заявки (например, сверка с реестром). */
  check?(a: Application): Decision | Promise<Decision>;
  /** Утверждения в паспорт: из сообщённых — свои производные (например, «старше 18» вместо даты рождения). */
  derive?(kind: CredentialKind, claims: Record<string, Json>, now: Date, ctx: DeriveContext): Record<string, Json> | Promise<Record<string, Json>>;
}

/** Что верификатор может сделать при выдаче: например, получить якорь репутации у своего аккредитора (ADR 0012). */
export interface DeriveContext { anchor(sphere: string, country: string, number: string): Promise<string> }

/** Отметка вида, которую ставит любой верификатор: human — за агентом человек, organization — организация, vehicle — машина, device — устройство. */
export const markKind = (kind: CredentialKind, claims: Record<string, Json>): Record<string, Json> =>
  ({ ...claims, ...(kind === 'person' ? { human: true } : kind === 'vehicle' ? { vehicle: true } : kind === 'device' ? { device: true } : { organization: true }) });

export class Verifier {
  private appListeners = new Set<(a: Application) => void>();
  /** Изменение заявки (одобрена, отклонена) — в момент решения. Решения из командной строки приходят через watchApplications. */
  onApplication(fn: (a: Application) => void): () => void { this.appListeners.add(fn); return () => this.appListeners.delete(fn); }
  /** Сообщить подписчикам об изменении заявки (вызывается при решении и по уведомлению файловой системы). */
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

  // ---------- аккредитация ----------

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

  /** Дождаться решения аккредитора по нашей заявке: решение приходит по подписке в момент, когда его приняли. */
  awaitAccreditation(): Promise<AccreditationState> {
    const cur = this.accreditation();
    if (!cur) return Promise.reject(new Error('заявка на аккредитацию не подавалась'));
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
        onClose: () => { if (!done) reject(new Error('соединение с аккредитором закрыто до решения')); },
      });
    });
  }

  // ---------- заявки на паспорт ----------

  applications(all = false): Application[] {
    return this.list<Application>(Verifier.paths(this.dir).apps).filter(a => all || a.status === 'pending')
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  application(id: string): Application {
    if (!/^[A-Za-z0-9_-]{22}$/.test(id) || !existsSync(this.appPath(id))) throw new AccordError('not_found', `нет заявки ${id}`);
    return this.read<Application>(this.appPath(id));
  }

  apply(subject: Did, body: unknown, now = new Date()): Application {
    const b = (body ?? {}) as { kind?: unknown; claims?: unknown; audience?: unknown };
    if (!KINDS.includes(b.kind as CredentialKind)) throw new AccordError('bad_request', 'kind: person | organization | vehicle');
    if (this.policy.kinds && !this.policy.kinds.includes(b.kind as CredentialKind)) throw new AccordError('forbidden', `проверяем только: ${this.policy.kinds.join(', ')}`);
    if (typeof b.claims !== 'object' || b.claims === null || Array.isArray(b.claims)) throw new AccordError('bad_request', 'claims: объект');
    if (b.audience !== undefined && b.audience !== null && !isDid(b.audience)) throw new AccordError('bad_request', 'audience: did');
    const a: Application = {
      id: toB64u(crypto.getRandomValues(new Uint8Array(16))), subject, kind: b.kind as CredentialKind,
      claims: b.claims as Record<string, Json>, audience: (b.audience as Did | undefined) ?? null,
      status: 'pending', created_at: now.toISOString(), decided_at: null, reason: null, credential_id: null,
    };
    this.writeJson(this.appPath(a.id), a, true);
    return a;
  }

  /** Одобрить: выдать паспорт. Без действующей аккредитации — отказ. */
  async approve(id: string, opts: { days?: number; now?: Date; decoys?: number } = {}): Promise<{ application: Application; credential: Credential }> {
    const acc = this.accreditation();
    if (acc?.status !== 'approved') throw new Error('верификатор не аккредитован (проверьте: accreditation-status)');
    const a = this.application(id);
    if (a.status !== 'pending') throw new Error(`заявка уже ${a.status}`);
    const now = opts.now ?? new Date();
    const days = opts.days ?? (a.audience ? AUDIENCE_TTL_DAYS : DEFAULT_TTL_DAYS);
    if (a.audience && days > AUDIENCE_MAX_TTL_DAYS) throw new Error(`адресный паспорт — не дольше ${AUDIENCE_MAX_TTL_DAYS} дней`);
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
    // значения утверждений после выдачи у верификатора не хранятся
    const done: Application = { ...a, claims: {}, status: 'approved', decided_at: now.toISOString(), credential_id: credential.id };
    this.writeJson(this.appPath(a.id), done, true);
    this.emitApplication(a.id);
    return { application: done, credential };
  }

  reject(id: string, reason: string, now = new Date()): Application {
    const a = this.application(id);
    if (a.status !== 'pending') throw new Error(`заявка уже ${a.status}`);
    const done: Application = { ...a, claims: {}, status: 'rejected', decided_at: now.toISOString(), reason };
    this.writeJson(this.appPath(a.id), done, true);
    this.emitApplication(a.id);
    return done;
  }

  /** Решение по правилам в момент поступления заявки. Не аккредитованы — заявка ждёт оператора. */
  async decideOnArrival(a: Application): Promise<Application> {
    const d = (await this.policy.check?.(a)) ?? 'manual';
    if (d === 'manual') return a;
    if ('reject' in d) return this.reject(a.id, d.reject);
    try { return (await this.approve(a.id, d.days ? { days: d.days } : {})).application; } catch { return this.application(a.id); }
  }

  issued(): IssuedEntry[] { return this.list<IssuedEntry>(Verifier.paths(this.dir).issued).sort((a, b) => a.issued_at.localeCompare(b.issued_at)); }

  /** Отзыв паспорта: запись в публичный журнал отзывов — только номер и причина. */
  async revoke(credentialId: string, reason: string, now = new Date()): Promise<void> {
    const p = join(Verifier.paths(this.dir).issued, `${credentialId}.json`);
    if (!/^[A-Za-z0-9_-]{22}$/.test(credentialId) || !existsSync(p)) throw new Error(`паспорт ${credentialId} не выдавался этим верификатором`);
    const e = this.read<IssuedEntry>(p);
    if (e.revoked) throw new Error('паспорт уже отозван');
    // отметка — до записи в журнал и без ожидания между чтением и записью: копии и удостоверения по отзываемому паспорту
    // больше не выдаются, а выданные до неё все попадают в copies записи отзыва (spec 09 §Отзыв паспорта)
    this.writeJson(p, { ...e, revoked: { at: now.toISOString(), reason } });
    try { await this.log.append({ type: RT.credentialRevoke, created_at: now.toISOString(), body: { credential: credentialId, reason, ...(e.copies?.length ? { copies: e.copies } : {}) } }); }
    catch (err) { this.writeJson(p, e); throw err; }
  }

  /**
   * Копии паспорта на одноразовые ключи владельца (spec 09 §Пачка копий паспорта, ADR 0065). Просит сам владелец (did в
   * паспорте), прикладывает паспорт и раскрытые утверждения: значений верификатор не хранит, а подделать их нельзя —
   * каждое сверяется с хешем в паспорте. Паспорт — наш, действующий, не адресный. id копий запоминаются при паспорте.
   */
  issueCopies(from: Did, body: unknown, now = new Date()): { credential: Credential; disclosures: Disclosure[] }[] {
    const b = (body ?? {}) as { credential?: Credential; disclosures?: Disclosure[]; keys?: unknown };
    const { c, p, e } = this.ownedBase(from, b.credential, now);
    const claims: Record<string, Json> = {};
    for (const d of Array.isArray(b.disclosures) ? b.disclosures : []) {
      if (!d || typeof d.name !== 'string' || !c.digests.includes(disclosureDigest(d))) throw new AccordError('bad_request', `утверждение ${String(d?.name)}: не из этого паспорта`);
      claims[d.name] = d.value;
    }
    const keys = Array.isArray(b.keys) && b.keys.every(isDid) ? b.keys as Did[] : [];
    let copies: { credential: Credential; disclosures: Disclosure[] }[];
    // граница времени выдачи — первый выданный паспорт: общая для всех копий, не раньше аккредитации
    const first = this.issued()[0];
    try { copies = issueCredentialCopies(this.keys, { base: c, claims, keys, now, ...(first ? { notBefore: new Date(first.issued_at) } : {}) }); } catch (err) { throw new AccordError('bad_request', (err as Error).message); }
    this.writeJson(p, { ...e, copies: [...(e.copies ?? []), ...copies.map(x => x.credential.id)] });
    return copies;
  }

  /** Действующий паспорт этого верификатора, который предъявляет сам владелец: паспорт, путь записи о выдаче, запись. */
  private ownedBase(from: Did, c: Credential | undefined, now: Date): { c: Credential; p: string; e: IssuedEntry } {
    if (!c || c.issuer !== this.did || typeof c.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(c.id)) throw new AccordError('bad_request', 'нужен паспорт этого верификатора');
    let sig: Uint8Array;
    try { sig = fromB64u(c.sig); } catch { throw new AccordError('bad_request', 'подпись паспорта'); }
    if (!verifyBytes(this.did, sig, credentialSigningBytes(c))) throw new AccordError('bad_request', 'подпись паспорта не сходится');
    if (c.subject !== from) throw new AccordError('forbidden', 'просит только владелец паспорта');
    const p = join(Verifier.paths(this.dir).issued, `${c.id}.json`);
    if (!existsSync(p)) throw new AccordError('not_found', 'такой паспорт не выдавался');
    const e = this.read<IssuedEntry>(p);
    if (e.revoked) throw new AccordError('forbidden', 'паспорт отозван');
    if (Date.parse(c.expires_at) <= now.getTime()) throw new AccordError('forbidden', 'паспорт просрочен');
    return { c, p, e };
  }

  /**
   * Удостоверение человека для мандатов AP2 на ключ его устройства (spec 14 §Мандаты от удостоверения человека,
   * ADR 0069). Просит владелец паспорта; id удостоверения запоминается при паспорте, как у копий: отзыв паспорта
   * отзывает и его.
   */
  issueUserCredentialFor(from: Did, body: unknown, now = new Date()): string {
    const b = (body ?? {}) as { credential?: Credential; device?: unknown };
    const { c, p, e } = this.ownedBase(from, b.credential, now);
    if (!isDid(b.device)) throw new AccordError('bad_request', 'device: did ключа устройства');
    let r: { sdjwt: string; id: string };
    try { r = issueUserCredential(this.keys, { base: c, device: b.device, now }); } catch (err) { throw new AccordError('bad_request', (err as Error).message); }
    this.writeJson(p, { ...e, copies: [...(e.copies ?? []), r.id] });
    return r.sdjwt;
  }

  // ---------- сообщения ----------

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

  /** Поток verifier.watch: заявитель сразу получает текущее состояние заявки, затем решение в момент решения. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_WATCH]: (env, send) => {
        const a = this.application(String((env.body as { id?: unknown } | null)?.id ?? ''));
        if (a.subject !== env.from) throw new Error('это не ваша заявка');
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
