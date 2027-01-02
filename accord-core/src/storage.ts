// Storage: a core role (spec 13, ADR 0032). Keeps and serves on a participant's behalf what it cannot or does not want
// to serve itself: files (by content digest) and a mirror of its journal. The storage does not need to be trusted: a
// file is verified by its digest, journal records by the author's signature and the chain. The storage does not see
// private content.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, toHex, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { createEnvelope, type Envelope } from './envelope.ts';
import { request, HttpChannel, type Requester } from './http.ts';
import { verifyChain, isRedacted, entryId, readableBy, type Log, type LogHead } from './log.ts';
import { recordId, verifyRecord } from './record.ts';
import { seal, unseal, isSealed, type Sealed } from './sealed.ts';
import { fetchLog } from './logsync.ts';
import { subscribeStream, type KeepOptions, type StreamSubscription } from './ws.ts';
import { chunkRoot, MT_STORAGE_POSSESSION_SUBSCRIBE, MT_STORAGE_POSSESSION_PUSH, type PossessionProof } from './possession.ts';
import type { SignedRecord } from './record.ts';
import type { Warrant } from './audit.ts';
import { MT_INDEXER_REMOVE, MT_INDEXER_REMOVED, RT_INDEXER_REMOVED } from './indexing.ts';
import type { EscrowPlan, Cond } from './fulfillment.ts';

/** Record in the author's journal: where its mirrors are (public, the latest applies). */
export const RT_STORAGE = 'accord.storage';
export interface StorageRef { did: Did; url: string }
export interface StorageBody { mirrors: StorageRef[] }

export const MT_STORAGE_MIRROR = 'storage.mirror';        // author → storage: keep a mirror of my journal, here is the address
export const MT_STORAGE_MIRRORING = 'storage.mirroring';
export const MT_STORAGE_LOG_GET = 'storage.log.get';      // reader → storage: a page of the author's journal
export const MT_STORAGE_LOG_RECORDS = 'storage.log.records';
export const MT_STORAGE_LOG_SUBSCRIBE = 'storage.log.subscribe';
export const MT_STORAGE_LOG_PUSH = 'storage.log.push';
/** Last event of a mirror subscription: the mirror no longer exists { author, reason: 'expired' } (spec 13 §Journal mirror). */
export const MT_STORAGE_LOG_CLOSED = 'storage.log.closed';
export const MT_STORAGE_SEALED = 'storage.sealed';        // author → storage: copies of private records sealed for their addressees
export const MT_STORAGE_SEALED_STORED = 'storage.sealed.stored';
export const MT_STORAGE_PUT = 'storage.put';              // owner → storage: I want to upload a file { blob, size, until }
export const MT_STORAGE_UPLOAD = 'storage.upload';
export const MT_STORAGE_RELEASE = 'storage.release';        // owner → storage: end my storage of a file early { blob }
export const MT_STORAGE_RELEASED = 'storage.released';      // reply: a receipt of the end (released: true, until = at)        // reply: a one-time token for uploading the bytes
/** Owner → storage: which files of mine do you keep { } → { blobs: [{ blob, size, until }] }. For one who has nothing left but the keys. */
export const MT_STORAGE_LIST = 'storage.list';
export const MT_STORAGE_LISTING = 'storage.listing';
/** Removal by court decision (spec 13 §Removal by court decision): a warrant with scope.remove → a record of its execution. */
export const MT_STORAGE_REMOVE = 'storage.remove';
export const MT_STORAGE_REMOVED = 'storage.removed';
/** The storage's record in its journal: what was removed, by which warrant. Visible to all — how much was removed and by whose warrants. */
export const RT_STORAGE_REMOVED = 'storage.removed';
/** HTTP status of a file removed by court decision (RFC 7725). */
export const REMOVED_STATUS = 451;
export const BLOB_PATH = '/blob/';
export const MAX_BLOB_BYTES = 64 << 20;

/** File digest — its address in any storage. */
export const blobId = (bytes: Uint8Array): HashId => `sha256:${toHex(sha256(bytes))}` as HashId;

// ---------- storage receipt ----------
export const STORAGE_RECEIPT_DOMAIN = 'accord/storage-receipt/v0\n';
/** The storage undertakes to keep and serve: a file (blob) or a journal mirror (author). until — until what time. */
export interface StorageReceipt { v: 0; storage: Did; owner: Did; blob?: HashId; size?: number; root?: HashId; checks?: string[]; author?: Did; head?: LogHead | null; until: string; at: string;
  /** Receipt of the owner's release (storage.release): the storage ended at until = at, there are no further obligations. */
  released?: true; sig: string }
const receiptBytes = (r: Omit<StorageReceipt, 'sig'>) => concat(utf8(STORAGE_RECEIPT_DOMAIN), canonicalBytes(Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== 'sig' && v !== undefined)) as Json));
export function signStorageReceipt(keys: KeyPair, r: Omit<StorageReceipt, 'sig' | 'storage' | 'v'>): StorageReceipt {
  const u = { v: 0 as const, storage: keys.did, ...r };
  return { ...u, sig: toB64u(signBytes(keys, receiptBytes(u))) };
}
export function storageReceiptErrors(raw: unknown, expect: { storage?: Did; owner?: Did; blob?: HashId; author?: Did } = {}): string[] {
  const r = raw as StorageReceipt;
  if (!r || r.v !== 0 || !isDid(r.storage) || !isDid(r.owner) || !isTime(r.until) || !isTime(r.at) || typeof r.sig !== 'string') return ['storage receipt: fields'];
  if (expect.storage && r.storage !== expect.storage) return ['the receipt is from another storage'];
  if (expect.owner && r.owner !== expect.owner) return ['the receipt is for another owner'];
  if (expect.blob && r.blob !== expect.blob) return ['the receipt is for another file'];
  if (expect.author && r.author !== expect.author) return ['the receipt is for a mirror of another journal'];
  try { if (!verifyBytes(r.storage, fromB64u(r.sig), receiptBytes(r), { at: r.at })) return ['the receipt signature does not match']; } catch { return ['receipt signature']; }
  return [];
}

// ---------- files ----------
/**
 * Upload a file to a storage; return the verified receipt. Two steps: a signed message storage.put
 * { blob, size, until } → a one-time token; then the bytes POST /blob/<digest>?token=… (without a signature in the header:
 * a post-quantum signature does not fit in it).
 */
export async function putBlob(url: string, keys: KeyPair, storage: Did, bytes: Uint8Array, until: Date, o: { checks?: Date[] } = {}): Promise<StorageReceipt> {
  const id = blobId(bytes);
  const checks = o.checks?.map(d => d.toISOString());
  const up = await request(new HttpChannel(url), keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_PUT, body: { blob: id, size: bytes.length, until: until.toISOString(), ...(checks ? { checks } : {}) } }), MT_STORAGE_UPLOAD);
  const token = (up.body as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') throw new Error('the storage did not give an upload token');
  const r = await fetch(new URL(BLOB_PATH + id + '?token=' + encodeURIComponent(token), url), { method: 'POST', body: bytes as Uint8Array<ArrayBuffer> });
  const j = await r.json() as StorageReceipt | { error: string };
  if (!r.ok) throw new Error(`the storage did not accept the file: ${(j as { error?: string }).error ?? r.status}`);
  const e = storageReceiptErrors(j, { storage, owner: keys.did, blob: blobId(bytes) });
  if (e.length) throw new Error(e.join('; '));
  // root of the chunks — to verify proofs of storage without the file itself (spec 13 §Proof of storage)
  if ((j as StorageReceipt).root !== chunkRoot(bytes)) throw new Error('the root of the chunks in the receipt is wrong');
  if (JSON.stringify((j as StorageReceipt).checks ?? null) !== JSON.stringify(checks ?? null)) throw new Error('the check times in the receipt are wrong');
  return j as StorageReceipt;
}

/**
 * End one's storage of a file early (spec 13 §Files): a signed message storage.release { blob } → a receipt of
 * the end. Storage of the same file by other owners remains. The storage keeps the signed request as evidence
 * in a dispute over the storage contract: proof times after the release are not its failure.
 */
export async function releaseBlob(url: string, keys: KeyPair, storage: Did, blob: HashId): Promise<StorageReceipt> {
  const res = await request(new HttpChannel(url), keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_RELEASE, body: { blob } }), MT_STORAGE_RELEASED);
  const r = res.body as unknown as StorageReceipt;
  const e = storageReceiptErrors(r, { storage, owner: keys.did, blob });
  if (e.length) throw new Error(e.join('; '));
  if (r.released !== true || r.until !== r.at) throw new Error('not a receipt of the end of storage');
  return r;
}

/** The files a storage keeps for us. */
export async function listBlobs(url: string, keys: KeyPair, storage: Did): Promise<{ blob: HashId; size: number; until: string }[]> {
  const res = await request(new HttpChannel(url), keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_LIST, body: {} }), MT_STORAGE_LISTING);
  const l = (res.body as { blobs?: unknown } | null)?.blobs;
  if (!Array.isArray(l) || !l.every(x => typeof x?.blob === 'string' && /^sha256:[0-9a-f]{64}$/.test(x.blob) && Number.isSafeInteger(x.size) && isTime(x.until))) throw new Error('the storage did not give a list of files');
  return l as { blob: HashId; size: number; until: string }[];
}

/** Download a file from any storage or cache and verify it by its digest. A substituted file is an error. */
export async function getBlob(url: string, id: HashId): Promise<Uint8Array> {
  const r = await fetch(new URL(BLOB_PATH + id, url), { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`no file: ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  if (blobId(b) !== id) throw new Error('the file does not match the digest: the storage served something else');
  return b;
}

// ---------- private records at a mirror ----------
/**
 * Sealed copy of a private record: the record itself, encrypted for its addressees without their names (spec 13
 * §Private records at a mirror). The mirror keeps it next to the placeholder of the same chain position and knows
 * neither the content nor the addressees.
 */
export interface SealedCopy { seq: number; id: string; sealed: Sealed }
export const MAX_SEALED_PER_MESSAGE = 50;

/** Seal a private record for its addressees (visibility.to). Public and personal records are not copied. */
export async function sealCopy(r: SignedRecord): Promise<SealedCopy | null> {
  if (typeof r.visibility !== 'object' || !r.visibility.to.length) return null;
  return { seq: r.seq, id: recordId(r), sealed: await seal(r as unknown as Json, r.visibility.to, { hideRecipients: true }) };
}

export const isSealedCopy = (x: unknown): x is SealedCopy =>
  !!x && Number.isSafeInteger((x as SealedCopy).seq) && (x as SealedCopy).seq >= 0 && typeof (x as SealedCopy).id === 'string' && isSealed((x as SealedCopy).sealed);

/** Send sealed copies of private records to a storage (in portions). */
export async function sendSealedCopies(ch: Requester, keys: KeyPair, storage: Did, records: SignedRecord[]): Promise<number> {
  const copies = (await Promise.all(records.map(sealCopy))).filter((c): c is SealedCopy => c !== null);
  for (let i = 0; i < copies.length; i += MAX_SEALED_PER_MESSAGE)
    await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_SEALED, body: { copies: copies.slice(i, i + MAX_SEALED_PER_MESSAGE) as unknown as Json } }), MT_STORAGE_SEALED_STORED);
  return copies.length;
}

/**
 * Keep mirrors up to date with private records: at once — copies of existing ones, then — of each new one at the moment
 * it is written (by a journal event, without polling). Returns an unsubscribe function.
 */
export function mirrorClosedRecords(log: Log, keys: KeyPair, mirrors: () => { did: Did; channel: Requester }[], onError?: (e: Error) => void): { ready: Promise<void>; stop(): void } {
  const send = (recs: SignedRecord[]) => Promise.all(mirrors().map(m => sendSealedCopies(m.channel, keys, m.did, recs).catch(e => onError?.(e as Error)))).then(() => {});
  const off = log.onAppend(r => { if (typeof r.visibility === 'object') void send([r]); });
  return { ready: log.list().then(send), stop: off };
}

/**
 * Open the sealed copies addressed to the reader and put the records in place of the placeholders. A copy is accepted
 * only if it is a record signed by the author with the same seq and the same id as the placeholder in the verified chain:
 * a mirror cannot slip in something foreign.
 */
export async function openSealedCopies(keys: KeyPair, author: Did, stubs: Map<number, string>, copies: unknown): Promise<SignedRecord[]> {
  if (!Array.isArray(copies)) return [];
  const out: SignedRecord[] = [];
  for (const c of copies) {
    if (!isSealedCopy(c) || stubs.get(c.seq) !== c.id) continue;
    let r: SignedRecord;
    try { r = await unseal(c.sealed, keys) as unknown as SignedRecord; } catch { continue; }   // not for us
    if (!verifyRecord(r).ok || r.author !== author || r.seq !== c.seq || recordId(r) !== c.id || !readableBy(r, keys.did)) continue;
    out.push(r);
    stubs.delete(c.seq);
  }
  return out;
}

// ---------- journal mirror ----------
/** The author's latest record about its mirrors. */
export function mirrorsOf(records: SignedRecord[]): StorageRef[] {
  const r = records.filter(x => x.type === RT_STORAGE && x.visibility === 'public').at(-1);
  const m = (r?.body as unknown as StorageBody | undefined)?.mirrors;
  return Array.isArray(m) ? m.filter(x => isDid(x?.did) && typeof x?.url === 'string') : [];
}

/**
 * Keep a mirror while the author is running (spec 13 §Journal mirror): a one-shot trigger before the end of the
 * receipt's term — at half of the remaining term, but no earlier than a day before the end — a new storage.mirror
 * request extends the term. If it fails, the next trigger is at half of the remainder; when the term ends, the mirror
 * ends, and the author learns through onError.
 */
export function keepMirror(ch: Requester, keys: KeyPair, storage: Did, url: string, receipt: StorageReceipt, o: { onReceipt?: (r: StorageReceipt) => void; onError?: (e: Error) => void } = {}): { stop(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null, stopped = false;
  const renewAt = (until: number) => until - Math.min((until - Date.now()) / 2, 86_400_000);
  const arm = (until: number) => {
    if (stopped) return;
    if (until <= Date.now()) { o.onError?.(new Error('the mirror term has ended')); return; }
    const at = renewAt(until);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      if (Date.now() < at - 1000) { arm(until); return; }                    // distant term — re-arm (setTimeout limit)
      askMirror(ch, keys, storage, url).then(r => { o.onReceipt?.(r); arm(Date.parse(r.until)); }, e => { o.onError?.(e as Error); arm(until); });
    }, Math.max(0, Math.min(at - Date.now(), 2 ** 31 - 1)));
    (timer as { unref?: () => void }).unref?.();
  };
  arm(Date.parse(receipt.until));
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
}

/**
 * Ask a storage to keep a journal mirror: url — where to fetch it from (the author's node); until — until what time
 * (the storage may shorten it to its own limit, the outcome is in the receipt). A repeated request extends the term.
 */
export async function askMirror(ch: Requester, keys: KeyPair, storage: Did, url: string, until?: Date): Promise<StorageReceipt> {
  const res = await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_MIRROR, body: { url, ...(until ? { until: until.toISOString() } : {}) } }), MT_STORAGE_MIRRORING);
  const e = storageReceiptErrors(res.body, { storage, owner: keys.did, author: keys.did });
  if (e.length) throw new Error(e.join('; '));
  return res.body as unknown as StorageReceipt;
}

/** An author's journal from a mirror: the chain is verified (the author's signatures), placeholders of private records are in their places. */
export async function fetchMirroredLog(ch: Requester, keys: KeyPair, storage: Did, author: Did, anchor?: LogHead): Promise<{ records: SignedRecord[]; head: LogHead | null }> {
  const all: unknown[] = [], copies: unknown[] = [];
  let from = anchor ? anchor.seq + 1 : 0;
  for (;;) {
    const res: Envelope = await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_LOG_GET, body: { author, from_seq: from, limit: 200 } }), MT_STORAGE_LOG_RECORDS);
    const b = res.body as { records?: unknown[]; sealed?: unknown[] } | null;
    const page = b?.records ?? [];
    all.push(...page);
    if (Array.isArray(b?.sealed)) copies.push(...b.sealed);
    if (page.length < 200) break;
    from += page.length;
  }
  const chk = verifyChain(all, anchor ?? undefined);
  if (!chk.ok) throw new Error(`mirror ${storage}: journal ${author} failed verification: ${chk.errors.map(e => e.error).join('; ')}`);
  if (chk.head && chk.head.author !== author) throw new Error('the mirror served the journal of another author');
  // private records addressed to us — from the sealed copies to the places of the placeholders
  const stubs = new Map(all.filter(isRedacted).map(s => [s.seq, entryId(s)] as const));
  const opened = await openSealedCopies(keys, author, stubs, copies);
  const records = [...all.filter(r => !isRedacted(r)) as SignedRecord[], ...opened].sort((a, b) => a.seq - b.seq);
  return { records, head: chk.head };
}

/**
 * Read an author's journal from wherever possible: from the author itself and from its mirrors. The longest verified
 * chain is taken: a mirror may lag behind but cannot forge the author's records. Nowhere available — an error.
 */
export async function fetchLogAny(keys: KeyPair, author: Did, sources: { author?: Requester; mirrors?: { did: Did; channel: Requester }[] }, anchor?: LogHead): Promise<{ records: SignedRecord[]; head: LogHead | null; from: Did | 'author' }> {
  const tries: Promise<{ records: SignedRecord[]; head: LogHead | null; from: Did | 'author' }>[] = [];
  if (sources.author) tries.push(fetchLog(sources.author, keys, author, anchor).then(r => ({ ...r, from: 'author' as const })));
  for (const m of sources.mirrors ?? []) tries.push(fetchMirroredLog(m.channel, keys, m.did, author, anchor).then(r => ({ ...r, from: m.did })));
  const got = (await Promise.allSettled(tries)).flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  if (!got.length) throw new Error(`journal ${author} is unavailable from both the author and the mirrors`);
  return got.sort((a, b) => (b.head?.seq ?? -1) - (a.head?.seq ?? -1))[0]!;
}

const keepOf = (o: KeepOptions): KeepOptions => ({ ...(o.keep ? { keep: o.keep } : {}), ...(o.onDown ? { onDown: o.onDown } : {}), ...(o.onUp ? { onUp: o.onUp } : {}) });

/**
 * Subscription to an author's journal through a mirror: each portion is verified as a continuation of a known head (the
 * author's signatures), foreign and substituted records are an error. This way a million readers go to mirrors and not
 * to the author's node.
 */
export function subscribeMirroredLog(url: string, keys: KeyPair, storage: Did, author: Did, opts: { anchor?: LogHead; onRecords: (r: SignedRecord[]) => void; onError?: (e: Error) => void; onClose?: () => void;
  /** The mirror has ended (the storage term is over): the journal is now to be read from the author or another mirror. */
  onEnded?: (reason: string) => void } & KeepOptions): StreamSubscription & { head(): LogHead | null } {
  let head: LogHead | null = opts.anchor ?? null;
  // placeholders whose sealed copies have not arrived yet: a copy may arrive later than its placeholder
  const stubs = new Map<number, string>();
  let chain = Promise.resolve();
  const sub = subscribeStream(url, keys, storage, MT_STORAGE_LOG_SUBSCRIBE,
    // after a break — from the known head, or earlier if a sealed copy has not arrived yet: it could have been missed
    () => ({ author, from_seq: stubs.keys().next().value ?? (head ? head.seq + 1 : 0) }), {
    ...keepOf(opts),
    onEvent: env => {
      if (env.type === MT_STORAGE_LOG_CLOSED) {
        const c = env.body as { author?: unknown; reason?: unknown } | null;
        if (c?.author !== author) return;
        opts.onEnded?.(typeof c.reason === 'string' ? c.reason : 'closed');
        sub.close();
        return;
      }
      if (env.type !== MT_STORAGE_LOG_PUSH) return;
      const b = env.body as { author?: unknown; records?: unknown[]; sealed?: unknown[] } | null;
      if (b?.author !== author) return;
      const all = (b.records ?? []).filter(e => (e as { seq?: number }).seq !== undefined && (e as { seq: number }).seq > (head?.seq ?? -1));
      let plain: SignedRecord[] = [];
      if (all.length) {
        const chk = verifyChain(all, head ?? undefined);
        if (!chk.ok) { opts.onError?.(new Error(`mirror: the journal does not continue the known history: ${chk.errors.map(e => e.error).join('; ')}`)); sub.close(); return; }
        if (chk.head && chk.head.author !== author) { opts.onError?.(new Error('the mirror served the journal of another author')); sub.close(); return; }
        head = chk.head;
        for (const s of all.filter(isRedacted)) stubs.set(s.seq, entryId(s));
        plain = all.filter(e => !isRedacted(e)) as SignedRecord[];
      }
      const copies = b.sealed;
      // in order: decryption is asynchronous, but records must arrive in journal order
      chain = chain.then(async () => {
        const opened = stubs.size ? await openSealedCopies(keys, author, stubs, copies) : [];
        const out = [...plain, ...opened].sort((x, y) => x.seq - y.seq);
        if (out.length) opts.onRecords(out);
      }).catch(e => opts.onError?.(e as Error));
    },
    ...(opts.onError ? { onError: opts.onError } : {}),
    ...(opts.onClose ? { onClose: opts.onClose } : {}),
  });
  return { ...sub, head: () => head };
}

// ---------- storage contract ----------
/**
 * Payment plan for storage (section 05): the fee for the term goes to the storage at the end of the term if the owner
 * has not opened a dispute; the storage's deposit goes to the owner by the arbiter's ruling (it did not serve the
 * data). If storage has not started by the deadline, everything goes back. Checking is by complaint: the arbiter itself
 * requests the data from the storage (checkStorage), without periodic checks.
 */
export function storagePlan(o: { ledger: Did; currency: string; price: number; stake: number; period_ms: number; start_ms: number }): EscrowPlan {
  const started: Cond = { fact: 'started', by: 'storage' };
  const disputed: Cond = { fact: 'disputed', by: 'owner' };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return { mode: 'escrow', ledger: o.ledger, payer: 'owner', currency: o.currency,
    payouts: [
      { to: 'storage', cap: o.price, release: { any: [{ all: [started, { after: { fact: 'started', by: 'storage', ms: o.period_ms } }, { not: disputed }] }, ruling] },
        amount_from: { fact: 'ruling', by: 'arbiter', field: 'storage' } },
      { to: 'owner', cap: o.stake, from_deposit: 'storage', release: ruling, amount_from: { fact: 'ruling', by: 'arbiter', field: 'owner' },
        cancel: { all: [started, { after: { fact: 'started', by: 'storage', ms: o.period_ms } }, { not: disputed }] } },
    ],
    refund_all: { all: [{ deadline: { ms: o.start_ms } }, { not: started }] } } as unknown as EscrowPlan;
}

/** Checking a storage by complaint (the arbiter, the owner itself): does it serve the file or the journal now. One request, not polling. */
export async function checkStorage(o: { url: string; keys: KeyPair; storage: Did; ch: Requester; blob?: HashId; author?: Did; atLeastSeq?: number }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (o.blob) await getBlob(o.url, o.blob);
    if (o.author) {
      const { head } = await fetchMirroredLog(o.ch, o.keys, o.storage, o.author);
      if (o.atLeastSeq !== undefined && (head?.seq ?? -1) < o.atLeastSeq) return { ok: false, error: `the mirror lags behind: ${head?.seq ?? -1} < ${o.atLeastSeq}` };
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

/** Proofs of storage of a file: past ones at once, new ones at the moment the storage makes them (by event). */
export function subscribePossession(url: string, keys: KeyPair, storage: Did, blob: HashId, onProofs: (p: PossessionProof[]) => void, o: { onClose?: () => void } & KeepOptions = {}): StreamSubscription {
  return subscribeStream(url, keys, storage, MT_STORAGE_POSSESSION_SUBSCRIBE, { blob }, {
    ...keepOf(o),
    onEvent: env => { if (env.type === MT_STORAGE_POSSESSION_PUSH) onProofs(((env.body as { proofs?: PossessionProof[] } | null)?.proofs ?? [])); },
    ...(o.onClose ? { onClose: o.onClose } : {}),
  });
}

const REMOVE_MT = {
  storage: { ask: MT_STORAGE_REMOVE, reply: MT_STORAGE_REMOVED, record: RT_STORAGE_REMOVED, who: 'the storage did not confirm' },
  indexer: { ask: MT_INDEXER_REMOVE, reply: MT_INDEXER_REMOVED, record: RT_INDEXER_REMOVED, who: 'the indexer did not confirm' },
} as const;

/**
 * Hand a court warrant for removal to a storage or an indexer (anyone may deliver it: the warrant is signed by the
 * court). The reply is the addressee's record of its execution in its journal: checked are the addressee's signature
 * and that the record is about this warrant.
 */
export async function removeByWarrant(url: string, keys: KeyPair, to: Did, warrant: Warrant, role: 'storage' | 'indexer' = 'storage'): Promise<SignedRecord> {
  const m = REMOVE_MT[role];
  const r = await request(new HttpChannel(url), keys, createEnvelope(keys, { to, type: m.ask, body: { warrant } as unknown as Json }), m.reply);
  const rec = (r.body as { record?: unknown } | null)?.record as SignedRecord | undefined;
  if (!rec || !verifyRecord(rec).ok || rec.author !== to || rec.type !== m.record || (rec.body as { warrant?: { sig?: string } } | null)?.warrant?.sig !== warrant.sig)
    throw new Error(`${m.who} the removal with its own record`);
  return rec;
}
