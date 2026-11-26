// Фреймворк аккредитора: заявки, журнал аккредитаций и отзывов, депозиты арбитров. Кого принимать и
// как решать — правила конкретного аккредитора (AccreditorPolicy, примеры в examples/). spec: 09, 06
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChainClient } from '../../aox-chain/src/index.ts';
import {
  Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, replyTo, AoxError, RT, MT_LOG_GET, isDid, recordId, toB64u, fromB64u, toHex,
  TrustView, CREDENTIAL_KINDS, MT_ANCHOR_REQUEST, MT_ANCHOR,
  type StreamHandler, type KeyPair, type Envelope, type MessageHandler, type CredentialKind, type Did, type RecordId, type Json,
} from 'aox-core';

export const MT_APPLY = 'accreditor.apply';
export const MT_APPLICATION = 'accreditor.application';
/** Поток: верификатор получает решение по своей заявке в момент решения. */
export const MT_WATCH = 'accreditor.watch';

export type ApplicationStatus = 'pending' | 'approved' | 'rejected';
/** Кого аккредитуют: верификатора паспортов или арбитра. */
export type ApplicantRole = 'verifier' | 'arbiter';

export interface Application {
  id: string;
  role: ApplicantRole;
  /** did заявителя (для совместимости поле называется verifier). */
  verifier: Did;
  /** Для арбитра: депозит-гарантия в сети AOX в пользу аккредитора (id операции stake.lock). */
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
}

const KINDS: readonly CredentialKind[] = CREDENTIAL_KINDS;

/** Депозит-гарантия в сети AOX: в какой сети и какой операцией заблокирован. Сумму аккредитор видит сам по подписке. */
export interface StakeRef { chain: Did; id: string; amount: number; currency: string }

/** Решение по заявке: аккредитовать сразу (на days дней), отказать или оставить оператору. */
export type Decision = 'manual' | { approve: true; days?: number } | { reject: string };

/** Правила конкретного аккредитора. По умолчанию — принимает и верификаторов, и арбитров, решает оператор. */
export interface AccreditorPolicy {
  name?: string;
  /** Кого аккредитуем. */
  roles?: ApplicantRole[];
  /** Решение в момент поступления заявки (депозит арбитра к этому моменту уже проверен). */
  check?(a: Application): Decision | Promise<Decision>;
}
const DAY = 86_400_000;

export class Accreditor {
  private appListeners = new Set<(a: Application) => void>();
  onApplication(fn: (a: Application) => void): () => void { this.appListeners.add(fn); return () => this.appListeners.delete(fn); }
  /** Сообщить подписчикам об изменении заявки (при решении и по уведомлению файловой системы). */
  emitApplication(id: string) { let a: Application; try { a = this.application(id); } catch { return; } for (const fn of this.appListeners) { try { fn(a); } catch { /* */ } } }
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

  /** Настройки: сеть AOX, где арбитры держат депозит, и его минимальный размер. */
  config(): { chain: { did: Did; url: string; chain: string } | null; arbiter_min_stake: { amount: number; currency: string } } {
    const p = Accreditor.paths(this.dir).config;
    const c = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
    return { chain: null, arbiter_min_stake: { amount: 0, currency: 'THB' }, ...c };
  }

  /** Подписка на свой счёт в сети: депозиты арбитров в нашу пользу видны сразу. */
  private chainClient: ChainClient | null = null;
  async connectChain(): Promise<ChainClient> {
    if (this.chainClient) return this.chainClient;
    const c = this.config().chain;
    if (!c) throw new Error('не задана сеть AOX для депозитов');
    this.chainClient = await ChainClient.connect(c.url, this.keys, c.chain);
    return this.chainClient;
  }
  disconnectChain() { this.chainClient?.close(); this.chainClient = null; }

  /** Дождаться, пока депозит появится в нашем счёте (по событию сети; разовый предел ожидания). */
  private async stakeSeen(id: string, ms = 15_000) {
    const c = await this.connectChain();
    const find = () => c.account?.stakes.find(s => s.id === id) ?? null;
    if (find()) return find();
    return new Promise<ReturnType<typeof find>>(res => {
      const t = setTimeout(() => { off(); res(find()); }, ms);
      const off = c.on(() => { const s = find(); if (s) { clearTimeout(t); off(); res(s); } });
    });
  }
  setConfig(c: Partial<ReturnType<Accreditor['config']>>) { writeFileSync(Accreditor.paths(this.dir).config, JSON.stringify({ ...this.config(), ...c }, null, 2) + '\n'); }

  // ---------- заявки ----------

  private appPath(id: string) { return join(Accreditor.paths(this.dir).apps, `${id}.json`); }

  applications(all = false): Application[] {
    const dir = Accreditor.paths(this.dir).apps;
    return readdirSync(dir).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Application)
      .filter(a => all || a.status === 'pending')
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  application(id: string): Application {
    if (!/^[A-Za-z0-9_-]{22}$/.test(id) || !existsSync(this.appPath(id))) throw new AoxError('not_found', `нет заявки ${id}`);
    return JSON.parse(readFileSync(this.appPath(id), 'utf8')) as Application;
  }

  private save(a: Application) { writeFileSync(this.appPath(a.id), JSON.stringify(a, null, 2) + '\n'); }

  async apply(verifier: Did, body: unknown, now = new Date()): Promise<Application> {
    const b = (body ?? {}) as { name?: unknown; kinds?: unknown; contact?: unknown; url?: unknown; role?: unknown; stake?: unknown };
    if (typeof b.name !== 'string' || !b.name.trim()) throw new AoxError('bad_request', 'name: обязательная строка');
    const role: ApplicantRole = b.role === 'arbiter' ? 'arbiter' : 'verifier';
    if (this.policy.roles && !this.policy.roles.includes(role)) throw new AoxError('forbidden', `аккредитуем только: ${this.policy.roles.join(', ')}`);
    let stake: StakeRef | null = null;
    if (role === 'arbiter') {
      // арбитр: адрес обязателен, депозит — в сети AOX в нашу пользу (видим его сами по подписке), не меньше минимума
      if (typeof b.url !== 'string') throw new AoxError('bad_request', 'url: адрес арбитра обязателен');
      const cfg = this.config();
      if (!cfg.chain) throw new AoxError('forbidden', 'аккредитор не принимает арбитров: не задана сеть для депозитов');
      const id = (b.stake as { id?: unknown } | null)?.id;
      if (typeof id !== 'string') throw new AoxError('bad_request', 'stake: { id операции stake.lock }');
      const s = await this.stakeSeen(id);
      if (!s) throw new AoxError('bad_request', 'депозита с таким id в нашу пользу нет');
      if (s.party !== verifier || s.beneficiary !== this.did || s.state !== 'locked') throw new AoxError('bad_request', 'депозит должен быть заблокирован заявителем в пользу аккредитора');
      if (s.currency !== cfg.arbiter_min_stake.currency || s.amount < cfg.arbiter_min_stake.amount) throw new AoxError('bad_request', `депозит не меньше ${cfg.arbiter_min_stake.amount} ${cfg.arbiter_min_stake.currency}`);
      stake = { chain: cfg.chain.did, id: s.id, amount: s.amount, currency: s.currency };
    }
    const kinds = role === 'arbiter' ? ['organization'] : Array.isArray(b.kinds) && b.kinds.length ? b.kinds : null;
    if (!kinds || !kinds.every(k => KINDS.includes(k as CredentialKind))) throw new AoxError('bad_request', 'kinds: список person | organization | vehicle');
    const pending = this.applications().find(a => a.verifier === verifier);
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

  /** Решение по правилам в момент поступления заявки. */
  async decideOnArrival(a: Application): Promise<Application> {
    if (a.status !== 'pending') return a;
    const d = (await this.policy.check?.(a)) ?? 'manual';
    if (d === 'manual') return a;
    if ('reject' in d) return this.reject(a.id, d.reject);
    return this.approve(a.id, d.days ? { days: d.days } : {});
  }

  /** Одобрить заявку: в журнал пишется аккредитация. */
  async approve(id: string, opts: { days?: number; kinds?: CredentialKind[]; now?: Date } = {}): Promise<Application> {
    const a = this.application(id);
    if (a.status !== 'pending') throw new Error(`заявка уже ${a.status}`);
    const now = opts.now ?? new Date();
    const kinds = opts.kinds ?? a.kinds;
    const until = new Date(now.getTime() + (opts.days ?? 365) * DAY).toISOString();
    const rec = (a.role ?? 'verifier') === 'arbiter'
      ? await this.log.append({ type: RT.arbiterAccreditation, created_at: now.toISOString(), body: {
          arbiter: a.verifier, valid_from: now.toISOString(), valid_until: until, url: a.url!, name: a.name, stake: a.stake as unknown as Json } })
      : await this.log.append({ type: RT.accreditation, created_at: now.toISOString(), body: {
          verifier: a.verifier, kinds, valid_from: now.toISOString(), valid_until: until,
          deposit: null, name: a.name, ...(a.url ? { url: a.url } : {}) } });
    const done: Application = { ...a, status: 'approved', decided_at: now.toISOString(), accreditation: recordId(rec) };
    this.save(done);
    this.emitApplication(a.id);
    return done;
  }

  async reject(id: string, reason: string, now = new Date()): Promise<Application> {
    const a = this.application(id);
    if (a.status !== 'pending') throw new Error(`заявка уже ${a.status}`);
    // отказ арбитру — депозит возвращается
    if (a.stake) await this.resolve(a.stake.id, 'release');
    const done: Application = { ...a, status: 'rejected', decided_at: now.toISOString(), reason };
    this.save(done);
    this.emitApplication(a.id);
    return done;
  }

  private async resolve(stakeId: string, action: 'release' | 'slash') {
    const r = await (await this.connectChain()).send('stake.resolve', { id: stakeId, action });
    if (!r.ok) throw new Error(`депозит: ${r.error}`);
    return r;
  }

  /**
   * Отозвать все действующие аккредитации участника (верификатора или арбитра) с даты since.
   * slash — изъять депозит арбитра (за предвзятость или нарушение).
   */
  async revoke(verifier: Did, reason: string, since?: Date, opts: { slash?: boolean } = {}): Promise<RecordId[]> {
    if (!isDid(verifier)) throw new Error('не did');
    const records = await this.log.list();
    const revoked = new Set(records.filter(r => r.type === RT.accreditationRevoke).map(r => (r.body as { accreditation: string }).accreditation));
    const mine = (r: { type: string; body: unknown }) => (r.type === RT.accreditation && (r.body as { verifier: string }).verifier === verifier) || (r.type === RT.arbiterAccreditation && (r.body as { arbiter: string }).arbiter === verifier);
    const targetRecs = records.filter(r => mine(r) && !revoked.has(recordId(r)));
    const targets = targetRecs.map(r => recordId(r));
    if (!targets.length) throw new Error(`нет действующих аккредитаций у ${verifier}`);
    const at = (since ?? new Date()).toISOString();
    for (const id of targets) await this.log.append({ type: RT.accreditationRevoke, body: { accreditation: id, since: at, reason } });
    if (opts.slash) for (const r of targetRecs) { const s = (r.body as { stake?: { id: string } }).stake; if (s?.id) await this.resolve(s.id, 'slash'); }
    return targets;
  }

  // ---------- сообщения ----------

  // ---------- якорь репутации (ADR 0012) ----------

  /** Закрытый ключ сферы для якорей: создаётся при первом запросе, хранится только у аккредитора. */
  private anchorKey(sphere: string): Uint8Array {
    const p = join(this.dir, 'anchor-keys.json');
    const all = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Record<string, string> : {};
    if (!all[sphere]) { all[sphere] = toB64u(crypto.getRandomValues(new Uint8Array(32))); writeFileSync(p, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 }); }
    return fromB64u(all[sphere]!);
  }

  /**
   * Якорь по документу, который выдают раз в жизни: HMAC-SHA256 ключом сферы от «страна|номер».
   * Спрашивать может только верификатор, аккредитованный нами сейчас. Простой хеш не годится — номера можно перебрать.
   */
  async anchor(from: Did, body: unknown, now = new Date()): Promise<string> {
    const b = (body ?? {}) as { sphere?: unknown; country?: unknown; number?: unknown };
    if (typeof b.sphere !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(b.sphere)) throw new AoxError('bad_request', 'sphere: имя сферы');
    if (typeof b.country !== 'string' || !/^[A-Z]{2}$/.test(b.country)) throw new AoxError('bad_request', 'country: код страны ISO 3166, две буквы');
    if (typeof b.number !== 'string' || !b.number.trim() || b.number.length > 64) throw new AoxError('bad_request', 'number: номер документа');
    const view = new TrustView([this.did]);
    view.ingest(await this.log.list());
    if (!KINDS.some(k => view.accreditationFor(from, k, now))) throw new AoxError('forbidden', 'якорь выдаётся только аккредитованному верификатору');
    const key = await crypto.subtle.importKey('raw', new Uint8Array(this.anchorKey(b.sphere)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${b.country}|${b.number.replace(/\s+/g, '').toUpperCase()}`));
    return `anchor:${b.sphere}:${toHex(new Uint8Array(mac))}`;
  }

  private body(a: Application): Record<string, Json> { return { id: a.id, status: a.status, accreditation: a.accreditation, reason: a.reason }; }
  private reply(req: Envelope, a: Application): Envelope { return replyTo(this.keys, req, { type: MT_APPLICATION, body: this.body(a) }); }

  /** Поток accreditor.watch: верификатор сразу получает состояние заявки, затем решение в момент решения. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_WATCH]: (env, send) => {
        const a = this.application(String((env.body as { id?: unknown } | null)?.id ?? ''));
        if (a.verifier !== env.from) throw new Error('это не ваша заявка');
        send(MT_APPLICATION, this.body(a));
        return this.onApplication(x => { if (x.id === a.id) send(MT_APPLICATION, this.body(x)); });
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env),
      [MT_APPLY]: async env => this.reply(env, await this.decideOnArrival(await this.apply(env.from, env.body))),
      [MT_ANCHOR_REQUEST]: async env => replyTo(this.keys, env, { type: MT_ANCHOR, body: { anchor: await this.anchor(env.from, env.body) } }),
    };
  }
}
