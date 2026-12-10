// Фреймворк индексатора: схемы, регистрация участников, проверка паспортов, копии публичных записей. spec: 03
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mirrorsOf, subscribeMirroredLog, type StorageRef,
  Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, replyTo, AoxError, HttpChannel, fetchLog, TrustView,
  verifyCredentialBundle, schemaErrors, schemaId, validateBySchema, recordKey, signReceipt, recordId, isDid, RT, RT_SCHEMA, MT_LOG_GET,
  MT_INDEXER_SCHEMAS, MT_INDEXER_SCHEMA_LIST, MT_INDEXER_REGISTER, MT_INDEXER_WATCH, MT_INDEXER_RECEIPT, type StreamHandler,
  type KeyPair, type Envelope, type MessageHandler, type Did, type RecordId, type Json, type SchemaBody, type SignedRecord,
  type LogHead, type Receipt, type CredentialKind, type Channel,
  queryErrors, matchRecord, authorDistance, hitDistance, inZone, hitSortKey, compareHits, queryHash as qHash, MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, MT_INDEXER_QUERY_WATCHING, signSearchResponse, queryHash, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS, SEARCH_LIMIT_DEFAULT,
  type SearchQuery, type SearchItem, type SearchResultsBody, subscribeLog, type LogSubscription,
  verifyReview, type TrustedChain, MT_INDEXER_REVIEW, MT_INDEXER_REVIEWS, MT_INDEXER_REVIEWS_WATCH, MT_INDEXER_REVIEWS_PUSH, MT_INDEXER_REVIEW_LIST,
  asForkProof, findFork, MT_INDEXER_FORK, MT_INDEXER_FORK_ACCEPTED, type ForkProof,
  verifyWarrant, MT_INDEXER_REMOVE, MT_INDEXER_REMOVED, RT_INDEXER_REMOVED, RT_REVIEW_HIDDEN,
} from 'aox-core';
import { verifyHiddenReview } from '../../aox-chain/src/review-hidden.ts';
import { isCursor, type PagedQuery } from './paging.ts';

/** Поток подписки на запрос закрыт индексатором: последнее событие потока (spec 03 §Подписка на запрос). */
export const MT_INDEXER_QUERY_CLOSED = 'indexer.query.closed';
/**
 * Решение о доступе к поиску (spec 03 §Подписка на поиск): строка — отказ с причиной; null — можно без срока;
 * { until } — можно, а подписка на запрос живёт до until (мс), дальше закрывается.
 */
export type SearchGrant = string | null | { until: number };

export interface IndexerConfig {
  /** Доверенные аккредиторы и их адреса. */
  accreditors: Record<Did, string>;
  /** Какой паспорт требовать при регистрации; null — не требовать. */
  /** Какой паспорт нужен участнику: один вид или любой из списка (например, прокат — организация или частник). */
  require_credential: CredentialKind | CredentialKind[] | null;
  /** Утверждения, которые участник обязан раскрыть при регистрации. */
  required_claims: string[];
  /** Леджеры, чьим справкам о закрытии индексатор доверяет при приёме отзывов. */
  /** Сети AOX, чьим справкам о закрытии доверяем (для отзывов): did сети и её валидаторы. */
  chains?: TrustedChain[];
  /** Суды, чьи ордеры на удаление индексатор исполняет (spec 03 §Удаление по решению суда, ADR 0062). */
  courts?: Did[];
}

export const DEFAULT_CONFIG: IndexerConfig = { accreditors: {}, require_credential: 'organization', required_claims: ['organization'] };

export interface Participant {
  did: Did;
  url: string;
  claims: Record<string, Json>;
  credential: { id: string; issuer: Did; kind: CredentialKind; issued_at: string; expires_at: string; revoked?: boolean } | null;
  head: LogHead | null;
  registered_at: string;
  synced_at: string | null;
  /** Последняя выданная квитанция. */
  last_receipt?: Receipt | null;
  /** Зеркала журнала участника из его записи aox.storage (spec 13). */
  mirrors?: StorageRef[];
  /** История участника разошлась с известной индексатору — он исключён до разбирательства. */
  diverged?: string;
  /** Последняя полная подписанная запись участника — чтобы при расхождении было с чем сравнить (развилка). */
  last_record?: SignedRecord;
}

export interface StoredCopy { record: SignedRecord; id: RecordId; schema: RecordId; key: string | null }

/**
 * Правила конкретного индексатора поверх схем (например, площадки объявлений): что принимать и что показывать.
 * Фреймворк о сферах не знает — правила задаёт пример.
 */
export interface IndexerPolicy {
  /** Принять ли запись, уже прошедшую схему: причины отказа (пусто — принять). Отказ попадает в квитанцию. */
  admit?(p: Participant, r: SignedRecord, ix: Indexer): string[] | Promise<string[]>;
  /** Показывать ли принятую запись в поиске сейчас (например, пока действует залог). */
  visible?(p: Participant, c: StoredCopy): boolean;
  /**
   * Чем кончился приём записи, которую admit пропустил: копия записана (true) или отклонена позже (false).
   * Нужен правилам, которые резервируют место под лимит в момент проверки (spec 03 §Правила приёма).
   */
  settle?(r: SignedRecord, accepted: boolean): void;
}

/** Как индексатор ходит в сеть: по умолчанию HTTP; в тестах можно подменить. */
export type ChannelFactory = (url: string) => Channel;

const fileOf = (did: Did) => did.slice(did.lastIndexOf(':') + 1);

export class Indexer {
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly log: Log, readonly config: IndexerConfig, private readonly channel: ChannelFactory) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), log: join(dir, 'log.jsonl'), config: join(dir, 'config.json'),
      participants: join(dir, 'participants'), copies: join(dir, 'copies'), reviews: join(dir, 'reviews'), forks: join(dir, 'forks'),
      removed: join(dir, 'removed.json') };
  }

  /** Создать индексатор и опубликовать его схемы. */
  static async init(dir: string, schemas: SchemaBody[], config: Partial<IndexerConfig> = {}): Promise<Indexer> {
    for (const s of schemas) { const e = schemaErrors(s); if (e.length) throw new Error(`схема ${(s as SchemaBody).name}: ${e.join('; ')}`); }
    const p = Indexer.paths(dir);
    createKeyFile(p.keys);
    writeFileSync(p.config, JSON.stringify({ ...DEFAULT_CONFIG, ...config }, null, 2) + '\n');
    const ix = await Indexer.open(dir);
    for (const s of schemas) await ix.publishSchema(s);
    return ix;
  }

  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Indexer> {
    const p = Indexer.paths(dir);
    const keys = loadKeyFile(p.keys);
    const config = existsSync(p.config) ? { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(p.config, 'utf8')) } : DEFAULT_CONFIG;
    for (const d of [p.participants, p.copies, p.reviews, p.forks]) mkdirSync(d, { recursive: true });
    return new Indexer(dir, keys, await Log.open(keys, new FileLogStorage(p.log)), config, channel);
  }

  get did(): Did { return this.keys.did; }

  private policy: IndexerPolicy = {};
  private searchGate?: (from: Did) => SearchGrant;
  /**
   * Кто может искать (подписка на поиск, spec 03): null или { until } — можно, строка — отказ с причиной.
   * Один и тот же пропуск и расход — для разового поиска (каждая страница) и для открытия подписки на запрос.
   */
  useSearchGate(fn: (from: Did) => SearchGrant) { this.searchGate = fn; }
  /** Пустить к поиску или отказать с payment_required; учёт расхода — внутри fn, в одном синхронном шаге с проверкой. */
  private gate(from: Did): { until: number } | null {
    const g = this.searchGate?.(from) ?? null;
    if (typeof g === 'string') throw new AoxError('payment_required', g);
    return g;
  }
  /** Задать правила индексатора поверх схем. */
  usePolicy(p: IndexerPolicy): void { this.policy = p; }

  /** Опубликовать ещё одну схему (новую версию). */
  async publishSchema(s: SchemaBody): Promise<RecordId> {
    const e = schemaErrors(s);
    if (e.length) throw new Error(e.join('; '));
    const id = schemaId(s);
    if ((await this.schemas()).some(x => x.id === id)) return id;
    await this.log.append({ type: RT_SCHEMA, body: s as unknown as Json });
    return id;
  }

  async schemas(): Promise<{ id: RecordId; record: SignedRecord; body: SchemaBody }[]> {
    const out: { id: RecordId; record: SignedRecord; body: SchemaBody }[] = [];
    for (const r of (await this.log.list()).filter(r => r.type === RT_SCHEMA)) {
      const body = r.body as unknown as SchemaBody;
      const id = schemaId(body);
      if (!out.some(s => s.id === id)) out.push({ id, record: r, body });
    }
    return out;
  }

  // ---------- участники ----------

  private pPath(did: Did) { return join(Indexer.paths(this.dir).participants, `${fileOf(did)}.json`); }
  private cPath(did: Did) { return join(Indexer.paths(this.dir).copies, `${fileOf(did)}.jsonl`); }

  participant(did: Did): Participant | null {
    return existsSync(this.pPath(did)) ? JSON.parse(readFileSync(this.pPath(did), 'utf8')) as Participant : null;
  }
  participants(): Participant[] {
    const d = Indexer.paths(this.dir).participants;
    return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as Participant);
  }
  private saveParticipant(p: Participant) { writeFileSync(this.pPath(p.did), JSON.stringify(p, null, 2) + '\n'); }

  /** Все принятые копии записей участника. */
  copies(did: Did): StoredCopy[] {
    if (!existsSync(this.cPath(did))) return [];
    return readFileSync(this.cPath(did), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as StoredCopy);
  }

  /** Действующие объекты: для типов с ключом — последняя запись по ключу. */
  current(did: Did): StoredCopy[] {
    const byKey = new Map<string, StoredCopy>();
    const out: StoredCopy[] = [];
    for (const c of this.copies(did)) {
      if (c.key === null) { out.push(c); continue; }
      byKey.set(`${c.record.type} ${c.key}`, c);
    }
    return [...out, ...byKey.values()].sort((a, b) => a.record.seq - b.record.seq);
  }

  /** Картина доверия: журналы аккредиторов и верификаторов, которых они аккредитовали. */
  async trustView(): Promise<TrustView> {
    if (!this.live || this.connecting) { try { await this.connectTrust(); } catch { /* недоступны — проверим по запросу ниже */ } }
    if (this.live) return this.live.view;
    const view = new TrustView(Object.keys(this.config.accreditors) as Did[]);
    const verifierUrls = new Map<Did, string>();
    for (const [did, url] of Object.entries(this.config.accreditors) as [Did, string][]) {
      const { records } = await fetchLog(this.channel(url), this.keys, did);
      view.ingest(records);
      for (const r of records) {
        const b = r.body as { verifier?: Did; url?: string };
        if (r.type === RT.accreditation && b.verifier && typeof b.url === 'string') verifierUrls.set(b.verifier, b.url);
      }
    }
    for (const [did, url] of verifierUrls) {
      try { view.ingest((await fetchLog(this.channel(url), this.keys, did)).records); }
      catch { /* верификатор недоступен — его отзывы неизвестны; паспорта проверятся по тому, что есть */ }
    }
    return view;
  }

  // ---------- живое доверие: подписка на журналы аккредиторов и верификаторов ----------

  private live: { view: TrustView; subs: Map<Did, LogSubscription>; heads: Map<Did, LogHead>; urls: Map<Did, string>; established: boolean } | null = null;
  /**
   * Связь с журналами доверия оборвалась: картина доверия устарела с момента at. Пока связь не восстановлена,
   * индексатор не выдаёт поиск и не открывает подписки на запрос — отзыв паспорта мог прийти в разрыв.
   * Подписка восстанавливается от известных голов журналов: продолжение проверяется по номерам записей (seq).
   */
  private trustGap: { view: TrustView; heads: Map<Did, LogHead>; urls: Map<Did, string>; reason: string; at: string } | null = null;
  private revokedListeners = new Set<(did: Did, reason: string) => void>();
  private trustLostListeners = new Set<(reason: string) => void>();
  private trustRestoredListeners = new Set<() => void>();

  /** Узнать, когда участник потерял паспорт (отзыв паспорта или аккредитации верификатора). */
  onRevoked(fn: (did: Did, reason: string) => void): () => void { this.revokedListeners.add(fn); return () => this.revokedListeners.delete(fn); }
  /** Явное событие: подписка на журналы доверия оборвалась (не молча). */
  onTrustLost(fn: (reason: string) => void): () => void { this.trustLostListeners.add(fn); return () => this.trustLostListeners.delete(fn); }
  /** Подписка на журналы доверия восстановлена без пропусков (от известных голов). */
  onTrustRestored(fn: () => void): () => void { this.trustRestoredListeners.add(fn); return () => this.trustRestoredListeners.delete(fn); }
  /** Почему картина доверия сейчас не живая (null — живая или не подключалась). */
  trustBroken(): string | null { return this.trustGap?.reason ?? null; }

  /**
   * Подключиться по WebSocket к журналам доверенных аккредиторов, а через записи
   * аккредитации — к журналам верификаторов. Отзывы приходят сразу, и участник
   * с отозванным паспортом в тот же момент пропадает из поиска. Никаких периодических проверок.
   * После обрыва — продолжение от известных голов: подписка проверяет, что новые записи идут сразу за ними.
   */
  async connectTrust(): Promise<void> {
    // уже подключаемся — дождаться того же подключения: иначе параллельный вызов получил бы ещё пустую картину доверия
    if (this.connecting) return this.connecting;
    if (this.live) return;
    const c = this.connecting = this.openTrust().finally(() => { if (this.connecting === c) this.connecting = null; });
    return c;
  }
  private connecting: Promise<void> | null = null;

  private async openTrust(): Promise<void> {
    const gap = this.trustGap;
    const view = gap?.view ?? new TrustView(Object.keys(this.config.accreditors) as Did[]);
    const heads = new Map(gap?.heads ?? []), urls = new Map(gap?.urls ?? []);
    const live = { view, subs: new Map<Did, LogSubscription>(), heads, urls, established: false };
    this.live = live;
    const lost = (reason: string) => {
      if (this.live !== live) return;
      this.live = null;
      for (const [d, s] of live.subs) { const h = s.head(); if (h) heads.set(d, h); s.close(); }
      // первое подключение не удалось — это не разрыв: живой картины ещё не было (поведение как без подписки)
      if (!live.established && !this.trustGap) return;
      // разрыв — явное событие: и для своих слушателей, и для подписчиков на запрос (их данные больше не проверены доверием)
      if (this.trustGap) return;                                     // разрыв уже объявлен, повторная попытка не удалась
      this.trustGap = { view, heads, urls, reason, at: new Date().toISOString() };
      for (const fn of this.trustLostListeners) { try { fn(reason); } catch { /* */ } }
      for (const close of [...this.queryWatchClosers]) close(`картина доверия индексатора прервана: ${reason}`);
    };
    const follow = async (did: Did, url: string): Promise<void> => {
      if (live.subs.has(did)) return;
      urls.set(did, url);
      const pending: Promise<void>[] = [];
      const anchor = heads.get(did);
      const sub = subscribeLog(url, this.keys, did, {
        ...(anchor ? { anchor } : {}),
        onRecords: records => {
          const h = sub.head(); if (h) heads.set(did, h);
          view.ingest(records);
          for (const r of records) {
            const b = r.body as { verifier?: Did; url?: string };
            if (r.type === RT.accreditation && b.verifier && typeof b.url === 'string' && view.isTrustRoot(r.author)) pending.push(follow(b.verifier, b.url).catch(() => {}));
          }
          this.revalidate();
        },
        onClose: () => lost(`связь с журналом ${did} оборвалась`),
        onError: e => lost(`журнал ${did}: ${e.message}`),
      });
      live.subs.set(did, sub);
      await sub.ready;
      await Promise.all(pending);
    };
    try {
      // аккредиторы из настроек и уже известные верификаторы (их аккредитации после обрыва заново не придут)
      const all = new Map<Did, string>([...urls, ...(Object.entries(this.config.accreditors) as [Did, string][])]);
      await Promise.all([...all].map(([d, u]) => follow(d, u)));
    } catch (e) { lost((e as Error).message); throw e; }
    if (this.live !== live) throw new AoxError('unavailable', `журналы доверия: ${this.trustGap?.reason ?? 'связь оборвалась'}`);
    live.established = true;
    if (gap) { this.trustGap = null; this.revalidate(); for (const fn of this.trustRestoredListeners) { try { fn(); } catch { /* */ } } }
  }

  /** Отключиться от журналов доверия (по своей воле: это не разрыв). */
  disconnectTrust(): void { const l = this.live; if (l) { this.live = null; for (const s of l.subs.values()) s.close(); } }

  /** Картина доверия прервана — сначала попробовать восстановить (по запросу, не по таймеру); не вышло — отказ. */
  private async requireTrust(): Promise<void> {
    if (!this.trustGap || !this.config.require_credential) return;
    try { await this.connectTrust(); }
    catch { throw new AoxError('unavailable', `картина доверия прервана с ${this.trustGap?.at}: ${this.trustGap?.reason}; выдача могла устареть`); }
  }

  /** Сверить паспорта участников с текущей картиной доверия. Вызывается на каждое новое событие доверия. */
  private revalidate(): void {
    const view = this.live?.view;
    if (!view || !this.config.require_credential) return;
    for (const p of this.participants()) {
      const c = p.credential;
      if (!c || c.revoked) continue;
      const reason = view.isCredentialRevoked(c.issuer, c.id) ? 'паспорт отозван'
        : !view.accreditationFor(c.issuer, c.kind, new Date(c.issued_at)) ? 'аккредитация верификатора отозвана' : null;
      if (!reason) continue;
      this.saveParticipant({ ...p, credential: { ...c, revoked: true } });
      this.unfollow(p.did);
      for (const fn of this.revokedListeners) fn(p.did, reason);
    }
  }

  /** Регистрация: проверить паспорт, запомнить участника, забрать его журнал. */
  async register(from: Did, body: unknown): Promise<Receipt> {
    const b = (body ?? {}) as { url?: unknown; credential?: unknown; disclosures?: unknown };
    let url: string;
    try { url = new URL(String(b.url)).toString(); } catch { throw new AoxError('bad_request', 'url: адрес узла'); }
    let claims: Record<string, Json> = {};
    let credential: Participant['credential'] = null;
    if (this.config.require_credential) {
      const r = verifyCredentialBundle({ credential: b.credential, disclosures: b.disclosures }, from, await this.trustView(), { audience: this.did });
      if (!r.ok) throw new AoxError('forbidden', `паспорт не принят: ${r.errors.join('; ')}`);
      const kinds = Array.isArray(this.config.require_credential) ? this.config.require_credential : [this.config.require_credential];
      if (!kinds.includes(r.credential.kind)) throw new AoxError('forbidden', `нужен паспорт вида ${kinds.join(' или ')}`);
      const missing = this.config.required_claims.filter(c => !(c in r.claims));
      if (missing.length) throw new AoxError('forbidden', `нужно раскрыть: ${missing.join(', ')}`);
      claims = r.claims;
      credential = { id: r.credential.id, issuer: r.credential.issuer, kind: r.credential.kind, issued_at: r.credential.issued_at, expires_at: r.credential.expires_at };
    }
    const prev = this.participant(from);
    if (this.fork(from)) throw new AoxError('chain_mismatch', 'развилка журнала участника доказана (02 §Развилка)');
    if (prev?.diverged) throw new AoxError('chain_mismatch', `история журнала участника разошлась: ${prev.diverged}`);
    this.saveParticipant({ did: from, url, claims, credential, head: prev?.head ?? null, registered_at: prev?.registered_at ?? new Date().toISOString(), synced_at: prev?.synced_at ?? null, last_receipt: prev?.last_receipt ?? null });
    return this.catchUp(from);
  }

  // ---------- приём записей участников ----------

  private follows = new Map<Did, LogSubscription>();
  private ingestQueue = new Map<Did, Promise<unknown>>();
  private receiptListeners = new Set<(r: Receipt) => void>();
  private copyListeners = new Set<(p: Participant, copies: StoredCopy[]) => void>();
  /** Новые принятые записи участника — в момент приёма (для подписок на запрос и правил индексатора). */
  onCopies(fn: (p: Participant, copies: StoredCopy[]) => void): () => void { this.copyListeners.add(fn); return () => this.copyListeners.delete(fn); }

  /**
   * Подписка на запрос: проверить запрос и присылать каждую новую запись под него — сразу после приёма, с учётом
   * правил показа (visible) и паспорта автора. Ни опроса, ни «новое с прошлого раза».
   */
  async watchQuery(q: SearchQuery, send: (body: Json) => void): Promise<() => void> {
    await this.requireTrust();
    const schema = (await this.schemas()).find(s => s.id === q.schema)?.body;
    if (!schema) throw new AoxError('not_found', 'у индексатора нет такой схемы');
    const errs = queryErrors(schema, q);
    if (errs.length) throw new AoxError('bad_request', errs.join('; '));
    const hash = qHash(q);
    return this.onCopies((p, copies) => {
      if (p.diverged || (p.credential && (p.credential.revoked || Date.parse(p.credential.expires_at) <= Date.now()))) return;
      const cur = this.current(p.did).filter(c => c.schema === q.schema && (!this.policy.visible || this.policy.visible(p, c)));
      const all = cur.map(c => c.record);
      const context = all.filter(r => r.type !== q.type);
      for (const c of copies) {
        if (!cur.some(x => x.id === c.id) || !matchRecord(schema, q, c.record)) continue;
        if (!inZone(q, hitDistance(schema, q, c.record, all))) continue;
        send({ query_hash: hash, record: c.record, context, author: { claims: p.claims, url: p.url, ...(p.mirrors?.length ? { mirrors: p.mirrors } : {}) } } as unknown as Json);
      }
    });
  }

  /** Квитанции в момент выдачи (после регистрации и после каждой новой порции записей участника). */
  onReceipt(fn: (r: Receipt) => void): () => void { this.receiptListeners.add(fn); return () => this.receiptListeners.delete(fn); }

  /** Проверить записи по схемам, сохранить принятые, выдать квитанцию. Записи уже проверены как цепочка. */
  private async ingest(did: Did, records: SignedRecord[], head: LogHead): Promise<Receipt> {
    const p = this.participant(did)!;
    const schemas = new Map((await this.schemas()).map(s => [s.id, s.body]));
    const accepted: RecordId[] = [];
    const rejected: { id: RecordId; errors: string[] }[] = [];
    const fresh: StoredCopy[] = [];
    const removed = this.removed();
    for (const r of records) {
      if (r.visibility !== 'public' || r.schema === null) continue;   // не для индексатора
      const id = recordId(r);
      if (removed[id]) { rejected.push({ id, errors: [`удалено по решению суда: ордер ${removed[id]}`] }); continue; }
      const schema = schemas.get(r.schema as RecordId);
      if (!schema) { rejected.push({ id, errors: ['схема не этого индексатора'] }); continue; }
      const errors = validateBySchema(schema, r.type, r.body);
      if (errors.length) { rejected.push({ id, errors }); continue; }
      const refused = this.policy.admit ? await this.policy.admit(p, r, this) : [];
      if (refused.length) { rejected.push({ id, errors: refused }); continue; }
      // пока шла проверка (await), запись могли удалить по ордеру: проверка и запись копии — в одном синхронном шаге,
      // без await между ними, иначе удалённая запись вернулась бы в выдачу (spec 03 §Удаление по решению суда)
      const gone = this.removed()[id];
      if (gone) { this.policy.settle?.(r, false); rejected.push({ id, errors: [`удалено по решению суда: ордер ${gone}`] }); continue; }
      const copy: StoredCopy = { record: r, id, schema: r.schema as RecordId, key: recordKey(schema, r.type, r.body) };
      try { appendFileSync(this.cPath(did), JSON.stringify(copy) + '\n'); }
      catch (e) { this.policy.settle?.(r, false); throw e; }
      this.policy.settle?.(r, true);
      accepted.push(id);
      fresh.push(copy);
    }
    const receipt = signReceipt(this.keys, { author: did, seq: head.seq, head: head.id, accepted, rejected, accepted_at: new Date().toISOString() });
    const m = mirrorsOf(records);
    const last = records.at(-1);
    this.saveParticipant({ ...p, ...(last ? { last_record: last } : {}), head, synced_at: new Date().toISOString(), last_receipt: receipt, ...(m.length ? { mirrors: m } : {}) });
    for (const fn of this.receiptListeners) { try { fn(receipt); } catch { /* */ } }
    if (fresh.length) for (const fn of this.copyListeners) { try { fn(this.participant(did)!, fresh); } catch { /* */ } }
    return receipt;
  }

  /**
   * Подписаться на журнал участника: новые записи (обновления каталога и т. п.) приходят
   * сразу, индексатор принимает их и выдаёт квитанцию. Подмена истории — подписка
   * закрывается, участник помечается как расходящийся.
   */
  async follow(did: Did, skip?: string): Promise<void> {
    if (this.follows.has(did)) return;
    const p = this.participant(did);
    if (!p || p.credential?.revoked || p.diverged) return;
    // источники по порядку: сам автор, затем его зеркала (spec 13): автор не на связи — журнал идёт из зеркала
    const sources = [{ key: 'author', url: p.url, mirror: null as StorageRef | null }, ...(p.mirrors ?? []).map(m => ({ key: m.did, url: m.url, mirror: m }))];
    for (const src of sources.filter(s => s.key !== skip)) {
      // продолжить от самой свежей известной головы: своей подписки или принятой при регистрации (catchUp)
      const h1 = this.heads.get(did) ?? null, h2 = this.participant(did)?.head ?? null;
      const anchor = (h1 && (!h2 || h1.seq >= h2.seq) ? h1 : h2) ?? undefined;
      let established = false;
      const onRecords = (recs: SignedRecord[]) => {
        this.heads.set(did, sub.head() ?? anchor ?? null);
        if (!recs.length) return;
        const head = { author: did, seq: recs.at(-1)!.seq, id: recordId(recs.at(-1)!) };
        const prev = this.ingestQueue.get(did) ?? Promise.resolve();
        this.ingestQueue.set(did, prev.then(() => this.ingest(did, recs, head)).catch(() => {}));
      };
      // соединение оборвалось после установки — сразу к следующему источнику (по событию обрыва, не по таймеру)
      const lost = () => { if (this.follows.get(did) !== sub) return; this.follows.delete(did); if (established && !this.closing.has(sub)) void this.follow(did, src.key); };
      const sub: LogSubscription = src.mirror
        ? subscribeMirroredLog(src.url, this.keys, src.mirror.did, did, { ...(anchor ? { anchor } : {}), onRecords, onClose: lost,
          // зеркало отдало не то — виновато зеркало, а не автор: к следующему источнику
          onError: () => { this.closing.add(sub); sub.close(); if (this.follows.get(did) === sub) { this.follows.delete(did); if (established) void this.follow(did, src.key); } } })
        : subscribeLog(src.url, this.keys, did, { ...(anchor ? { anchor } : {}), onRecords, onClose: lost,
          onError: e => { const cur = this.participant(did); if (cur) this.saveParticipant({ ...cur, diverged: e.message }); this.unfollow(did); void this.proveFork(did).catch(() => {}); } });
      this.follows.set(did, sub);
      try { await sub.ready; established = true; this.followSource.set(did, src.key); for (const fn of this.sourceListeners) { try { fn(did, src.key); } catch { /* */ } } return; }
      catch { if (this.follows.get(did) === sub) this.follows.delete(did); this.closing.add(sub); sub.close(); }
    }
  }
  /** Голова журнала у текущей подписки — с неё продолжает следующий источник. */
  private heads = new Map<Did, LogHead | null>();
  /** Подписки, закрытые нами (их обрыв не повод искать другой источник). */
  private closing = new WeakSet<object>();

  unfollow(did: Did): void { const s = this.follows.get(did); if (s) { this.closing.add(s); s.close(); } this.follows.delete(did); }
  /** Откуда сейчас идёт журнал участника: 'author', did зеркала или null. */
  followingFrom(did: Did): string | null { return this.followSource.get(did) ?? null; }
  private followSource = new Map<Did, string>();
  private sourceListeners = new Set<(did: Did, source: string) => void>();
  /** Узнать, откуда пошёл журнал участника после (пере)подключения: 'author' или did зеркала. */
  onSource(fn: (did: Did, source: string) => void): () => void { this.sourceListeners.add(fn); return () => this.sourceListeners.delete(fn); }

  /** Подписаться на всех действующих участников (например, при запуске службы). */
  async followAll(): Promise<void> { await Promise.all(this.participants().map(p => this.follow(p.did))); }
  stopFollowing(): void { for (const d of [...this.follows.keys()]) this.unfollow(d); }

  /** Догнать журнал участника от известной головы (при регистрации) и подписаться на продолжение. */
  private async catchUp(did: Did): Promise<Receipt> {
    const p = this.participant(did)!;
    this.unfollow(did);
    let fetched: { records: SignedRecord[]; head: LogHead | null };
    try { fetched = await fetchLog(this.channel(p.url), this.keys, did, p.head ?? undefined); }
    catch (e) {
      this.saveParticipant({ ...p, diverged: (e as Error).message });
      await this.proveFork(did).catch(() => null);
      throw new AoxError('chain_mismatch', (e as Error).message);
    }
    const head = fetched.head;
    if (!head) throw new AoxError('bad_request', 'журнал участника пуст');
    const receipt = await this.ingest(did, fetched.records, head);
    this.heads.set(did, head);
    await this.follow(did);
    return receipt;
  }

  // ---------- развилка (02 §Развилка) ----------

  private forkPath(did: Did) { return join(Indexer.paths(this.dir).forks, `${fileOf(did)}.json`); }
  /** Доказательство развилки журнала автора, если оно есть. */
  fork(did: Did): ForkProof | null { const p = this.forkPath(did); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ForkProof : null; }

  /**
   * Принять доказательство развилки (своё или присланное кем угодно): автор больше не выдаётся,
   * вместо его записей в поиске — доказательство; повторная регистрация — отказ.
   */
  acceptFork(x: unknown): ForkProof {
    const f = asForkProof(x);
    if (!f) throw new AoxError('bad_request', 'это не доказательство развилки: нужны две разные подписанные записи автора с одним seq');
    if (!this.fork(f.author)) writeFileSync(this.forkPath(f.author), JSON.stringify(f) + '\n');
    const p = this.participant(f.author);
    if (p) { this.saveParticipant({ ...p, diverged: `развилка журнала на seq ${f.seq}` }); this.unfollow(f.author); }
    return f;
  }

  /** История разошлась — найти доказательство: записи, что индексатор уже видел, против полного журнала автора сейчас. */
  private async proveFork(did: Did): Promise<ForkProof | null> {
    const p = this.participant(did);
    if (!p || this.fork(did)) return this.fork(did);
    const known = [...this.copies(did).map(c => c.record), ...(p.last_record ? [p.last_record] : [])];
    if (!known.length) return null;
    const now = await fetchLog(this.channel(p.url), this.keys, did);
    const f = findFork(known, now.records);
    return f ? this.acceptFork(f) : null;
  }

  // ---------- отзывы ----------

  /** Принять копию отзыва: подпись автора, справка доверенного леджера, автор — сторона сделки. */
  private reviewListeners = new Map<Did, Set<(r: SignedRecord) => void>>();
  async acceptReview(from: Did, record: unknown): Promise<{ accepted: true }> {
    // скрытый отзыв (spec 07 §Скрытый отзыв): вместо справки о сделке — доказательство билета, проверка по сети
    const v = (record as SignedRecord | null)?.type === RT_REVIEW_HIDDEN ? await verifyHiddenReview(record, this.config.chains ?? []) : verifyReview(record, this.config.chains ?? []);
    if (!v.ok) throw new AoxError('bad_request', v.errors.join('; '));
    if (v.review.author !== from) throw new AoxError('forbidden', 'копию отзыва присылает его автор');
    if (this.removed()[recordId(v.review)]) throw new AoxError('forbidden', 'отзыв удалён по решению суда');
    const p = join(Indexer.paths(this.dir).reviews, `${fileOf(v.body.subject)}.jsonl`);
    if (existsSync(p) && readFileSync(p, 'utf8').includes(v.review.sig)) return { accepted: true };
    appendFileSync(p, JSON.stringify(v.review) + '\n');
    for (const fn of this.reviewListeners.get(v.body.subject) ?? []) { try { fn(v.review); } catch { /* */ } }
    return { accepted: true };
  }

  reviews(subject: Did): SignedRecord[] {
    const p = join(Indexer.paths(this.dir).reviews, `${fileOf(subject)}.jsonl`);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord) : [];
  }

  // ---------- удаление по решению суда (spec 03, ADR 0062) ----------

  /** Удалённые записи: id записи → id ордера. */
  removed(): Record<RecordId, string> { const f = Indexer.paths(this.dir).removed; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }

  /**
   * Исполнить ордер суда: ордер подписан доверенным судом, назначен этому индексатору, не истёк, называет записи автора.
   * Копии записей стираются и больше не принимаются: их нет ни в поиске, ни в подписках на запрос, ни среди отзывов.
   * Исполнение — запись в своём журнале: по какому ордеру и что удалено.
   */
  async remove(raw: unknown): Promise<SignedRecord> {
    const v = verifyWarrant(raw);
    if (!v.ok) throw new AoxError('bad_request', v.errors.join('; '));
    const w = v.warrant, sc = w.scope.remove;
    if (!(this.config.courts ?? []).includes(w.issuer)) throw new AoxError('forbidden', 'ордер выдал не суд, которому доверяет индексатор');
    if (w.to !== this.did || !sc) throw new AoxError('forbidden', 'ордер не на удаление у этого индексатора');
    if (!sc.records?.length || !sc.author) throw new AoxError('bad_request', 'индексатор держит только записи: нужны records и author');
    const rm = this.removed();
    for (const id of sc.records) rm[id as RecordId] = v.id;
    writeFileSync(Indexer.paths(this.dir).removed, JSON.stringify(rm, null, 2) + '\n');
    const f = this.cPath(sc.author);
    if (existsSync(f)) { const keep = this.copies(sc.author).filter(c => !rm[c.id]); writeFileSync(f, keep.map(c => JSON.stringify(c)).join('\n') + (keep.length ? '\n' : '')); }
    const p = this.participant(sc.author);
    if (p?.last_record && rm[recordId(p.last_record)]) { const { last_record: _, ...rest } = p; this.saveParticipant(rest); }
    // отзыв подписан ключом роли: автор в ордере — этот ключ
    const rd = Indexer.paths(this.dir).reviews;
    for (const name of readdirSync(rd).filter(n => n.endsWith('.jsonl'))) {
      const all = readFileSync(join(rd, name), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord);
      const keep = all.filter(r => !(r.author === sc.author && rm[recordId(r)]));
      if (keep.length !== all.length) writeFileSync(join(rd, name), keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''));
    }
    return this.log.append({ type: RT_INDEXER_REMOVED, body: { warrant: w, records: sc.records, author: sc.author, at: new Date().toISOString() } as unknown as Json });
  }

  // ---------- поиск ----------

  /**
   * Поиск по копиям. Возвращает **все** совпадения по фильтру (постранично) и
   * записи-контекст авторов. Порядок — по sort запроса (без него — по расстоянию при near), затем по id и варианту;
   * ключ порядка каждой строки агент пересчитает сам (spec: 03 §Порядок выдачи).
   */
  async search(full: PagedQuery): Promise<SearchResultsBody> {
    await this.requireTrust();
    // after — курсор: последняя строка прежней страницы (spec 03 §Порядок выдачи). Он входит в запрос, а значит и в
    // query_hash подписанного ответа: индексатор обязуется, что на странице — все строки строго после курсора.
    const { after, ...q } = (full ?? {}) as PagedQuery;
    if (after !== undefined && !isCursor(after)) throw new AoxError('bad_request', 'after: { key, id, variants } — последняя строка прежней страницы');
    const schemas = new Map((await this.schemas()).map(s => [s.id, s.body]));
    const schema = schemas.get(q.schema);
    if (!schema) throw new AoxError('not_found', 'у индексатора нет такой схемы');
    const errs = queryErrors(schema, q);
    if (errs.length) throw new AoxError('bad_request', errs.join('; '));

    const found: SearchItem[] = [];
    const context = new Map<Did, SignedRecord[]>();
    const forks: ForkProof[] = [];
    for (const p of this.participants()) {
      // раздвоенный журнал: если записи автора подошли бы — вместо них доказательство развилки
      const forked = this.fork(p.did);
      if (forked) { if (this.current(p.did).some(c => c.schema === q.schema && c.record.type === q.type && matchRecord(schema, q, c.record))) forks.push(forked); continue; }
      if (p.diverged || (p.credential && (p.credential.revoked || Date.parse(p.credential.expires_at) <= Date.now()))) continue;   // отозванный или просроченный паспорт, разошедшаяся история — не показываем
      const cur = this.current(p.did).filter(c => c.schema === q.schema && (!this.policy.visible || this.policy.visible(p, c)));
      const ctx = cur.filter(c => c.record.type !== q.type).map(c => c.record);
      const all = cur.map(c => c.record);
      const byAuthor = authorDistance(schema, q, all);
      if (q.near && q.near.on !== 'record' && !inZone(q, byAuthor)) continue;
      for (const c of cur) {
        if (c.record.type !== q.type) continue;
        const m = matchRecord(schema, q, c.record);
        if (!m) continue;
        // расстояние — по тем же записям, что увидит агент: сама запись и контекст автора (spec 03 §Проверка агентом)
        const dist = q.near ? hitDistance(schema, q, c.record, [c.record, ...ctx]) : null;
        if (!inZone(q, dist)) continue;
        context.set(p.did, ctx);
        const rows = q.group === 'variant' && m.variants.length ? m.variants.map(v => [v]) : [m.variants];
        for (const variants of rows) found.push({ id: c.id, author: p.did, variants, distance_m: dist, key: hitSortKey(schema, q, c.record, variants, dist) });
      }
    }
    found.sort((a, b) => compareHits(q, a, b));
    const offset = q.offset ?? 0, limit = q.limit ?? SEARCH_LIMIT_DEFAULT;
    const rest = after ? found.filter(x => compareHits(q, after, x) < 0) : found;
    const page = rest.slice(offset, offset + limit);
    const authorsInPage = [...new Set(page.map(x => x.author))];
    const authors: Record<string, { claims: Record<string, Json>; credential_expires_at: string | null; url: string | null }> = {};
    for (const d of authorsInPage) { const p = this.participant(d)!; authors[d] = { claims: p.claims, credential_expires_at: p.credential?.expires_at ?? null, url: p.url, ...(p.mirrors?.length ? { mirrors: p.mirrors } : {}) }; }
    const records = new Map<RecordId, SignedRecord>();
    for (const it of page) {
      const c = this.current(it.author).find(x => x.id === it.id);
      if (c) records.set(c.id, c.record);
    }
    for (const d of authorsInPage) for (const r of context.get(d) ?? []) records.set(recordId(r), r);
    const response = signSearchResponse(this.keys, {
      query_hash: queryHash(full), at: new Date().toISOString(), total: found.length, offset,
      items: page, next_offset: offset + limit < rest.length ? offset + limit : null, authors,
    });
    return { response, records: [...records.values()], ...(forks.length ? { forks } : {}) };
  }

  // ---------- сообщения ----------

  /** Открытые подписки на запрос: закрыть явным событием (например, при разрыве картины доверия). */
  private queryWatchClosers = new Set<(reason: string) => void>();

  /** Поток indexer.watch: участник получает свои квитанции в момент выдачи. */
  streams(): Record<string, StreamHandler> {
    return {
      // подписка на запрос — тот же доступ и тот же расход, что у разового поиска (spec 03 §Подписка на поиск):
      // открытие — один поиск; живёт до конца пропуска; конец потока — явное событие indexer.query.closed с числом
      // отправленных совпадений (sent), чтобы подписчик видел и обрыв, и пропуск событий (у каждого совпадения — n)
      [MT_INDEXER_QUERY_WATCH]: (env, send) => {
        let grant: { until: number } | null;
        try { grant = this.gate(env.from); }
        catch (e) { const x = e as AoxError; send('aox.error', { code: x.code ?? 'payment_required', message: x.detail ?? x.message }); return; }
        const q = env.body as unknown as SearchQuery;
        let off: (() => void) | null = null, closed = false, n = 0, timer: (() => void) | null = null;
        const stop = () => { closed = true; off?.(); off = null; timer?.(); this.queryWatchClosers.delete(close); };
        const close = (reason: string) => { if (closed) return; stop(); send(MT_INDEXER_QUERY_CLOSED, { query_hash: qHash(q), reason, sent: n }); };
        this.watchQuery(q, b => { if (!closed) send(MT_INDEXER_QUERY_MATCH, { ...(b as Record<string, Json>), n: ++n }); })
          .then(f => {
            if (closed) { f(); return; }
            off = f;
            this.queryWatchClosers.add(close);
            send(MT_INDEXER_QUERY_WATCHING, { query_hash: qHash(q), ...(grant ? { until: new Date(grant.until).toISOString() } : {}) });
            // конец оплаченного срока — разовый триггер ровно в момент окончания, не опрос
            if (grant) timer = atDeadline(grant.until, () => close('срок пропуска истёк — нужна новая подписка на поиск'));
          }, e => { closed = true; const x = e as AoxError; send('aox.error', { code: x.code ?? 'bad_request', message: x.detail ?? x.message }); });
        return stop;
      },
      // отзывы об участнике: прошлые сразу, новые — в момент приёма (spec 07)
      [MT_INDEXER_REVIEWS_WATCH]: (env, send) => {
        const subject = (env.body as { subject?: unknown } | null)?.subject;
        if (!isDid(subject)) { send('aox.error', { code: 'bad_request', message: '{ subject }' }); return; }
        send(MT_INDEXER_REVIEWS_PUSH, { subject, reviews: this.reviews(subject) as unknown as Json });
        const fn = (r: SignedRecord) => send(MT_INDEXER_REVIEWS_PUSH, { subject, reviews: [r] as unknown as Json });
        let set = this.reviewListeners.get(subject); if (!set) this.reviewListeners.set(subject, set = new Set());
        set.add(fn);
        return () => { set!.delete(fn); };
      },
      [MT_INDEXER_WATCH]: (env, send) => {
        const p = this.participant(env.from);
        if (!p) throw new Error('участник не зарегистрирован');
        send(MT_INDEXER_RECEIPT, (p.last_receipt ?? null) as unknown as Json);
        return this.onReceipt(r => { if (r.author === env.from) send(MT_INDEXER_RECEIPT, r as unknown as Json); });
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    const receipt = (env: Envelope, r: Receipt) => replyTo(this.keys, env, { type: MT_INDEXER_RECEIPT, body: r as unknown as Json });
    return {
      [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env),
      [MT_INDEXER_SCHEMAS]: async env => replyTo(this.keys, env, { type: MT_INDEXER_SCHEMA_LIST, body: { schemas: (await this.schemas()).map(s => s.record) as unknown as Json } }),
      [MT_INDEXER_REGISTER]: async env => receipt(env, await this.register(env.from, env.body)),
      [MT_INDEXER_REVIEW]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REVIEW_LIST, body: await this.acceptReview(env.from, (env.body as { record?: unknown } | null)?.record) as unknown as Json }),
      [MT_INDEXER_REVIEWS]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REVIEW_LIST, body: { reviews: this.reviews(String((env.body as { subject?: unknown } | null)?.subject) as Did) as unknown as Json } }),
      [MT_INDEXER_REMOVE]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REMOVED, body: { record: await this.remove((env.body as { warrant?: unknown } | null)?.warrant) as unknown as Json } }),
      [MT_INDEXER_FORK]: async env => { const f = this.acceptFork(env.body); return replyTo(this.keys, env, { type: MT_INDEXER_FORK_ACCEPTED, body: { author: f.author, seq: f.seq } }); },
      [MT_INDEXER_SEARCH]: async env => { this.gate(env.from); return replyTo(this.keys, env, { type: MT_INDEXER_RESULTS, body: (await this.search(env.body as unknown as SearchQuery)) as unknown as Json }); },
    };
  }
}

/** Разовый триггер в момент deadline (мс). Длинный срок — по частям: setTimeout не держит больше ~24,8 сут. */
function atDeadline(deadline: number, fn: () => void): () => void {
  const MAX = 2_147_483_647;
  let t: ReturnType<typeof setTimeout>;
  const arm = () => { const d = deadline - Date.now(); t = d > MAX ? setTimeout(arm, MAX) : setTimeout(fn, Math.max(0, d)); };
  arm();
  return () => clearTimeout(t);
}

export { isDid };
