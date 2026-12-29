// Audit by warrant (spec 11, ADR 0023): data that can be opened only by k of n auditors together, and only what the
// warrant names. There is no master key: each copy has its own key, split between the auditors by Shamir; each
// auditor's share is encrypted for it with the core's hybrid key agreement (X25519 + ML-KEM-1024). To open one copy is
// to collect k shares of that very copy; other copies stay closed.
import { canonicalBytes, hashId, type HashId, type Json } from './canonical.ts';
import { isDid, kemEncap, kemDecapAll, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const AUDIT_ALG = 'shamir-gf256+x25519-mlkem1024+aes256gcm';
const aad = (context: string) => utf8(`accord/audit/v2\n${context}`);
const shareHash = (context: string, x: number, y: Uint8Array) => toB64u(sha256(concat(utf8(`accord/audit-share/v2\n${context}\n${x}\n`), y)));
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

// ---------- Shamir over GF(256) (polynomial 0x11b), byte by byte ----------
// The bytes of the secret do not choose memory addresses or branches: no tables.
const mul = (a: number, b: number): number => {
  let r = 0;
  for (let i = 0; i < 8; i++) { r ^= a & -(b & 1); a = ((a << 1) ^ (0x11b & -(a >> 7))) & 0xff; b >>= 1; }
  return r;
};
const inv = (a: number): number => { if (a === 0) throw new RangeError('division by 0'); let r = 1; for (let i = 0; i < 254; i++) r = mul(r, a); return r; };   // a^254; a is a public share number

/** Split a secret into n shares; any k restore it, fewer than k say nothing. The x of the shares is 1..n. */
export function splitSecret(secret: Uint8Array, n: number, k: number): { x: number; y: Uint8Array }[] {
  if (!(Number.isInteger(k) && Number.isInteger(n) && k >= 1 && k <= n && n <= 255)) throw new RangeError('1 ≤ k ≤ n ≤ 255 is required');
  const coef = Array.from({ length: secret.length }, (_, i) => [secret[i]!, ...rand(k - 1)]);
  return Array.from({ length: n }, (_, j) => {
    const x = j + 1, y = new Uint8Array(secret.length);
    for (let i = 0; i < secret.length; i++) { let v = 0; for (let d = k - 1; d >= 0; d--) v = mul(v, x) ^ coef[i]![d]!; y[i] = v; }
    return { x, y };
  });
}

/** Restore the secret from k (or more) different shares — Lagrange interpolation at zero. */
export function combineShares(shares: { x: number; y: Uint8Array }[]): Uint8Array {
  if (!shares.length || new Set(shares.map(s => s.x)).size !== shares.length) throw new Error('the shares must be different');
  const len = shares[0]!.y.length, out = new Uint8Array(len);
  if (shares.some(s => s.y.length !== len || !Number.isInteger(s.x) || s.x < 1 || s.x > 255)) throw new Error('the shares do not match each other');
  const weight = shares.map(a => shares.reduce((w, b) => b.x === a.x ? w : mul(w, mul(b.x, inv(a.x ^ b.x))), 1));
  for (let i = 0; i < len; i++) {
    let v = 0;
    shares.forEach((a, j) => { v ^= mul(a.y[i]!, weight[j]!); });
    out[i] = v;
  }
  return out;
}

// ---------- threshold sealing ----------
/** h — commitment to the share: a wrong share is recognized at once and whose it is, without spoiling the opening. */
export interface AuditShare { to: Did; x: number; h: string; epk: string; kct: string; nonce: string; ct: string }
/**
 * Audit copy: data under key K, K split into shares of the auditors (k of n). It is sealed for a context — the transaction it belongs
 * to (spec 11 §Audit copy): moved to another transaction, it does not open. Nobody can see before a warrant that the content is
 * true: the wallet is answerable for that, and an opened copy MUST be compared with the transaction.
 */
export interface AuditSealed { v: 1; alg: typeof AUDIT_ALG; k: number; shares: AuditShare[]; nonce: string; ct: string }

const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;
async function aes(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, context: string, decrypt = false): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', buf(key), 'AES-GCM', false, [decrypt ? 'decrypt' : 'encrypt']);
  const p = { name: 'AES-GCM', iv: buf(nonce), additionalData: buf(aad(context)) };
  return new Uint8Array(decrypt ? await crypto.subtle.decrypt(p, k, buf(data)) : await crypto.subtle.encrypt(p, k, buf(data)));
}

/** Seal a value for the auditors: only k of them together can open it. The auditors' keys must be known. */
export async function sealForAudit(value: Json, members: Did[], k: number, context: string): Promise<AuditSealed> {
  if (!members.length || !members.every(isDid) || new Set(members).size !== members.length) throw new TypeError('the auditors must be different dids');
  const key = rand(32), nonce = rand(12);
  const ct = await aes(key, nonce, canonicalBytes(value), context);
  const parts = splitSecret(key, members.length, k);
  const shares = await Promise.all(members.map(async (to, i) => {
    const { capsule, key: kk } = kemEncap(to, 'audit-share'), n = rand(12);
    return { to, x: parts[i]!.x, h: shareHash(context, parts[i]!.x, parts[i]!.y), ...capsule, nonce: toB64u(n), ct: toB64u(await aes(kk, n, parts[i]!.y, context)) };
  }));
  return { v: 1, alg: AUDIT_ALG, k, shares, nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Errors in the structure of a copy: the auditors are exactly these and in this order, the threshold is this one. Does not check decryption (nothing to do it with). */
export function auditSealedErrors(raw: unknown, members: Did[], k: number): string[] {
  const s = raw as AuditSealed;
  if (!s || typeof s !== 'object' || s.v !== 1 || s.alg !== AUDIT_ALG) return ['audit copy: { v: 1, alg, k, shares, nonce, ct }'];
  if (s.k !== k) return [`audit copy: the threshold must be ${k}`];
  if (!Array.isArray(s.shares) || s.shares.length !== members.length || s.shares.some((x, i) => x?.to !== members[i] || x.x !== i + 1)) return ['audit copy: one share per auditor, in order'];
  const b64 = (v: unknown, max: number) => typeof v === 'string' && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
  if (!s.shares.every(x => b64(x.h, 43) && b64(x.epk, 64) && b64(x.kct, 4096) && b64(x.nonce, 32) && b64(x.ct, 128))) return ['audit copy: a share is corrupted'];
  if (!b64(s.nonce, 32) || !b64(s.ct, 65_536)) return ['audit copy: data'];
  return [];
}

/** An auditor's share: the auditor decrypts its share of this copy's key (it does not learn the key itself). */
export async function openAuditShare(s: AuditSealed, keys: KeyPair, context: string): Promise<{ x: number; y: string }> {
  const sh = s.shares.find(x => x.to === keys.did);
  if (!sh) throw new Error('this copy has no share of ours');
  for (const kk of kemDecapAll(keys, sh, 'audit-share')) {
    let y: Uint8Array;
    try { y = await aes(kk, fromB64u(sh.nonce), fromB64u(sh.ct), context, true); } catch { continue; /* not this key set */ }
    if (shareHash(context, sh.x, y) !== sh.h) throw new Error('our share is not the one committed to in the copy');
    return { x: sh.x, y: toB64u(y) };
  }
  throw new Error('our share cannot be opened');
}

/** Whether a share is the one the copy commits to. */
export function auditShareOk(s: AuditSealed, share: { x: number; y: string }, context: string): boolean {
  const sh = s.shares.find(x => x.x === share?.x);
  try { return !!sh && shareHash(context, share.x, fromB64u(share.y)) === sh.h; } catch { return false; }
}
/** Open a copy with k shares; wrong ones are set aside, so one bad auditor does not prevent the others from opening it. */
export async function openAudit(s: AuditSealed, shares: { x: number; y: string }[], context: string): Promise<Json> {
  const good = [...new Map(shares.filter(x => auditShareOk(s, x, context)).map(x => [x.x, x])).values()];
  if (good.length < s.k) throw new Error(`right shares required: ${s.k}, available: ${good.length} of ${shares.length} given`);
  const key = combineShares(good.slice(0, s.k).map(x => ({ x: x.x, y: fromB64u(x.y) })));
  try { return JSON.parse(new TextDecoder().decode(await aes(key, fromB64u(s.nonce), fromB64u(s.ct), context, true))) as Json; }
  catch { throw new Error('the copy cannot be opened: it is corrupted or belongs to another transaction'); }
}

// ---------- warrant ----------
/**
 * A warrant is a signed decision of whoever the auditor trusts to issue warrants (a court): what to open (scope), why,
 * whom to give the shares (to) and until when. Auditors disclose their shares only by a warrant and record every
 * disclosure in their journal.
 */
/** What to open: a deal's transactions, transactions by id, or find a person's transactions (person — search only, no opening). */
/** remove — delete by court decision (spec 13 §Removal by court decision): files by digest, records of the author's journal by id. */
/**
 * What a warrant permits: open a deal, transactions or a person's transactions (audit), delete files and records
 * (storage), or order — instruct the addressee to act on an object in favor of a participant (for example, a registry —
 * to foreclose). The meaning of the action is set by the addressee and its sphere; the core checks only the structure
 * and the signature.
 */
export interface WarrantOrder { action: string; object: string; for?: Did; data?: Json }
export interface WarrantScope { escrow?: string; txs?: HashId[]; person?: Did; remove?: { blobs?: string[]; records?: string[]; author?: Did }; order?: WarrantOrder }
export interface UnsignedWarrant { v: 0; id: string; issuer: Did; to: Did; scope: WarrantScope; reason: string; issued_at: string; expires_at: string }
export interface Warrant extends UnsignedWarrant { sig: string }

const WARRANT_DOMAIN = utf8('accord/warrant/v0\n');
const WFIELDS = ['v', 'id', 'issuer', 'to', 'scope', 'reason', 'issued_at', 'expires_at'] as const;
const warrantBytes = (w: UnsignedWarrant) => { const u: Record<string, unknown> = {}; for (const f of WFIELDS) u[f] = w[f]; return concat(WARRANT_DOMAIN, canonicalBytes(u as Json)); };
export const warrantId = (w: Warrant): HashId => hashId(w as unknown as Json);

export const MT_AUDIT_DISCLOSE = 'audit.disclose';
export const MT_AUDIT_SHARES = 'audit.shares';
/** The auditor's record of a disclosure in its journal: by which warrant, to whom, how many copies. The data itself is not in the record. */
export const RT_AUDIT_DISCLOSED = 'audit.disclosed';
/** The court's record of a document it has annulled (ADR 0160): the status mark and the number of the case, not the document. */
export const RT_COURT_ANNULLED = 'court.annulled';

export function signWarrant(keys: KeyPair, input: { to: Did; scope: WarrantScope; reason: string; ttlMs: number; now?: Date }): Warrant {
  const now = input.now ?? new Date();
  const u: UnsignedWarrant = { v: 0, id: toB64u(rand(16)), issuer: keys.did, to: input.to, scope: input.scope, reason: input.reason,
    issued_at: now.toISOString(), expires_at: new Date(now.getTime() + input.ttlMs).toISOString() };
  const e = warrantErrors(u);
  if (e.length) throw new TypeError(e.join('; '));
  return { ...u, sig: toB64u(signBytes(keys, warrantBytes(u))) };
}

function warrantErrors(w: UnsignedWarrant): string[] {
  const e: string[] = [];
  if (w.v !== 0 || typeof w.id !== 'string' || !isDid(w.issuer) || !isDid(w.to)) e.push('warrant: v, id, issuer, to');
  const sc = w.scope as WarrantScope | undefined;
  const txs = sc?.txs;
  const kinds = sc && typeof sc === 'object' ? [sc.escrow, txs, sc.person, sc.remove, sc.order].filter(x => x !== undefined).length : 0;
  const od = sc?.order;
  const orderOk = od === undefined || (typeof od === 'object' && od !== null && typeof od.action === 'string' && /^[a-z][a-z0-9_.]{0,63}$/.test(od.action)
    && typeof od.object === 'string' && od.object.length >= 1 && od.object.length <= 256 && (od.for === undefined || isDid(od.for)));
  const rm = sc?.remove, ids = (x: unknown) => x === undefined || (Array.isArray(x) && x.every(i => typeof i === 'string' && /^sha256:[0-9a-f]{64}$/.test(i)));
  const rmOk = rm === undefined || (typeof rm === 'object' && rm !== null && ids(rm.blobs) && ids(rm.records) && (rm.records === undefined || isDid(rm.author))
    && (rm.blobs?.length ?? 0) + (rm.records?.length ?? 0) >= 1 && (rm.blobs?.length ?? 0) + (rm.records?.length ?? 0) <= 100);
  if (!sc || typeof sc !== 'object' || kinds !== 1 || (sc.escrow !== undefined && typeof sc.escrow !== 'string') || (sc.person !== undefined && !isDid(sc.person))
    || (txs !== undefined && (!Array.isArray(txs) || !txs.length || txs.length > 100 || !txs.every(t => typeof t === 'string'))) || !rmOk || !orderOk) e.push('warrant: scope is one of escrow, txs (up to 100), person, remove { blobs, records + author } (up to 100), order { action, object, for? }');
  if (typeof w.reason !== 'string' || !w.reason.trim()) e.push('warrant: reason is required');
  if (!isTime(w.issued_at) || !isTime(w.expires_at) || Date.parse(w.expires_at) <= Date.parse(w.issued_at)) e.push('warrant: dates');
  return e;
}

/** Verify a warrant: structure, issuer's signature, validity period. Whom an auditor trusts to issue warrants is its own decision. */
export function verifyWarrant(raw: unknown, opts: { now?: Date } = {}): { ok: true; warrant: Warrant; id: HashId } | { ok: false; errors: string[] } {
  const w = raw as Warrant;
  if (!w || typeof w !== 'object' || typeof w.sig !== 'string') return { ok: false, errors: ['warrant: no signature'] };
  const e = warrantErrors(w);
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(w.sig); } catch { return { ok: false, errors: ['warrant: signature is not base64url'] }; }
  if (!verifyBytes(w.issuer, sig, warrantBytes(w), { at: w.issued_at })) return { ok: false, errors: ['warrant: the signature does not match'] };
  const now = (opts.now ?? new Date()).getTime();
  if (Date.parse(w.expires_at) < now) return { ok: false, errors: ['the warrant has expired'] };
  if (Date.parse(w.issued_at) > now + 60_000) return { ok: false, errors: ['the warrant is from the future'] };
  return { ok: true, warrant: w, id: warrantId(w) };
}

// ---------- audit tag: finding a person's transactions by warrant (spec 11 §Search by person, ADR 0051) ----------
// Each auditor i issues the person a tag key h_i = HMAC(auditor's secret, did). For each set S of k auditors the set
// key is T_S = H(h_i, i ∈ S). The wallet puts a tag { r, t_S = HMAC(T_S, r) } on a transaction — a random one: an
// outsider cannot link two transactions of one person, and a single auditor does not know the others' h_j. By a warrant
// for a person, k auditors give their h_i to whoever the warrant names: it assembles T_S and finds the person's tags
// without opening a single copy.
export const MT_AUDIT_TAGKEY = 'audit.tagkey';
const TAG_SECRET = utf8('accord/audit-tag-secret/v0\n'), TAG_KEY = utf8('accord/audit-tag/v0\n'), TAG_SET = utf8('accord/audit-tag-set/v0\n');
const TAG_LEN = 16;

/**
 * A person's tag key at an auditor. It belongs to one key set of the auditor (set — its number, by default the current one): after a rotation
 * people get new keys, and whoever learned a former secret of the auditor cannot make the new ones.
 */
export function auditTagKey(authority: KeyPair, did: Did, set = authority.gen): string {
  const own = set === authority.gen ? authority.secretKey : authority.previous[set];
  if (!own) throw new Error(`the auditor has no key set ${set}`);
  return toB64u(hmac(sha256, sha256(concat(TAG_SECRET, own)), concat(TAG_KEY, utf8(did))));
}
/** A tag key and the number of the auditor's key set it belongs to. */
export interface TagKey { key: string; set: number }
/** Sets of k auditors out of n, in ascending order of numbers (a number is the auditor's position in the genesis). */
export function tagSubsets(n: number, k: number): number[][] {
  const out: number[][] = [];
  const go = (start: number, cur: number[]) => { if (cur.length === k) { out.push(cur); return; } for (let i = start; i < n; i++) go(i + 1, [...cur, i]); };
  go(0, []);
  return out;
}
const setKey = (hs: string[]) => sha256(concat(TAG_SET, ...hs.map(fromB64u)));
/** r — a random value, t — one tag per set of k auditors, g — for each auditor the number of its key set the person's tag key belongs to. */
export interface AuditTag { r: string; t: string[]; g: number[] }

/** Audit tag: the person's tag keys at all n auditors (in order), threshold k. */
export function makeAuditTag(keys: TagKey[], k: number): AuditTag {
  const r = rand(TAG_LEN);
  return { r: toB64u(r), t: tagSubsets(keys.length, k).map(S => toB64u(hmac(sha256, setKey(S.map(i => keys[i]!.key)), r).slice(0, TAG_LEN))), g: keys.map(x => x.set) };
}
/** Structure of a tag: a random value, one tag per set of k auditors, the auditors' key set numbers. The network cannot check whether the tag is correct. */
export function auditTagErrors(raw: unknown, n: number, k: number): string[] {
  const t = raw as AuditTag;
  const b = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v);
  if (!t || typeof t !== 'object' || Object.keys(t).length !== 3 || !b(t.r) || !Array.isArray(t.t) || t.t.length !== tagSubsets(n, k).length || !t.t.every(b)
    || !Array.isArray(t.g) || t.g.length !== n || !t.g.every(x => Number.isSafeInteger(x) && x >= 0)) return ['audit tag: { r, t[], g[] } — one tag per set of auditors, a key set number per auditor'];
  return [];
}
/**
 * Find a person's tags: given — tag keys obtained by warrant, { auditor number → its keys, by key set number } (k auditors are needed).
 * Returns which of the tags are this person's.
 */
export function tagFinder(given: Record<number, string[]>, n: number, k: number): ((tag: AuditTag) => boolean) | null {
  const subsets = tagSubsets(n, k);
  const s = subsets.findIndex(S => S.every(i => given[i] !== undefined));
  if (s < 0) return null;
  const S = subsets[s]!, known = new Map<string, Uint8Array | null>();
  return tag => {
    try {
      const at = S.map(i => tag.g[i]).join();
      let T = known.get(at);
      if (T === undefined) { const hs = S.map(i => given[i]![tag.g[i]!]); known.set(at, T = hs.every(h => typeof h === 'string') ? setKey(hs as string[]) : null); }
      return !!T && toB64u(hmac(sha256, T, fromB64u(tag.r)).slice(0, TAG_LEN)) === tag.t[s];
    } catch { return false; }
  };
}
