// Хранилище (spec 13, ADR 0032): файлы по отпечатку и зеркала журналов участников.
// Файл отдаётся простым HTTP с вечным кэшем — его может раздавать любой CDN: подлинность проверяет получатель.
// Зеркало журнала держит подписку на журнал автора (по событию, без опроса) и отдаёт журнал за него, когда автор
// не на связи или когда читателей слишком много. Закрытые записи зеркало получает заглушками — их содержимого не видит.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, serveParticipant, replyTo, AccordError, subscribeLog, verifyChain, toB64u, isDid,
  blobId, signStorageReceipt, isSealedCopy, isRedacted, MT_STORAGE_SEALED, MT_STORAGE_SEALED_STORED, MAX_SEALED_PER_MESSAGE, MT_STORAGE_MIRROR, MT_STORAGE_MIRRORING, MT_STORAGE_LOG_GET, MT_STORAGE_LOG_RECORDS, MT_STORAGE_LOG_SUBSCRIBE, MT_STORAGE_LOG_PUSH, MT_STORAGE_LOG_CLOSED,
  MT_STORAGE_PUT, MT_STORAGE_UPLOAD, MT_STORAGE_RELEASE, MT_STORAGE_RELEASED, BLOB_PATH, MAX_BLOB_BYTES, chunkRoot, provePossession, MT_STORAGE_POSSESSION_SUBSCRIBE, MT_STORAGE_POSSESSION_PUSH,
  type Beacon, type PossessionProof, Log, FileLogStorage, verifyWarrant, recordId, handleLogGet, MT_LOG_GET, MT_STORAGE_REMOVE, MT_STORAGE_REMOVED, RT_STORAGE_REMOVED, REMOVED_STATUS,
  type SignedRecord, type RedactedRecord,
  type KeyPair, type Did, type Json, type HashId, type LogHead, type LogSubscription, type MessageHandler, type StreamHandler, type SealedCopy,
} from 'accord-core';

export interface StorageConfig {
  /** Кто может загружать файлы и заводить зеркала: список did (по договору хранения) или любой. */
  owners: Did[] | 'any';
  /** Срок хранения по умолчанию, мс (в квитанции). */
  term_ms: number;
  /** Сколько байт можно хранить одному владельцу. */
  quota_bytes: number;
  /** Чьи ордера на удаление исполнять (суды юрисдикции хранилища, spec 13 §Удаление по решению суда). */
  courts: Did[];
}
/** Удалённое по ордерам: отпечаток файла или id записи → id ордера. */
interface Removed { blobs: Record<string, string>; records: Record<string, string> }
interface MirrorState { url: string; owner: Did; head: LogHead | null; until: string }
/**
 * Хранение файла одним владельцем (spec 13 §Квитанция хранилища): срок, квота и сроки доказательств — у пары
 * (владелец, файл), а не у файла. Один файл по отпечатку могут хранить несколько владельцев; байты лежат один раз
 * и стираются, только когда не осталось ни одного действующего хранения.
 */
interface Holding { size: number; root: HashId; until: string; checks?: string[] }
/** Отпечаток файла → владелец → его хранение. */
type Holdings = Record<string, Record<string, Holding>>;
const holdingKey = (owner: Did, blob: string) => `${owner}|${blob}`;
/** setTimeout держит не больше ~24,8 суток: дальний срок — перевзвод в тот же момент, не опрос. */
const MAX_DELAY = 2 ** 31 - 1;

export class Storage {
  private subs = new Map<Did, LogSubscription>();
  private readers = new Map<Did, Set<(entries: unknown[], head: LogHead | null, sealed?: SealedCopy[]) => void>>();
  /** Подписчики зеркала: при конце зеркала каждому — последнее событие storage.log.closed. */
  private mirrorClosers = new Map<Did, Set<(reason: string) => void>>();
  private mirrorExpiries = new Map<Did, ReturnType<typeof setTimeout>>();
  /** Свой журнал хранилища: записи об удалении по ордерам (видны всем). */
  private logP: Promise<Log>;
  private appendFns = new Set<(r: SignedRecord) => void>();
  private constructor(readonly dir: string, readonly keys: KeyPair, private cfg: StorageConfig) {
    this.logP = Log.open(keys, new FileLogStorage(join(dir, 'log.jsonl')));
    void this.logP.then(l => l.onAppend(r => { for (const fn of this.appendFns) fn(r); })).catch(() => {});
  }
  log(): Promise<Log> { return this.logP; }
  get did() { return this.keys.did; }

  static paths(dir: string) { return { keys: join(dir, 'keys.json'), config: join(dir, 'config.json'), blobs: join(dir, 'blobs'), mirrors: join(dir, 'mirrors'), sealed: join(dir, 'sealed'), state: join(dir, 'mirrors.json'), usage: join(dir, 'usage.json'), removed: join(dir, 'removed.json'), holdings: join(dir, 'holdings.json') }; }
  static init(dir: string, cfg: Partial<StorageConfig> = {}): Storage {
    const p = Storage.paths(dir);
    mkdirSync(dir, { recursive: true });
    const keys = existsSync(p.keys) ? loadKeyFile(p.keys) : createKeyFile(p.keys);
    const full: StorageConfig = { owners: 'any', term_ms: 30 * 86_400_000, quota_bytes: 1 << 30, courts: [], ...cfg };
    writeFileSync(p.config, JSON.stringify(full, null, 2) + '\n');
    mkdirSync(p.blobs, { recursive: true }); mkdirSync(p.mirrors, { recursive: true }); mkdirSync(p.sealed, { recursive: true });
    return new Storage(dir, keys, full);
  }
  static open(dir: string): Storage {
    const p = Storage.paths(dir);
    return new Storage(dir, loadKeyFile(p.keys), { courts: [], ...JSON.parse(readFileSync(p.config, 'utf8')) } as StorageConfig);
  }

  private allowed(did: Did) { return this.cfg.owners === 'any' || this.cfg.owners.includes(did); }
  private until() { return new Date(Date.now() + this.cfg.term_ms).toISOString(); }
  private usage(): Record<string, number> { const f = Storage.paths(this.dir).usage; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  private saveUsage(u: Record<string, number>) { writeFileSync(Storage.paths(this.dir).usage, JSON.stringify(u)); }

  // ---------- удаление по решению суда (spec 13) ----------
  removed(): Removed { const f = Storage.paths(this.dir).removed; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Removed : { blobs: {}, records: {} }; }
  private gone(blob: string): Response { return Response.json({ error: 'удалено по решению суда', warrant: this.removed().blobs[blob] }, { status: REMOVED_STATUS }); }
  /** Запись автора, удалённая по ордеру, — заглушкой на своём месте: цепочка сходится, содержимого нет. */
  private stubIfRemoved(e: unknown, rm: Removed): unknown {
    if (isRedacted(e)) return e;
    const r = e as SignedRecord, id = recordId(r);
    return rm.records[id] ? ({ v: 0, redacted: true, author: r.author, seq: r.seq, prev: r.prev, id } satisfies RedactedRecord) : e;
  }
  /**
   * Исполнить ордер суда: ордер подписан доверенным судом, назначен этому хранилищу, не истёк. Файлы стираются и больше
   * не принимаются и не отдаются (451); записи журнала в зеркале заменяются заглушками, их запечатанные копии стираются.
   * Исполнение — запись в своём журнале: по какому ордеру и что удалено.
   */
  async remove(raw: unknown): Promise<SignedRecord> {
    const v = verifyWarrant(raw);
    if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
    const w = v.warrant, rmScope = w.scope.remove;
    if (!this.cfg.courts.includes(w.issuer)) throw new AccordError('forbidden', 'ордер выдал не суд, которому доверяет хранилище');
    if (w.to !== this.did || !rmScope) throw new AccordError('forbidden', 'ордер не на удаление в этом хранилище');
    const rm = this.removed();
    for (const b of rmScope.blobs ?? []) {
      rm.blobs[b] = v.id;
      // ордер — про файл, а не про владельца: кончаются хранения всех владельцев, квота им возвращается
      for (const owner of Object.keys(this.holdings()[b] ?? {})) this.endHolding(owner as Did, b);
      const f = this.blobFile(b);
      if (existsSync(f)) rmSync(f);
    }
    for (const id of rmScope.records ?? []) rm.records[id] = v.id;
    writeFileSync(Storage.paths(this.dir).removed, JSON.stringify(rm, null, 2) + '\n');
    const author = rmScope.author;
    if (author && rmScope.records?.length) {
      const f = this.mirrorFile(author);
      if (existsSync(f)) writeFileSync(f, this.entries(author).map(e => JSON.stringify(this.stubIfRemoved(e, rm))).join('\n') + '\n');
      const sf = this.sealedFile(author);
      if (existsSync(sf)) { const keep = this.sealedCopies(author).filter(c => !rm.records[c.id]); writeFileSync(sf, keep.map(c => JSON.stringify(c)).join('\n') + (keep.length ? '\n' : '')); }
    }
    return (await this.logP).append({ type: RT_STORAGE_REMOVED, body: { warrant: w, blobs: rmScope.blobs ?? [], records: rmScope.records ?? [], ...(author ? { author } : {}), at: new Date().toISOString() } as unknown as Json });
  }

  // ---------- файлы ----------
  private blobFile(id: string) { return join(Storage.paths(this.dir).blobs, id.replace('sha256:', '')); }
  /** Ждущие загрузки: токен → владелец и подписанный им отпечаток (живут минуту). */
  private uploads = new Map<string, { owner: Did; blob: string; size: number; until: string; expires: number; checks?: string[] }>();

  // ---------- хранения: (владелец, файл) ----------
  /** Кто и до какого срока хранит файлы. */
  holdings(): Holdings { const f = Storage.paths(this.dir).holdings; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Holdings : {}; }
  private saveHoldings(h: Holdings) { writeFileSync(Storage.paths(this.dir).holdings, JSON.stringify(h)); }
  /** Хранение владельцем файла (или null, если его нет). */
  holding(owner: Did, blob: string): Holding | null { return this.holdings()[blob]?.[owner] ?? null; }
  private expiries = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Разовый триггер ровно на конец срока хранения владельца (не опрос): в этот момент кончается его хранение — и только
   * его. Сам файл стирается, лишь если других действующих хранений нет.
   */
  private armExpiry(owner: Did, blob: string) {
    const k = holdingKey(owner, blob), h = this.holding(owner, blob);
    clearTimeout(this.expiries.get(k)); this.expiries.delete(k);
    if (!h) return;
    const left = Date.parse(h.until) - Date.now();
    this.expiries.set(k, setTimeout(() => {
      this.expiries.delete(k);
      const cur = this.holding(owner, blob);
      if (!cur) return;
      if (Date.parse(cur.until) > Date.now()) this.armExpiry(owner, blob);   // продлено или дальний срок — новый триггер
      else this.endHolding(owner, blob);
    }, Math.max(0, Math.min(left, MAX_DELAY))));
  }
  /**
   * Кончить хранение владельца: его квота освобождается, его сроки доказательств снимаются. Файл стирается, только когда
   * не осталось ни одного хранения (чужие хранения того же отпечатка не затрагиваются).
   */
  private endHolding(owner: Did, blob: string): boolean {
    const all = this.holdings(), h = all[blob]?.[owner];
    const k = holdingKey(owner, blob);
    clearTimeout(this.expiries.get(k)); this.expiries.delete(k);
    clearTimeout(this.timers.get(k)); this.timers.delete(k);
    if (!h) return false;
    delete all[blob]![owner];
    const last = !Object.keys(all[blob]!).length;
    if (last) delete all[blob];
    this.saveHoldings(all);
    const used = this.usage();
    used[owner] = Math.max(0, (used[owner] ?? 0) - h.size);
    if (!used[owner]) delete used[owner];
    this.saveUsage(used);
    const f = this.blobFile(blob);
    if (last && existsSync(f)) rmSync(f);
    for (const fn of this.endListeners) { try { fn({ owner, blob, file_removed: last }); } catch { /* */ } }
    return true;
  }
  /**
   * Владелец досрочно отказывается от своего хранения файла (например, договор хранения закрыт). Отказаться можно только
   * от своего: хранения других владельцев того же файла остаются, файл — тоже.
   */
  release(owner: Did, blob: string): boolean { return this.endHolding(owner, blob); }
  private endListeners = new Set<(e: { owner: Did; blob: string; file_removed: boolean }) => void>();
  /** Хранение кончилось (срок, отказ владельца, ордер суда) — событие в тот же момент. */
  onHoldingEnd(fn: (e: { owner: Did; blob: string; file_removed: boolean }) => void): () => void { this.endListeners.add(fn); return () => { this.endListeners.delete(fn); }; }
  /** POST /blob/<отпечаток>?token=… — байты по токену из storage.upload; отпечаток и размер — те, что подписал владелец. */
  async put(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const id = url.pathname.slice(BLOB_PATH.length), token = url.searchParams.get('token') ?? '';
    const u = this.uploads.get(token);
    this.uploads.delete(token);
    if (!u || u.expires < Date.now() || u.blob !== id) return Response.json({ error: 'нет такой загрузки: сначала storage.put' }, { status: 403 });
    if (this.removed().blobs[id]) return this.gone(id);
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (blobId(bytes) !== id || bytes.length !== u.size) return Response.json({ error: 'отпечаток или размер не совпали с подписанным' }, { status: 400 });
    const all = this.holdings(), mine = all[id]?.[u.owner];
    // квота — у каждого владельца своя: тот же файл у второго владельца — тоже его байты (spec 13 §Файлы)
    if (!mine) {
      const used = this.usage();
      if ((used[u.owner] ?? 0) + bytes.length > this.cfg.quota_bytes) return Response.json({ error: 'квота владельца исчерпана' }, { status: 413 });
      used[u.owner] = (used[u.owner] ?? 0) + bytes.length;
      this.saveUsage(used);
    }
    const f = this.blobFile(id);
    if (!existsSync(f)) writeFileSync(f, bytes);
    const root = chunkRoot(bytes);
    // повторная загрузка тем же владельцем продлевает только его хранение; чужие сроки не трогаются
    const until = mine && Date.parse(mine.until) > Date.parse(u.until) ? mine.until : u.until;
    const checks = [...new Set([...(mine?.checks ?? []), ...(u.checks ?? [])])].sort();
    (all[id] ??= {})[u.owner] = { size: bytes.length, root: root as HashId, until, ...(checks.length ? { checks } : {}) };
    this.saveHoldings(all);
    this.armExpiry(u.owner, id);
    if (checks.length) this.arm(u.owner, id);
    return Response.json(signStorageReceipt(this.keys, { owner: u.owner, blob: id as HashId, size: bytes.length, root, ...(u.checks?.length ? { checks: u.checks } : {}), until, at: new Date().toISOString() }));
  }
  /** GET /blob/<отпечаток>: файл с вечным кэшем — содержимое по этому адресу не меняется никогда. */
  get(req: Request): Response {
    const id = new URL(req.url).pathname.slice(BLOB_PATH.length);
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) return new Response('bad id', { status: 400 });
    if (this.removed().blobs[id]) return this.gone(id);
    const f = this.blobFile(id);
    if (!existsSync(f)) return new Response('not found', { status: 404 });
    return new Response(readFileSync(f), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable', etag: `"${id}"` } });
  }

  // ---------- зеркала журналов ----------
  private state(): Record<string, MirrorState> { const f = Storage.paths(this.dir).state; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  private saveState(s: Record<string, MirrorState>) { writeFileSync(Storage.paths(this.dir).state, JSON.stringify(s, null, 2) + '\n'); }
  private mirrorFile(author: Did) { return join(Storage.paths(this.dir).mirrors, author.replace(/[^A-Za-z0-9]/g, '_') + '.jsonl'); }
  /** Цепочка журнала автора, как её получило зеркало: записи и заглушки закрытых записей. */
  entries(author: Did): unknown[] { const f = this.mirrorFile(author); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; }

  private sealedFile(author: Did) { mkdirSync(Storage.paths(this.dir).sealed, { recursive: true }); return join(Storage.paths(this.dir).sealed, author.replace(/[^A-Za-z0-9]/g, '_') + '.jsonl'); }
  /** Запечатанные копии закрытых записей автора: содержимого и адресатов зеркало не знает. */
  sealedCopies(author: Did, from = 0, to = Infinity): SealedCopy[] {
    const f = this.sealedFile(author);
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SealedCopy).filter(c => c.seq >= from && c.seq < to) : [];
  }

  /**
   * Принять копии от автора: только к его зеркалу, одна на место цепочки; если заглушка уже есть — id должен совпасть.
   * Квота — та же, что у файлов.
   */
  private storeSealed(author: Did, raw: unknown): number {
    if (!Array.isArray(raw) || raw.length > MAX_SEALED_PER_MESSAGE) throw new AccordError('bad_request', `copies: до ${MAX_SEALED_PER_MESSAGE} копий { seq, id, sealed }`);
    const have = new Set(this.sealedCopies(author).map(c => c.seq));
    const stubs = new Map(this.entries(author).map(e => [(e as { seq: number }).seq, e] as const));
    const fresh: SealedCopy[] = [];
    for (const c of raw) {
      if (!isSealedCopy(c)) throw new AccordError('bad_request', 'копия — { seq, id, sealed }');
      const e = stubs.get(c.seq);
      if (e && (!isRedacted(e) || e.id !== c.id)) throw new AccordError('bad_request', `на месте ${c.seq} другая запись`);
      if (have.has(c.seq)) continue;
      have.add(c.seq);
      fresh.push({ seq: c.seq, id: c.id, sealed: c.sealed });
    }
    if (!fresh.length) return 0;
    const lines = fresh.map(c => JSON.stringify(c)).join('\n') + '\n';
    const used = this.usage();
    if ((used[author] ?? 0) + lines.length > this.cfg.quota_bytes) throw new AccordError('forbidden', 'квота владельца исчерпана');
    appendFileSync(this.sealedFile(author), lines);
    used[author] = (used[author] ?? 0) + lines.length;
    writeFileSync(Storage.paths(this.dir).usage, JSON.stringify(used));
    const head = this.state()[author]?.head ?? null;
    for (const fn of this.readers.get(author) ?? []) fn([], head, fresh);
    return fresh.length;
  }

  /** Подписаться на журнал автора по его адресу: история от известной головы, дальше — по событию. */
  private follow(author: Did, url: string) {
    this.subs.get(author)?.close();
    const st = this.state()[author];
    const sub = subscribeLog(url, this.keys, author, {
      ...(st?.head ? { anchor: st.head } : {}),
      onRecords: () => {},
      onRaw: (entries, head) => {
        if (!entries.length) return;
        // удалённое по ордеру зеркало не берёт снова — только заглушку на своём месте
        const rm = this.removed();
        entries = entries.map(e => this.stubIfRemoved(e, rm));
        appendFileSync(this.mirrorFile(author), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        const s = this.state(); if (s[author]) { s[author]!.head = head; this.saveState(s); }
        for (const fn of this.readers.get(author) ?? []) fn(entries, head);
      },
      // автор ушёл со связи — зеркало отдаёт то, что есть; вернётся — снова попросит (storage.mirror)
      onClose: () => { if (this.subs.get(author) === sub) this.subs.delete(author); },
      onError: () => { if (this.subs.get(author) === sub) this.subs.delete(author); },
    });
    this.subs.set(author, sub);
    return sub.ready.catch(() => {});
  }
  /**
   * Разовый триггер ровно на конец срока зеркала (spec 13 §Зеркало журнала), не опрос: продлено — новый триггер, иначе
   * зеркало кончается.
   */
  private armMirror(author: Did) {
    clearTimeout(this.mirrorExpiries.get(author)); this.mirrorExpiries.delete(author);
    const m = this.state()[author];
    if (!m) return;
    const left = Date.parse(m.until) - Date.now();
    if (left <= 0) { this.endMirror(author, 'expired'); return; }
    this.mirrorExpiries.set(author, setTimeout(() => { this.mirrorExpiries.delete(author); this.armMirror(author); }, Math.min(left, MAX_DELAY)));
  }
  /**
   * Конец зеркала: хранилище больше не забирает журнал автора, стирает свою копию и запечатанные копии (квота — назад
   * автору), каждый подписчик получает последнее событие storage.log.closed. Дальше — not_found.
   */
  private endMirror(author: Did, reason: string): boolean {
    clearTimeout(this.mirrorExpiries.get(author)); this.mirrorExpiries.delete(author);
    const s = this.state();
    if (!s[author]) return false;
    this.subs.get(author)?.close(); this.subs.delete(author);
    delete s[author]; this.saveState(s);
    const sf = join(Storage.paths(this.dir).sealed, author.replace(/[^A-Za-z0-9]/g, '_') + '.jsonl');
    if (existsSync(sf)) {
      const used = this.usage();
      used[author] = Math.max(0, (used[author] ?? 0) - readFileSync(sf, 'utf8').length);
      if (!used[author]) delete used[author];
      this.saveUsage(used);
      rmSync(sf);
    }
    const f = this.mirrorFile(author);
    if (existsSync(f)) rmSync(f);
    this.readers.delete(author);
    for (const fn of this.mirrorClosers.get(author) ?? []) { try { fn(reason); } catch { /* */ } }
    this.mirrorClosers.delete(author);
    return true;
  }
  /** При запуске: истёкшие зеркала кончаются сразу, остальные — снова подписаться (авторы на связи отдадут новое). */
  async resume() {
    for (const [a, m] of Object.entries(this.state())) {
      this.armMirror(a as Did);
      if (this.state()[a]) await this.follow(a as Did, m.url);
    }
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // владелец: «хочу загрузить файл с таким отпечатком» — токен на одну загрузку
      [MT_STORAGE_PUT]: async env => {
        if (!this.allowed(env.from)) throw new AccordError('forbidden', 'нет договора хранения');
        const b = (env.body ?? {}) as { blob?: unknown; size?: unknown; checks?: unknown };
        const checks = b.checks === undefined ? undefined : Array.isArray(b.checks) && b.checks.length <= 1000 && b.checks.every(c => typeof c === 'string' && !Number.isNaN(Date.parse(c))) ? b.checks as string[] : null;
        if (checks === null) throw new AccordError('bad_request', 'checks: сроки доказательств хранения (до 1000 дат)');
        if (typeof b.blob !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(b.blob) || !Number.isSafeInteger(b.size) || (b.size as number) < 0 || (b.size as number) > MAX_BLOB_BYTES) throw new AccordError('bad_request', '{ blob, size ≤ 64 МБ, until }');
        if (this.removed().blobs[b.blob]) throw new AccordError('forbidden', 'файл удалён по решению суда');
        // срок хранения — тот, что попросил владелец, но не дальше срока по договору хранилища (term_ms)
        const asked = (env.body as { until?: unknown }).until;
        if (asked !== undefined && (typeof asked !== 'string' || Number.isNaN(Date.parse(asked)) || Date.parse(asked) <= Date.now())) throw new AccordError('bad_request', 'until: срок хранения — дата в будущем');
        const until = asked === undefined || Date.parse(asked) > Date.parse(this.until()) ? this.until() : new Date(Date.parse(asked)).toISOString();
        if (checks?.some(c => Date.parse(c) > Date.parse(until))) throw new AccordError('bad_request', 'checks: срок доказательства позже конца хранения');
        const token = toB64u(crypto.getRandomValues(new Uint8Array(18)));
        this.uploads.set(token, { owner: env.from, blob: b.blob, size: b.size as number, until, expires: Date.now() + 60_000, ...(checks ? { checks } : {}) });
        return replyTo(this.keys, env, { type: MT_STORAGE_UPLOAD, body: { token, path: BLOB_PATH + b.blob } });
      },
      // владелец: «моё хранение этого файла больше не нужно» — только своё; ответ — квитанция об окончании
      [MT_STORAGE_RELEASE]: async env => {
        const blob = (env.body as { blob?: unknown } | null)?.blob;
        if (typeof blob !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(blob)) throw new AccordError('bad_request', '{ blob }');
        const h = this.holding(env.from, blob);
        if (!h) throw new AccordError('not_found', 'у этого владельца нет хранения этого файла');
        // подписанный запрос владельца — доказательство в споре: сроки доказательств после отказа — не пропуск хранилища
        appendFileSync(join(this.dir, 'releases.jsonl'), JSON.stringify(env) + '\n');
        this.endHolding(env.from, blob);
        const at = new Date().toISOString();
        return replyTo(this.keys, env, { type: MT_STORAGE_RELEASED, body: signStorageReceipt(this.keys, { owner: env.from, blob: blob as HashId, size: h.size, root: h.root, until: at, at, released: true }) as unknown as Json });
      },
      // суд (или кто угодно с ордером суда): удалить файлы или записи — ответ: запись об исполнении в журнале хранилища
      [MT_STORAGE_REMOVE]: async env => replyTo(this.keys, env, { type: MT_STORAGE_REMOVED, body: { record: await this.remove((env.body as { warrant?: unknown } | null)?.warrant) as unknown as Json } }),
      // свой журнал: записи об удалениях
      [MT_LOG_GET]: async env => handleLogGet(this.keys, await this.logP, env),
      // автор: «держи зеркало моего журнала, забирай по этому адресу»
      [MT_STORAGE_MIRROR]: async env => {
        if (!this.allowed(env.from)) throw new AccordError('forbidden', 'нет договора хранения');
        const url = (env.body as { url?: unknown } | null)?.url;
        if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new AccordError('bad_request', 'url: адрес узла автора');
        // срок — запрошенный автором, но не дальше срока по договору хранилища; повторная просьба продлевает
        const asked = (env.body as { until?: unknown }).until;
        if (asked !== undefined && (typeof asked !== 'string' || Number.isNaN(Date.parse(asked)) || Date.parse(asked) <= Date.now())) throw new AccordError('bad_request', 'until: срок зеркала — дата в будущем');
        const until = asked === undefined || Date.parse(asked) > Date.parse(this.until()) ? this.until() : new Date(Date.parse(asked)).toISOString();
        const s = this.state();
        s[env.from] = { url, owner: env.from, head: s[env.from]?.head ?? null, until };
        this.saveState(s);
        this.armMirror(env.from);
        await this.follow(env.from, url);
        const head = this.state()[env.from]?.head ?? null;
        return replyTo(this.keys, env, { type: MT_STORAGE_MIRRORING, body: signStorageReceipt(this.keys, { owner: env.from, author: env.from, head, until: s[env.from]!.until, at: new Date().toISOString() }) as unknown as Json });
      },
      // автор: запечатанные копии своих закрытых записей — адресаты прочтут их, когда автор не на связи
      [MT_STORAGE_SEALED]: async env => {
        if (!this.state()[env.from]) throw new AccordError('forbidden', 'сначала storage.mirror: зеркала этого журнала здесь нет');
        const stored = this.storeSealed(env.from, (env.body as { copies?: unknown } | null)?.copies);
        return replyTo(this.keys, env, { type: MT_STORAGE_SEALED_STORED, body: { stored } });
      },
      // читатель: страница журнала автора из зеркала
      [MT_STORAGE_LOG_GET]: async env => {
        const b = (env.body ?? {}) as { author?: unknown; from_seq?: unknown; limit?: unknown };
        if (!isDid(b.author)) throw new AccordError('bad_request', 'author: did');
        const all = this.entries(b.author);
        if (!this.state()[b.author]) throw new AccordError('not_found', 'журнала этого автора здесь нет');
        const from = Number.isSafeInteger(b.from_seq) && (b.from_seq as number) >= 0 ? b.from_seq as number : 0;
        const limit = Math.min(Number.isSafeInteger(b.limit) && (b.limit as number) > 0 ? b.limit as number : 100, 200);
        const page = all.filter(e => { const s = (e as { seq: number }).seq; return s >= from && s < from + limit; });
        return replyTo(this.keys, env, { type: MT_STORAGE_LOG_RECORDS, body: { author: b.author, head: (this.state()[b.author]?.head ?? null) as unknown as Json, records: page as Json,
          sealed: this.sealedCopies(b.author, from, from + limit) as unknown as Json } });
      },
    };
  }

  streams(): Record<string, StreamHandler> {
    return {
      // доказательства хранения файла: прошлые сразу, новые — в момент, когда сделаны
      [MT_STORAGE_POSSESSION_SUBSCRIBE]: (env, send) => {
        // доказательства привязаны к хранению (владелец, файл): в каждом подписано поле owner; owner в запросе —
        // только доказательства этого владельца
        const b = (env.body ?? {}) as { blob?: unknown; owner?: unknown };
        const blob = b.blob, owner = isDid(b.owner) ? b.owner : undefined;
        const holders = typeof blob === 'string' ? Object.entries(this.holdings()[blob] ?? {}).filter(([o, h]) => h.checks?.length && (!owner || o === owner)) : [];
        if (typeof blob !== 'string' || (b.owner !== undefined && !owner) || !holders.length) { send('accord.error', { code: 'not_found', message: 'сроков доказательств для этого файла нет' }); return; }
        send(MT_STORAGE_POSSESSION_PUSH, { blob, proofs: this.proofs(blob, owner) as unknown as Json });
        const fn = (p: PossessionProof[]) => { const mine = owner ? p.filter(x => x.owner === owner) : p; if (mine.length) send(MT_STORAGE_POSSESSION_PUSH, { blob, proofs: mine as unknown as Json }); };
        let set = this.proofReaders.get(blob); if (!set) this.proofReaders.set(blob, set = new Set());
        set.add(fn);
        return () => { set!.delete(fn); };
      },
      // читатель: подписка на журнал автора через зеркало — новое приходит сразу, как его получило зеркало
      [MT_STORAGE_LOG_SUBSCRIBE]: (env, send) => {
        const b = (env.body ?? {}) as { author?: unknown; from_seq?: unknown };
        if (!isDid(b.author) || !this.state()[b.author]) { send('accord.error', { code: 'not_found', message: 'журнала этого автора здесь нет' }); return; }
        const author = b.author;
        const from = Number.isSafeInteger(b.from_seq) ? b.from_seq as number : 0;
        send(MT_STORAGE_LOG_PUSH, { author, records: this.entries(author).filter(e => (e as { seq: number }).seq >= from) as Json, head: (this.state()[author]?.head ?? null) as unknown as Json,
          sealed: this.sealedCopies(author, from) as unknown as Json });
        const fn = (entries: unknown[], head: LogHead | null, sealed?: SealedCopy[]) => send(MT_STORAGE_LOG_PUSH, { author, records: entries as Json, head: head as unknown as Json, ...(sealed ? { sealed: sealed as unknown as Json } : {}) });
        let set = this.readers.get(author); if (!set) this.readers.set(author, set = new Set());
        set.add(fn);
        const closer = (reason: string) => send(MT_STORAGE_LOG_CLOSED, { author, reason });
        let cs = this.mirrorClosers.get(author); if (!cs) this.mirrorClosers.set(author, cs = new Set());
        cs.add(closer);
        return () => { set!.delete(fn); cs!.delete(closer); };
      },
    };
  }

  // ---------- доказательства хранения (spec 13 §Доказательство хранения) ----------
  private beacon: ((at: number) => Promise<Beacon>) | null = null;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private proofReaders = new Map<string, Set<(p: PossessionProof[]) => void>>();
  private proofListeners = new Set<(p: PossessionProof) => void>();
  /** Доказательство сделано (например, сообщить фактом held в договор хранения). */
  onProof(fn: (p: PossessionProof) => void): () => void { this.proofListeners.add(fn); return () => this.proofListeners.delete(fn); }
  private proofsFile() { return join(this.dir, 'possession-proofs.jsonl'); }
  /** Доказательства по файлу — всех владельцев или одного (owner). */
  proofs(blob: string, owner?: Did): PossessionProof[] { return existsSync(this.proofsFile()) ? readFileSync(this.proofsFile(), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as PossessionProof).filter(p => p.blob === blob && (!owner || p.owner === owner)) : []; }
  /** Откуда брать маяк сети: id первого блока не раньше срока (ждёт такого блока). Подключить — и сроки встанут. */
  useBeacon(fn: (at: number) => Promise<Beacon>) {
    this.beacon = fn;
    for (const [blob, hs] of Object.entries(this.holdings())) for (const owner of Object.keys(hs)) this.arm(owner as Did, blob);
  }
  /**
   * Разовый триггер на ближайший срок из договора владельца (не опрос): к сроку — доказательство, затем следующий срок.
   * Сроки — у хранения (владелец, файл): у каждого владельца свои, чужие не сбивают.
   */
  private arm(owner: Did, blob: string) {
    const k = holdingKey(owner, blob), e = this.holding(owner, blob);
    if (!e?.checks?.length || !this.beacon) return;
    const done = new Set(this.proofs(blob, owner).map(p => p.check));
    const next = e.checks.filter(c => !done.has(c)).sort()[0];
    if (!next) return;
    clearTimeout(this.timers.get(k));
    const left = Date.parse(next) - Date.now();
    this.timers.set(k, setTimeout(() => { this.timers.delete(k); if (left > MAX_DELAY) this.arm(owner, blob); else void this.prove(owner, blob, next).finally(() => this.arm(owner, blob)); }, Math.max(0, Math.min(left, MAX_DELAY))));
  }
  private async prove(owner: Did, blob: string, check: string) {
    const e = this.holding(owner, blob), f = this.blobFile(blob);
    if (!e || !this.beacon || !existsSync(f)) return;           // файла нет — доказательства не будет: это и есть нарушение
    const beacon = await this.beacon(Date.parse(check));
    if (!this.holding(owner, blob)) return;                      // пока ждали маяк, хранение кончилось
    const p = provePossession(this.keys, { owner, blob: blob as HashId, bytes: new Uint8Array(readFileSync(f)), check, beacon });
    appendFileSync(this.proofsFile(), JSON.stringify(p) + '\n');
    for (const fn of this.proofReaders.get(blob) ?? []) fn([p]);
    for (const fn of this.proofListeners) { try { fn(p); } catch { /* */ } }
  }

  /** Проверка своей копии: цепочка каждого зеркала сходится. */
  verifyMirrors(): Record<string, boolean> { return Object.fromEntries(Object.keys(this.state()).map(a => [a, verifyChain(this.entries(a as Did)).ok])); }

  serve(o: { port: number; hostname?: string; extra?: Record<string, MessageHandler> }) {
    const log = { list: (a?: number, b?: number) => this.logP.then(l => l.list(a, b)), head: () => this.logP.then(l => l.head()),
      onAppend: (fn: (r: SignedRecord) => void) => { this.appendFns.add(fn); return () => { this.appendFns.delete(fn); }; } } as unknown as Log;
    const srv = serveParticipant({ keys: this.keys, handlers: { ...this.handlers(), ...(o.extra ?? {}) }, streams: this.streams(), log, port: o.port, ...(o.hostname ? { hostname: o.hostname } : {}),
      info: { role: 'storage', name: 'Хранилище Accord' },
      routes: { [BLOB_PATH + '*']: req => req.method === 'POST' ? this.put(req) : this.get(req) } });
    // сроки хранения — разовыми триггерами; истёкшие, пока служба была выключена, кончаются сразу
    for (const [blob, hs] of Object.entries(this.holdings())) for (const owner of Object.keys(hs)) this.armExpiry(owner as Did, blob);
    for (const a of Object.keys(this.state())) this.armMirror(a as Did);
    return { ...srv, stop: (force?: boolean) => { for (const s of this.subs.values()) s.close(); this.subs.clear(); for (const t of this.timers.values()) clearTimeout(t); this.timers.clear();
      for (const t of this.expiries.values()) clearTimeout(t); this.expiries.clear();
      for (const t of this.mirrorExpiries.values()) clearTimeout(t); this.mirrorExpiries.clear(); srv.stop(force); } };
  }
}

