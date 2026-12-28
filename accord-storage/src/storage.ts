// Storage (spec 13, ADR 0032): files by digest and mirrors of participants' journals.
// A file is served over plain HTTP with permanent caching — any CDN can serve it: the recipient checks authenticity.
// A journal mirror keeps a subscription to the author's journal (by event, without polling) and serves the journal for the author when the author
// is offline or has too many readers. A mirror gets private records as redacted ones — it does not see their content.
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
  /** Who may upload files and set up mirrors: a list of dids (under a storage contract) or anyone. */
  owners: Did[] | 'any';
  /** Default storage term, ms (in the receipt). */
  term_ms: number;
  /** How many bytes one owner may store. */
  quota_bytes: number;
  /** Whose removal warrants to execute (courts of the storage's jurisdiction, spec 13 §Removal by court decision). */
  courts: Did[];
}
/** Removed under warrants: file digest or record id → warrant id. */
interface Removed { blobs: Record<string, string>; records: Record<string, string> }
interface MirrorState { url: string; owner: Did; head: LogHead | null; until: string }
/**
 * One owner's storage of a file (spec 13 §Storage receipt): the term, quota and proof deadlines belong to the pair
 * (owner, file), not to the file. Several owners may store one file by its digest; the bytes are kept once
 * and erased only when no storage of the file remains in force.
 */
interface Holding { size: number; root: HashId; until: string; checks?: string[] }
/** File digest → owner → their storage of it. */
type Holdings = Record<string, Record<string, Holding>>;
const holdingKey = (owner: Did, blob: string) => `${owner}|${blob}`;
/** setTimeout holds no more than ~24.8 days: a distant deadline is re-armed at that very moment, not polled. */
const MAX_DELAY = 2 ** 31 - 1;

export class Storage {
  private subs = new Map<Did, LogSubscription>();
  private readers = new Map<Did, Set<(entries: unknown[], head: LogHead | null, sealed?: SealedCopy[]) => void>>();
  /** Mirror subscribers: when the mirror ends, each gets a last event storage.log.closed. */
  private mirrorClosers = new Map<Did, Set<(reason: string) => void>>();
  private mirrorExpiries = new Map<Did, ReturnType<typeof setTimeout>>();
  /** The storage's own journal: records of removals under warrants (visible to all). */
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

  // ---------- removal by court decision (spec 13) ----------
  removed(): Removed { const f = Storage.paths(this.dir).removed; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Removed : { blobs: {}, records: {} }; }
  private gone(blob: string): Response { return Response.json({ error: 'removed by court decision', warrant: this.removed().blobs[blob] }, { status: REMOVED_STATUS }); }
  /** An author's record removed under a warrant is a redacted record in its place: the chain holds together, the content is gone. */
  private stubIfRemoved(e: unknown, rm: Removed): unknown {
    if (isRedacted(e)) return e;
    const r = e as SignedRecord, id = recordId(r);
    return rm.records[id] ? ({ v: 0, redacted: true, author: r.author, seq: r.seq, prev: r.prev, id } satisfies RedactedRecord) : e;
  }
  /**
   * Execute a court warrant: the warrant is signed by a trusted court, addressed to this storage, not expired. The files are erased and are no longer
   * accepted or served (451); journal records in a mirror are replaced with redacted ones, and their sealed copies are erased.
   * The execution is a record in our own journal: under which warrant and what was removed.
   */
  async remove(raw: unknown): Promise<SignedRecord> {
    const v = verifyWarrant(raw);
    if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
    const w = v.warrant, rmScope = w.scope.remove;
    if (!this.cfg.courts.includes(w.issuer)) throw new AccordError('forbidden', 'the warrant was not issued by a court this storage trusts');
    if (w.to !== this.did || !rmScope) throw new AccordError('forbidden', 'the warrant is not for removal at this storage');
    const rm = this.removed();
    for (const b of rmScope.blobs ?? []) {
      rm.blobs[b] = v.id;
      // the warrant is about the file, not about an owner: the storage of all owners ends and their quota is returned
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

  // ---------- files ----------
  private blobFile(id: string) { return join(Storage.paths(this.dir).blobs, id.replace('sha256:', '')); }
  /** Awaiting upload: token → the owner and the digest they signed (live for a minute). */
  private uploads = new Map<string, { owner: Did; blob: string; size: number; until: string; expires: number; checks?: string[] }>();

  // ---------- storage: (owner, file) ----------
  /** Who stores files and until when. */
  holdings(): Holdings { const f = Storage.paths(this.dir).holdings; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Holdings : {}; }
  private saveHoldings(h: Holdings) { writeFileSync(Storage.paths(this.dir).holdings, JSON.stringify(h)); }
  /** An owner's storage of a file (or null if there is none). */
  holding(owner: Did, blob: string): Holding | null { return this.holdings()[blob]?.[owner] ?? null; }
  private expiries = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * A one-shot trigger exactly at the end of the owner's storage term (not polling): at that moment their storage ends — and only
   * theirs. The file itself is erased only if no other storage of it is in force.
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
      if (Date.parse(cur.until) > Date.now()) this.armExpiry(owner, blob);   // extended or a distant deadline — a new trigger
      else this.endHolding(owner, blob);
    }, Math.max(0, Math.min(left, MAX_DELAY))));
  }
  /**
   * End an owner's storage: their quota is freed, their proof deadlines are dropped. The file is erased only when
   * no storage of it remains (other owners' storage of the same digest is not affected).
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
   * An owner releases their storage of a file early (for example, the storage contract is closed). One can release only
   * one's own: other owners' storage of the same file remains, and so does the file.
   */
  release(owner: Did, blob: string): boolean { return this.endHolding(owner, blob); }
  private endListeners = new Set<(e: { owner: Did; blob: string; file_removed: boolean }) => void>();
  /** The storage has ended (term, release by the owner, court warrant) — an event at that very moment. */
  onHoldingEnd(fn: (e: { owner: Did; blob: string; file_removed: boolean }) => void): () => void { this.endListeners.add(fn); return () => { this.endListeners.delete(fn); }; }
  /** POST /blob/<digest>?token=… — bytes by the token from storage.upload; the digest and size are those the owner signed. */
  async put(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const id = url.pathname.slice(BLOB_PATH.length), token = url.searchParams.get('token') ?? '';
    const u = this.uploads.get(token);
    this.uploads.delete(token);
    if (!u || u.expires < Date.now() || u.blob !== id) return Response.json({ error: 'no such upload: first storage.put' }, { status: 403 });
    if (this.removed().blobs[id]) return this.gone(id);
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (blobId(bytes) !== id || bytes.length !== u.size) return Response.json({ error: 'the digest or size does not match the signed one' }, { status: 400 });
    const all = this.holdings(), mine = all[id]?.[u.owner];
    // each owner has their own quota: the same file stored by a second owner counts as their bytes too (spec 13 §Files)
    if (!mine) {
      const used = this.usage();
      if ((used[u.owner] ?? 0) + bytes.length > this.cfg.quota_bytes) return Response.json({ error: 'the owner\'s quota is exhausted' }, { status: 413 });
      used[u.owner] = (used[u.owner] ?? 0) + bytes.length;
      this.saveUsage(used);
    }
    const f = this.blobFile(id);
    if (!existsSync(f)) writeFileSync(f, bytes);
    const root = chunkRoot(bytes);
    // a repeated upload by the same owner extends only their storage; other owners' terms are not touched
    const until = mine && Date.parse(mine.until) > Date.parse(u.until) ? mine.until : u.until;
    const checks = [...new Set([...(mine?.checks ?? []), ...(u.checks ?? [])])].sort();
    (all[id] ??= {})[u.owner] = { size: bytes.length, root: root as HashId, until, ...(checks.length ? { checks } : {}) };
    this.saveHoldings(all);
    this.armExpiry(u.owner, id);
    if (checks.length) this.arm(u.owner, id);
    return Response.json(signStorageReceipt(this.keys, { owner: u.owner, blob: id as HashId, size: bytes.length, root, ...(u.checks?.length ? { checks: u.checks } : {}), until, at: new Date().toISOString() }));
  }
  /** GET /blob/<digest>: a file with permanent caching — the content at this address never changes. */
  get(req: Request): Response {
    const id = new URL(req.url).pathname.slice(BLOB_PATH.length);
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) return new Response('bad id', { status: 400 });
    if (this.removed().blobs[id]) return this.gone(id);
    const f = this.blobFile(id);
    if (!existsSync(f)) return new Response('not found', { status: 404 });
    return new Response(readFileSync(f), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable', etag: `"${id}"` } });
  }

  // ---------- journal mirrors ----------
  private state(): Record<string, MirrorState> { const f = Storage.paths(this.dir).state; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  private saveState(s: Record<string, MirrorState>) { writeFileSync(Storage.paths(this.dir).state, JSON.stringify(s, null, 2) + '\n'); }
  private mirrorFile(author: Did) { return join(Storage.paths(this.dir).mirrors, author.replace(/[^A-Za-z0-9]/g, '_') + '.jsonl'); }
  /** The chain of the author's journal as the mirror received it: records and redacted private records. */
  entries(author: Did): unknown[] { const f = this.mirrorFile(author); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; }

  private sealedFile(author: Did) { mkdirSync(Storage.paths(this.dir).sealed, { recursive: true }); return join(Storage.paths(this.dir).sealed, author.replace(/[^A-Za-z0-9]/g, '_') + '.jsonl'); }
  /** Sealed copies of the author's private records: the mirror knows neither the content nor the addressees. */
  sealedCopies(author: Did, from = 0, to = Infinity): SealedCopy[] {
    const f = this.sealedFile(author);
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SealedCopy).filter(c => c.seq >= from && c.seq < to) : [];
  }

  /**
   * Accept copies from an author: only for their own mirror, one per place in the chain; if there is already a redacted record, the id must match.
   * The quota is the same as for files.
   */
  private storeSealed(author: Did, raw: unknown): number {
    if (!Array.isArray(raw) || raw.length > MAX_SEALED_PER_MESSAGE) throw new AccordError('bad_request', `copies: up to ${MAX_SEALED_PER_MESSAGE} copies { seq, id, sealed }`);
    const have = new Set(this.sealedCopies(author).map(c => c.seq));
    const stubs = new Map(this.entries(author).map(e => [(e as { seq: number }).seq, e] as const));
    const fresh: SealedCopy[] = [];
    for (const c of raw) {
      if (!isSealedCopy(c)) throw new AccordError('bad_request', 'copy — { seq, id, sealed }');
      const e = stubs.get(c.seq);
      if (e && (!isRedacted(e) || e.id !== c.id)) throw new AccordError('bad_request', `a different record is at position ${c.seq}`);
      if (have.has(c.seq)) continue;
      have.add(c.seq);
      fresh.push({ seq: c.seq, id: c.id, sealed: c.sealed });
    }
    if (!fresh.length) return 0;
    const lines = fresh.map(c => JSON.stringify(c)).join('\n') + '\n';
    const used = this.usage();
    if ((used[author] ?? 0) + lines.length > this.cfg.quota_bytes) throw new AccordError('forbidden', 'the owner\'s quota is exhausted');
    appendFileSync(this.sealedFile(author), lines);
    used[author] = (used[author] ?? 0) + lines.length;
    writeFileSync(Storage.paths(this.dir).usage, JSON.stringify(used));
    const head = this.state()[author]?.head ?? null;
    for (const fn of this.readers.get(author) ?? []) fn([], head, fresh);
    return fresh.length;
  }

  /** Subscribe to the author's journal at their address: the history from the known head, then by event. */
  private follow(author: Did, url: string) {
    this.subs.get(author)?.close();
    const st = this.state()[author];
    const sub = subscribeLog(url, this.keys, author, {
      keep: true,
      ...(st?.head ? { anchor: st.head } : {}),
      onRecords: () => {},
      onRaw: (entries, head) => {
        if (!entries.length) return;
        // the mirror does not take a record removed under a warrant again — only a redacted one in its place
        const rm = this.removed();
        entries = entries.map(e => this.stubIfRemoved(e, rm));
        appendFileSync(this.mirrorFile(author), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        const s = this.state(); if (s[author]) { s[author]!.head = head; this.saveState(s); }
        for (const fn of this.readers.get(author) ?? []) fn(entries, head);
      },
      // the author went offline — the mirror serves what it has and picks the journal up when they are back
      onClose: () => { if (this.subs.get(author) === sub) this.subs.delete(author); },
      onError: () => { if (this.subs.get(author) === sub) this.subs.delete(author); },
    });
    this.subs.set(author, sub);
    return sub.ready.catch(() => {});
  }
  /**
   * A one-shot trigger exactly at the end of the mirror's term (spec 13 §Journal mirror), not polling: extended — a new trigger, otherwise
   * the mirror ends.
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
   * End of a mirror: the storage no longer fetches the author's journal and erases its copy and the sealed copies (the quota goes back
   * to the author); each subscriber gets a last event storage.log.closed. After that — not_found.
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
  /** On start: expired mirrors end at once, the rest are subscribed to again (authors who are online will send what is new). */
  async resume() {
    for (const [a, m] of Object.entries(this.state())) {
      this.armMirror(a as Did);
      if (this.state()[a]) await this.follow(a as Did, m.url);
    }
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // owner: 'I want to upload a file with this digest' — a token for one upload
      [MT_STORAGE_PUT]: async env => {
        if (!this.allowed(env.from)) throw new AccordError('forbidden', 'no storage contract');
        const b = (env.body ?? {}) as { blob?: unknown; size?: unknown; checks?: unknown };
        const checks = b.checks === undefined ? undefined : Array.isArray(b.checks) && b.checks.length <= 1000 && b.checks.every(c => typeof c === 'string' && !Number.isNaN(Date.parse(c))) ? b.checks as string[] : null;
        if (checks === null) throw new AccordError('bad_request', 'checks: deadlines of proofs of storage (up to 1000 dates)');
        if (typeof b.blob !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(b.blob) || !Number.isSafeInteger(b.size) || (b.size as number) < 0 || (b.size as number) > MAX_BLOB_BYTES) throw new AccordError('bad_request', '{ blob, size ≤ 64 MB, until }');
        if (this.removed().blobs[b.blob]) throw new AccordError('forbidden', 'the file was removed by court decision');
        // the storage term is the one the owner asked for, but no longer than the storage's contract term (term_ms)
        const asked = (env.body as { until?: unknown }).until;
        if (asked !== undefined && (typeof asked !== 'string' || Number.isNaN(Date.parse(asked)) || Date.parse(asked) <= Date.now())) throw new AccordError('bad_request', 'until: the storage term must be a date in the future');
        const until = asked === undefined || Date.parse(asked) > Date.parse(this.until()) ? this.until() : new Date(Date.parse(asked)).toISOString();
        if (checks?.some(c => Date.parse(c) > Date.parse(until))) throw new AccordError('bad_request', 'checks: a proof deadline is later than the end of storage');
        const token = toB64u(crypto.getRandomValues(new Uint8Array(18)));
        this.uploads.set(token, { owner: env.from, blob: b.blob, size: b.size as number, until, expires: Date.now() + 60_000, ...(checks ? { checks } : {}) });
        return replyTo(this.keys, env, { type: MT_STORAGE_UPLOAD, body: { token, path: BLOB_PATH + b.blob } });
      },
      // owner: 'I no longer need my storage of this file' — only their own; the response is a receipt of termination
      [MT_STORAGE_RELEASE]: async env => {
        const blob = (env.body as { blob?: unknown } | null)?.blob;
        if (typeof blob !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(blob)) throw new AccordError('bad_request', '{ blob }');
        const h = this.holding(env.from, blob);
        if (!h) throw new AccordError('not_found', 'this owner has no storage of this file');
        // the owner's signed request is evidence in a dispute: proof deadlines after the release were not missed by the storage
        appendFileSync(join(this.dir, 'releases.jsonl'), JSON.stringify(env) + '\n');
        this.endHolding(env.from, blob);
        const at = new Date().toISOString();
        return replyTo(this.keys, env, { type: MT_STORAGE_RELEASED, body: signStorageReceipt(this.keys, { owner: env.from, blob: blob as HashId, size: h.size, root: h.root, until: at, at, released: true }) as unknown as Json });
      },
      // a court (or anyone with a court warrant): remove files or records — the response is the execution record in the storage's journal
      [MT_STORAGE_REMOVE]: async env => replyTo(this.keys, env, { type: MT_STORAGE_REMOVED, body: { record: await this.remove((env.body as { warrant?: unknown } | null)?.warrant) as unknown as Json } }),
      // our own journal: records of removals
      [MT_LOG_GET]: async env => handleLogGet(this.keys, await this.logP, env),
      // author: 'keep a mirror of my journal, fetch it at this address'
      [MT_STORAGE_MIRROR]: async env => {
        if (!this.allowed(env.from)) throw new AccordError('forbidden', 'no storage contract');
        const url = (env.body as { url?: unknown } | null)?.url;
        if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new AccordError('bad_request', 'url: the address of the author node');
        // the term is the one the author asked for, but no longer than the storage's contract term; a repeated request extends it
        const asked = (env.body as { until?: unknown }).until;
        if (asked !== undefined && (typeof asked !== 'string' || Number.isNaN(Date.parse(asked)) || Date.parse(asked) <= Date.now())) throw new AccordError('bad_request', 'until: the mirror term must be a date in the future');
        const until = asked === undefined || Date.parse(asked) > Date.parse(this.until()) ? this.until() : new Date(Date.parse(asked)).toISOString();
        const s = this.state();
        s[env.from] = { url, owner: env.from, head: s[env.from]?.head ?? null, until };
        this.saveState(s);
        this.armMirror(env.from);
        await this.follow(env.from, url);
        const head = this.state()[env.from]?.head ?? null;
        return replyTo(this.keys, env, { type: MT_STORAGE_MIRRORING, body: signStorageReceipt(this.keys, { owner: env.from, author: env.from, head, until: s[env.from]!.until, at: new Date().toISOString() }) as unknown as Json });
      },
      // author: sealed copies of their private records — the addressees will read them when the author is offline
      [MT_STORAGE_SEALED]: async env => {
        if (!this.state()[env.from]) throw new AccordError('forbidden', 'first storage.mirror: there is no mirror of this journal here');
        const stored = this.storeSealed(env.from, (env.body as { copies?: unknown } | null)?.copies);
        return replyTo(this.keys, env, { type: MT_STORAGE_SEALED_STORED, body: { stored } });
      },
      // reader: a page of the author's journal from the mirror
      [MT_STORAGE_LOG_GET]: async env => {
        const b = (env.body ?? {}) as { author?: unknown; from_seq?: unknown; limit?: unknown };
        if (!isDid(b.author)) throw new AccordError('bad_request', 'author: did');
        const all = this.entries(b.author);
        if (!this.state()[b.author]) throw new AccordError('not_found', 'this author\'s journal is not here');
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
      // proofs of storage of a file: past ones at once, new ones at the moment they are made
      [MT_STORAGE_POSSESSION_SUBSCRIBE]: (env, send) => {
        // proofs are tied to a storage (owner, file): each has a signed owner field; owner in the request means
        // only this owner's proofs
        const b = (env.body ?? {}) as { blob?: unknown; owner?: unknown };
        const blob = b.blob, owner = isDid(b.owner) ? b.owner : undefined;
        const holders = typeof blob === 'string' ? Object.entries(this.holdings()[blob] ?? {}).filter(([o, h]) => h.checks?.length && (!owner || o === owner)) : [];
        if (typeof blob !== 'string' || (b.owner !== undefined && !owner) || !holders.length) { send('accord.error', { code: 'not_found', message: 'there are no proof deadlines for this file' }); return; }
        send(MT_STORAGE_POSSESSION_PUSH, { blob, proofs: this.proofs(blob, owner) as unknown as Json });
        const fn = (p: PossessionProof[]) => { const mine = owner ? p.filter(x => x.owner === owner) : p; if (mine.length) send(MT_STORAGE_POSSESSION_PUSH, { blob, proofs: mine as unknown as Json }); };
        let set = this.proofReaders.get(blob); if (!set) this.proofReaders.set(blob, set = new Set());
        set.add(fn);
        return () => { set!.delete(fn); };
      },
      // reader: a subscription to the author's journal through the mirror — new records arrive as soon as the mirror has received them
      [MT_STORAGE_LOG_SUBSCRIBE]: (env, send) => {
        const b = (env.body ?? {}) as { author?: unknown; from_seq?: unknown };
        if (!isDid(b.author) || !this.state()[b.author]) { send('accord.error', { code: 'not_found', message: 'this author\'s journal is not here' }); return; }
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

  // ---------- proofs of storage (spec 13 §Proof of storage) ----------
  private beacon: ((at: number) => Promise<Beacon>) | null = null;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private proofReaders = new Map<string, Set<(p: PossessionProof[]) => void>>();
  private proofListeners = new Set<(p: PossessionProof) => void>();
  /** A proof has been made (for example, to report it as the fact held in a storage contract). */
  onProof(fn: (p: PossessionProof) => void): () => void { this.proofListeners.add(fn); return () => this.proofListeners.delete(fn); }
  private proofsFile() { return join(this.dir, 'possession-proofs.jsonl'); }
  /** Proofs for a file — of all owners or of one (owner). */
  proofs(blob: string, owner?: Did): PossessionProof[] { return existsSync(this.proofsFile()) ? readFileSync(this.proofsFile(), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as PossessionProof).filter(p => p.blob === blob && (!owner || p.owner === owner)) : []; }
  /** Where to get the network beacon: the id of the first block no earlier than the deadline (waits for such a block). Connect it and the deadlines are armed. */
  useBeacon(fn: (at: number) => Promise<Beacon>) {
    this.beacon = fn;
    for (const [blob, hs] of Object.entries(this.holdings())) for (const owner of Object.keys(hs)) this.arm(owner as Did, blob);
  }
  /**
   * A one-shot trigger for the nearest deadline from the owner's contract (not polling): a proof by the deadline, then the next deadline.
   * The deadlines belong to a storage (owner, file): each owner has their own, and others' do not disturb them.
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
    if (!e || !this.beacon || !existsSync(f)) return;           // no file — no proof: that is exactly the violation
    const beacon = await this.beacon(Date.parse(check));
    if (!this.holding(owner, blob)) return;                      // the storage ended while we were waiting for the beacon
    const p = provePossession(this.keys, { owner, blob: blob as HashId, bytes: new Uint8Array(readFileSync(f)), check, beacon });
    appendFileSync(this.proofsFile(), JSON.stringify(p) + '\n');
    for (const fn of this.proofReaders.get(blob) ?? []) fn([p]);
    for (const fn of this.proofListeners) { try { fn(p); } catch { /* */ } }
  }

  /** Check of our own copy: the chain of every mirror holds together. */
  verifyMirrors(): Record<string, boolean> { return Object.fromEntries(Object.keys(this.state()).map(a => [a, verifyChain(this.entries(a as Did)).ok])); }

  serve(o: { port: number; hostname?: string; extra?: Record<string, MessageHandler> }) {
    const log = { list: (a?: number, b?: number) => this.logP.then(l => l.list(a, b)), head: () => this.logP.then(l => l.head()),
      onAppend: (fn: (r: SignedRecord) => void) => { this.appendFns.add(fn); return () => { this.appendFns.delete(fn); }; } } as unknown as Log;
    const srv = serveParticipant({ keys: this.keys, handlers: { ...this.handlers(), ...(o.extra ?? {}) }, streams: this.streams(), log, port: o.port, ...(o.hostname ? { hostname: o.hostname } : {}),
      info: { role: 'storage', name: 'Accord storage' },
      routes: { [BLOB_PATH + '*']: req => req.method === 'POST' ? this.put(req) : this.get(req) } });
    // storage terms use one-shot triggers; those that expired while the service was off end at once
    for (const [blob, hs] of Object.entries(this.holdings())) for (const owner of Object.keys(hs)) this.armExpiry(owner as Did, blob);
    for (const a of Object.keys(this.state())) this.armMirror(a as Did);
    return { ...srv, stop: (force?: boolean) => { for (const s of this.subs.values()) s.close(); this.subs.clear(); for (const t of this.timers.values()) clearTimeout(t); this.timers.clear();
      for (const t of this.expiries.values()) clearTimeout(t); this.expiries.clear();
      for (const t of this.mirrorExpiries.values()) clearTimeout(t); this.mirrorExpiries.clear(); srv.stop(force); } };
  }
}

