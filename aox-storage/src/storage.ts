// Хранилище (spec 13, ADR 0032): файлы по отпечатку и зеркала журналов участников.
// Файл отдаётся простым HTTP с вечным кэшем — его может раздавать любой CDN: подлинность проверяет получатель.
// Зеркало журнала держит подписку на журнал автора (по событию, без опроса) и отдаёт журнал за него, когда автор
// не на связи или когда читателей слишком много. Закрытые записи зеркало получает заглушками — их содержимого не видит.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, serveParticipant, replyTo, AoxError, subscribeLog, verifyChain, toB64u, isDid,
  blobId, signStorageReceipt, isSealedCopy, isRedacted, MT_STORAGE_SEALED, MT_STORAGE_SEALED_STORED, MAX_SEALED_PER_MESSAGE, MT_STORAGE_MIRROR, MT_STORAGE_MIRRORING, MT_STORAGE_LOG_GET, MT_STORAGE_LOG_RECORDS, MT_STORAGE_LOG_SUBSCRIBE, MT_STORAGE_LOG_PUSH,
  MT_STORAGE_PUT, MT_STORAGE_UPLOAD, BLOB_PATH, MAX_BLOB_BYTES, chunkRoot, provePossession, MT_STORAGE_POSSESSION_SUBSCRIBE, MT_STORAGE_POSSESSION_PUSH,
  type Beacon, type PossessionProof,
  type KeyPair, type Did, type Json, type HashId, type LogHead, type LogSubscription, type MessageHandler, type StreamHandler, type SealedCopy,
} from 'aox-core';

export interface StorageConfig {
  /** Кто может загружать файлы и заводить зеркала: список did (по договору хранения) или любой. */
  owners: Did[] | 'any';
  /** Срок хранения по умолчанию, мс (в квитанции). */
  term_ms: number;
  /** Сколько байт можно хранить одному владельцу. */
  quota_bytes: number;
}
interface MirrorState { url: string; owner: Did; head: LogHead | null; until: string }

export class Storage {
  private subs = new Map<Did, LogSubscription>();
  private readers = new Map<Did, Set<(entries: unknown[], head: LogHead | null, sealed?: SealedCopy[]) => void>>();
  private constructor(readonly dir: string, readonly keys: KeyPair, private cfg: StorageConfig) {}
  get did() { return this.keys.did; }

  static paths(dir: string) { return { keys: join(dir, 'keys.json'), config: join(dir, 'config.json'), blobs: join(dir, 'blobs'), mirrors: join(dir, 'mirrors'), sealed: join(dir, 'sealed'), state: join(dir, 'mirrors.json'), usage: join(dir, 'usage.json') }; }
  static init(dir: string, cfg: Partial<StorageConfig> = {}): Storage {
    const p = Storage.paths(dir);
    mkdirSync(dir, { recursive: true });
    const keys = existsSync(p.keys) ? loadKeyFile(p.keys) : createKeyFile(p.keys);
    const full: StorageConfig = { owners: 'any', term_ms: 30 * 86_400_000, quota_bytes: 1 << 30, ...cfg };
    writeFileSync(p.config, JSON.stringify(full, null, 2) + '\n');
    mkdirSync(p.blobs, { recursive: true }); mkdirSync(p.mirrors, { recursive: true }); mkdirSync(p.sealed, { recursive: true });
    return new Storage(dir, keys, full);
  }
  static open(dir: string): Storage {
    const p = Storage.paths(dir);
    return new Storage(dir, loadKeyFile(p.keys), JSON.parse(readFileSync(p.config, 'utf8')) as StorageConfig);
  }

  private allowed(did: Did) { return this.cfg.owners === 'any' || this.cfg.owners.includes(did); }
  private until() { return new Date(Date.now() + this.cfg.term_ms).toISOString(); }
  private usage(): Record<string, number> { const f = Storage.paths(this.dir).usage; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }

  // ---------- файлы ----------
  private blobFile(id: string) { return join(Storage.paths(this.dir).blobs, id.replace('sha256:', '')); }
  /** Ждущие загрузки: токен → владелец и подписанный им отпечаток (живут минуту). */
  private uploads = new Map<string, { owner: Did; blob: string; size: number; expires: number; checks?: string[] }>();
  /** POST /blob/<отпечаток>?token=… — байты по токену из storage.upload; отпечаток и размер — те, что подписал владелец. */
  async put(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const id = url.pathname.slice(BLOB_PATH.length), token = url.searchParams.get('token') ?? '';
    const u = this.uploads.get(token);
    this.uploads.delete(token);
    if (!u || u.expires < Date.now() || u.blob !== id) return Response.json({ error: 'нет такой загрузки: сначала storage.put' }, { status: 403 });
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (blobId(bytes) !== id || bytes.length !== u.size) return Response.json({ error: 'отпечаток или размер не совпали с подписанным' }, { status: 400 });
    const used = this.usage();
    const f = this.blobFile(id);
    if (!existsSync(f)) {
      if ((used[u.owner] ?? 0) + bytes.length > this.cfg.quota_bytes) return Response.json({ error: 'квота владельца исчерпана' }, { status: 413 });
      writeFileSync(f, bytes);
      used[u.owner] = (used[u.owner] ?? 0) + bytes.length;
      writeFileSync(Storage.paths(this.dir).usage, JSON.stringify(used));
    }
    const root = chunkRoot(bytes);
    if (u.checks?.length) { const s = this.schedule(); s[id] = { owner: u.owner, root, size: bytes.length, checks: u.checks }; this.saveSchedule(s); this.arm(id); }
    return Response.json(signStorageReceipt(this.keys, { owner: u.owner, blob: id as HashId, size: bytes.length, root, ...(u.checks?.length ? { checks: u.checks } : {}), until: this.until(), at: new Date().toISOString() }));
  }
  /** GET /blob/<отпечаток>: файл с вечным кэшем — содержимое по этому адресу не меняется никогда. */
  get(req: Request): Response {
    const id = new URL(req.url).pathname.slice(BLOB_PATH.length);
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) return new Response('bad id', { status: 400 });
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
    if (!Array.isArray(raw) || raw.length > MAX_SEALED_PER_MESSAGE) throw new AoxError('bad_request', `copies: до ${MAX_SEALED_PER_MESSAGE} копий { seq, id, sealed }`);
    const have = new Set(this.sealedCopies(author).map(c => c.seq));
    const stubs = new Map(this.entries(author).map(e => [(e as { seq: number }).seq, e] as const));
    const fresh: SealedCopy[] = [];
    for (const c of raw) {
      if (!isSealedCopy(c)) throw new AoxError('bad_request', 'копия — { seq, id, sealed }');
      const e = stubs.get(c.seq);
      if (e && (!isRedacted(e) || e.id !== c.id)) throw new AoxError('bad_request', `на месте ${c.seq} другая запись`);
      if (have.has(c.seq)) continue;
      have.add(c.seq);
      fresh.push({ seq: c.seq, id: c.id, sealed: c.sealed });
    }
    if (!fresh.length) return 0;
    const lines = fresh.map(c => JSON.stringify(c)).join('\n') + '\n';
    const used = this.usage();
    if ((used[author] ?? 0) + lines.length > this.cfg.quota_bytes) throw new AoxError('forbidden', 'квота владельца исчерпана');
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
  /** При запуске: снова подписаться на журналы, у которых есть адрес (авторы, которые на связи, отдадут новое). */
  async resume() { for (const [a, m] of Object.entries(this.state())) await this.follow(a as Did, m.url); }

  handlers(): Record<string, MessageHandler> {
    return {
      // владелец: «хочу загрузить файл с таким отпечатком» — токен на одну загрузку
      [MT_STORAGE_PUT]: async env => {
        if (!this.allowed(env.from)) throw new AoxError('forbidden', 'нет договора хранения');
        const b = (env.body ?? {}) as { blob?: unknown; size?: unknown; checks?: unknown };
        const checks = b.checks === undefined ? undefined : Array.isArray(b.checks) && b.checks.length <= 1000 && b.checks.every(c => typeof c === 'string' && !Number.isNaN(Date.parse(c))) ? b.checks as string[] : null;
        if (checks === null) throw new AoxError('bad_request', 'checks: сроки доказательств хранения (до 1000 дат)');
        if (typeof b.blob !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(b.blob) || !Number.isSafeInteger(b.size) || (b.size as number) < 0 || (b.size as number) > MAX_BLOB_BYTES) throw new AoxError('bad_request', '{ blob, size ≤ 64 МБ, until }');
        const token = toB64u(crypto.getRandomValues(new Uint8Array(18)));
        this.uploads.set(token, { owner: env.from, blob: b.blob, size: b.size as number, expires: Date.now() + 60_000, ...(checks ? { checks } : {}) });
        return replyTo(this.keys, env, { type: MT_STORAGE_UPLOAD, body: { token, path: BLOB_PATH + b.blob } });
      },
      // автор: «держи зеркало моего журнала, забирай по этому адресу»
      [MT_STORAGE_MIRROR]: async env => {
        if (!this.allowed(env.from)) throw new AoxError('forbidden', 'нет договора хранения');
        const url = (env.body as { url?: unknown } | null)?.url;
        if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new AoxError('bad_request', 'url: адрес узла автора');
        const s = this.state();
        s[env.from] = { url, owner: env.from, head: s[env.from]?.head ?? null, until: this.until() };
        this.saveState(s);
        await this.follow(env.from, url);
        const head = this.state()[env.from]?.head ?? null;
        return replyTo(this.keys, env, { type: MT_STORAGE_MIRRORING, body: signStorageReceipt(this.keys, { owner: env.from, author: env.from, head, until: s[env.from]!.until, at: new Date().toISOString() }) as unknown as Json });
      },
      // автор: запечатанные копии своих закрытых записей — адресаты прочтут их, когда автор не на связи
      [MT_STORAGE_SEALED]: async env => {
        if (!this.state()[env.from]) throw new AoxError('forbidden', 'сначала storage.mirror: зеркала этого журнала здесь нет');
        const stored = this.storeSealed(env.from, (env.body as { copies?: unknown } | null)?.copies);
        return replyTo(this.keys, env, { type: MT_STORAGE_SEALED_STORED, body: { stored } });
      },
      // читатель: страница журнала автора из зеркала
      [MT_STORAGE_LOG_GET]: async env => {
        const b = (env.body ?? {}) as { author?: unknown; from_seq?: unknown; limit?: unknown };
        if (!isDid(b.author)) throw new AoxError('bad_request', 'author: did');
        const all = this.entries(b.author);
        if (!this.state()[b.author]) throw new AoxError('not_found', 'журнала этого автора здесь нет');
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
        const blob = (env.body as { blob?: unknown } | null)?.blob;
        if (typeof blob !== 'string' || !this.schedule()[blob]) { send('aox.error', { code: 'not_found', message: 'сроков доказательств для этого файла нет' }); return; }
        send(MT_STORAGE_POSSESSION_PUSH, { blob, proofs: this.proofs(blob) as unknown as Json });
        const fn = (p: PossessionProof[]) => send(MT_STORAGE_POSSESSION_PUSH, { blob, proofs: p as unknown as Json });
        let set = this.proofReaders.get(blob); if (!set) this.proofReaders.set(blob, set = new Set());
        set.add(fn);
        return () => { set!.delete(fn); };
      },
      // читатель: подписка на журнал автора через зеркало — новое приходит сразу, как его получило зеркало
      [MT_STORAGE_LOG_SUBSCRIBE]: (env, send) => {
        const b = (env.body ?? {}) as { author?: unknown; from_seq?: unknown };
        if (!isDid(b.author) || !this.state()[b.author]) { send('aox.error', { code: 'not_found', message: 'журнала этого автора здесь нет' }); return; }
        const author = b.author;
        const from = Number.isSafeInteger(b.from_seq) ? b.from_seq as number : 0;
        send(MT_STORAGE_LOG_PUSH, { author, records: this.entries(author).filter(e => (e as { seq: number }).seq >= from) as Json, head: (this.state()[author]?.head ?? null) as unknown as Json,
          sealed: this.sealedCopies(author, from) as unknown as Json });
        const fn = (entries: unknown[], head: LogHead | null, sealed?: SealedCopy[]) => send(MT_STORAGE_LOG_PUSH, { author, records: entries as Json, head: head as unknown as Json, ...(sealed ? { sealed: sealed as unknown as Json } : {}) });
        let set = this.readers.get(author); if (!set) this.readers.set(author, set = new Set());
        set.add(fn);
        return () => { set!.delete(fn); };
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
  private schedule(): Record<string, { owner: Did; root: HashId; size: number; checks: string[] }> { const f = join(this.dir, 'possession.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  private saveSchedule(s: Record<string, unknown>) { writeFileSync(join(this.dir, 'possession.json'), JSON.stringify(s)); }
  private proofsFile() { return join(this.dir, 'possession-proofs.jsonl'); }
  proofs(blob: string): PossessionProof[] { return existsSync(this.proofsFile()) ? readFileSync(this.proofsFile(), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as PossessionProof).filter(p => p.blob === blob) : []; }
  /** Откуда брать маяк сети: id первого блока не раньше срока (ждёт такого блока). Подключить — и сроки встанут. */
  useBeacon(fn: (at: number) => Promise<Beacon>) { this.beacon = fn; for (const id of Object.keys(this.schedule())) this.arm(id); }
  /** Разовый триггер на ближайший срок из договора (не опрос): к сроку — доказательство, затем следующий срок. */
  private arm(blob: string) {
    const e = this.schedule()[blob];
    if (!e || !this.beacon) return;
    const done = new Set(this.proofs(blob).map(p => p.check));
    const next = e.checks.filter(c => !done.has(c)).sort()[0];
    if (!next) return;
    clearTimeout(this.timers.get(blob));
    const left = Date.parse(next) - Date.now();
    this.timers.set(blob, setTimeout(() => { this.timers.delete(blob); if (left > 2 ** 31 - 1) this.arm(blob); else void this.prove(blob, next).finally(() => this.arm(blob)); }, Math.max(0, Math.min(left, 2 ** 31 - 1))));
  }
  private async prove(blob: string, check: string) {
    const e = this.schedule()[blob], f = this.blobFile(blob);
    if (!e || !this.beacon || !existsSync(f)) return;           // файла нет — доказательства не будет: это и есть нарушение
    const beacon = await this.beacon(Date.parse(check));
    const p = provePossession(this.keys, { owner: e.owner, blob: blob as HashId, bytes: new Uint8Array(readFileSync(f)), check, beacon });
    appendFileSync(this.proofsFile(), JSON.stringify(p) + '\n');
    for (const fn of this.proofReaders.get(blob) ?? []) fn([p]);
    for (const fn of this.proofListeners) { try { fn(p); } catch { /* */ } }
  }

  /** Проверка своей копии: цепочка каждого зеркала сходится. */
  verifyMirrors(): Record<string, boolean> { return Object.fromEntries(Object.keys(this.state()).map(a => [a, verifyChain(this.entries(a as Did)).ok])); }

  serve(o: { port: number; hostname?: string; extra?: Record<string, MessageHandler> }) {
    const srv = serveParticipant({ keys: this.keys, handlers: { ...this.handlers(), ...(o.extra ?? {}) }, streams: this.streams(), port: o.port, ...(o.hostname ? { hostname: o.hostname } : {}),
      info: { role: 'storage', name: 'Хранилище AOX' },
      routes: { [BLOB_PATH + '*']: req => req.method === 'POST' ? this.put(req) : this.get(req) } });
    return { ...srv, stop: (force?: boolean) => { for (const s of this.subs.values()) s.close(); this.subs.clear(); for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); srv.stop(force); } };
  }
}

