// Аудит по ордеру (spec 11, ADR 0023): данные, которые можно открыть только вместе k из n органов, и только то, что
// названо в ордере. Мастер-ключа нет: у каждой копии свой ключ, разделённый по Шамиру между органами; доля каждого
// органа зашифрована для него гибридным согласованием ядра (X25519 + ML-KEM-1024). Открыть одну копию — собрать k долей
// именно этой копии; другие копии остаются закрытыми.
import { canonicalBytes, hashId, type HashId, type Json } from './canonical.ts';
import { isDid, kemEncap, kemDecapAll, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const AUDIT_ALG = 'shamir-gf256+x25519-mlkem1024+aes256gcm';
const AAD = utf8('accord/audit/v1');
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

// ---------- Шамир над GF(256) (многочлен 0x11b), побайтно ----------
const EXP = new Uint8Array(510), LOG = new Uint8Array(256);
// образующая 3: x·3 = x ⊕ xtime(x), xtime — умножение на 2 с приведением по 0x11b
(() => { let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x ^= ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 0xff; } for (let i = 255; i < 510; i++) EXP[i] = EXP[i - 255]!; })();
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);
const div = (a: number, b: number) => { if (b === 0) throw new RangeError('деление на 0'); return a === 0 ? 0 : EXP[LOG[a]! + 255 - LOG[b]!]!; };

/** Разделить секрет на n долей, любые k восстанавливают его, меньше k — ничего не говорят. x долей — 1..n. */
export function splitSecret(secret: Uint8Array, n: number, k: number): { x: number; y: Uint8Array }[] {
  if (!(Number.isInteger(k) && Number.isInteger(n) && k >= 1 && k <= n && n <= 255)) throw new RangeError('нужно 1 ≤ k ≤ n ≤ 255');
  const coef = Array.from({ length: secret.length }, (_, i) => [secret[i]!, ...rand(k - 1)]);
  return Array.from({ length: n }, (_, j) => {
    const x = j + 1, y = new Uint8Array(secret.length);
    for (let i = 0; i < secret.length; i++) { let v = 0; for (let d = k - 1; d >= 0; d--) v = mul(v, x) ^ coef[i]![d]!; y[i] = v; }
    return { x, y };
  });
}

/** Восстановить секрет по k (или больше) разным долям — интерполяция Лагранжа в нуле. */
export function combineShares(shares: { x: number; y: Uint8Array }[]): Uint8Array {
  if (!shares.length || new Set(shares.map(s => s.x)).size !== shares.length) throw new Error('нужны разные доли');
  const len = shares[0]!.y.length, out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    let v = 0;
    for (const a of shares) {
      let num = 1, den = 1;
      for (const b of shares) if (b.x !== a.x) { num = mul(num, b.x); den = mul(den, a.x ^ b.x); }
      v ^= mul(a.y[i]!, div(num, den));
    }
    out[i] = v;
  }
  return out;
}

// ---------- пороговое запечатывание ----------
export interface AuditShare { to: Did; x: number; epk: string; kct: string; nonce: string; ct: string }
/** Копия для аудита: данные под ключом K, K разделён на доли органов (k из n). */
export interface AuditSealed { v: 1; alg: typeof AUDIT_ALG; k: number; shares: AuditShare[]; nonce: string; ct: string }

const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;
async function aes(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, decrypt = false): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', buf(key), 'AES-GCM', false, [decrypt ? 'decrypt' : 'encrypt']);
  const p = { name: 'AES-GCM', iv: buf(nonce), additionalData: buf(AAD) };
  return new Uint8Array(decrypt ? await crypto.subtle.decrypt(p, k, buf(data)) : await crypto.subtle.encrypt(p, k, buf(data)));
}

/** Запечатать значение для органов: открыть смогут только k из них вместе. Ключи органов должны быть известны. */
export async function sealForAudit(value: Json, members: Did[], k: number): Promise<AuditSealed> {
  if (!members.length || !members.every(isDid) || new Set(members).size !== members.length) throw new TypeError('органы — разные did');
  const key = rand(32), nonce = rand(12);
  const ct = await aes(key, nonce, canonicalBytes(value));
  const parts = splitSecret(key, members.length, k);
  const shares = await Promise.all(members.map(async (to, i) => {
    const { capsule, key: kk } = kemEncap(to, 'audit-share'), n = rand(12);
    return { to, x: parts[i]!.x, ...capsule, nonce: toB64u(n), ct: toB64u(await aes(kk, n, parts[i]!.y)) };
  }));
  return { v: 1, alg: AUDIT_ALG, k, shares, nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Ошибки строения копии: органы — ровно эти и в этом порядке, порог — этот. Расшифровку не проверяет (нечем). */
export function auditSealedErrors(raw: unknown, members: Did[], k: number): string[] {
  const s = raw as AuditSealed;
  if (!s || typeof s !== 'object' || s.v !== 1 || s.alg !== AUDIT_ALG) return ['копия для аудита: { v: 1, alg, k, shares, nonce, ct }'];
  if (s.k !== k) return [`копия для аудита: порог должен быть ${k}`];
  if (!Array.isArray(s.shares) || s.shares.length !== members.length || s.shares.some((x, i) => x?.to !== members[i] || x.x !== i + 1)) return ['копия для аудита: доли — каждому органу по порядку'];
  const b64 = (v: unknown, max: number) => typeof v === 'string' && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
  if (!s.shares.every(x => b64(x.epk, 64) && b64(x.kct, 4096) && b64(x.nonce, 32) && b64(x.ct, 128))) return ['копия для аудита: доля испорчена'];
  if (!b64(s.nonce, 32) || !b64(s.ct, 65_536)) return ['копия для аудита: данные'];
  return [];
}

/** Доля органа: орган расшифровывает свою долю ключа этой копии (сам по себе ключ не узнаёт). */
export async function openAuditShare(s: AuditSealed, keys: KeyPair): Promise<{ x: number; y: string }> {
  const sh = s.shares.find(x => x.to === keys.did);
  if (!sh) throw new Error('в этой копии нет нашей доли');
  for (const kk of kemDecapAll(keys, sh, 'audit-share')) {
    try { return { x: sh.x, y: toB64u(await aes(kk, fromB64u(sh.nonce), fromB64u(sh.ct), true)) }; } catch { /* не этот набор ключей */ }
  }
  throw new Error('нашу долю не открыть');
}

/** Открыть копию по k долям. Меньше k или чужие доли — ошибка расшифровки. */
export async function openAudit(s: AuditSealed, shares: { x: number; y: string }[]): Promise<Json> {
  if (shares.length < s.k) throw new Error(`нужно ${s.k} долей, есть ${shares.length}`);
  const key = combineShares(shares.slice(0, s.k).map(x => ({ x: x.x, y: fromB64u(x.y) })));
  try { return JSON.parse(new TextDecoder().decode(await aes(key, fromB64u(s.nonce), fromB64u(s.ct), true))) as Json; }
  catch { throw new Error('доли не сходятся: копию не открыть'); }
}

// ---------- ордер ----------
/**
 * Ордер — подписанное решение того, кому орган доверяет выдавать ордера (суд): что открыть (scope), зачем, кому отдать
 * доли (to) и до какого срока. Органы раскрывают свои доли только по ордеру и записывают каждое раскрытие в свой журнал.
 */
/** Что открыть: операции сделки, операции по id или найти операции человека (person — только поиск, без открытия). */
/** remove — удалить по решению суда (spec 13 §Удаление по решению суда): файлы по отпечатку, записи журнала author по id. */
/**
 * Что разрешает ордер: открыть сделку, операции или операции человека (аудит), удалить файлы и записи (хранилище) или
 * order — предписать адресату действие над объектом в пользу участника (например, реестру — обращение взыскания).
 * Смысл действия задаёт адресат и его сфера; ядро проверяет только строение и подпись.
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
/** Запись органа о раскрытии в его журнале: по какому ордеру, кому, сколько копий. Сами данные — не в записи. */
export const RT_AUDIT_DISCLOSED = 'audit.disclosed';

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
  if (w.v !== 0 || typeof w.id !== 'string' || !isDid(w.issuer) || !isDid(w.to)) e.push('ордер: v, id, issuer, to');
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
    || (txs !== undefined && (!Array.isArray(txs) || !txs.length || txs.length > 100 || !txs.every(t => typeof t === 'string'))) || !rmOk || !orderOk) e.push('ордер: scope — одно из escrow, txs (до 100), person, remove { blobs, records + author } (до 100), order { action, object, for? }');
  if (typeof w.reason !== 'string' || !w.reason.trim()) e.push('ордер: reason — основание');
  if (Number.isNaN(Date.parse(w.issued_at)) || Number.isNaN(Date.parse(w.expires_at)) || Date.parse(w.expires_at) <= Date.parse(w.issued_at)) e.push('ордер: сроки');
  return e;
}

/** Проверить ордер: строение, подпись выдавшего, срок. Кому орган доверяет выдавать ордера — решает сам орган. */
export function verifyWarrant(raw: unknown, opts: { now?: Date } = {}): { ok: true; warrant: Warrant; id: HashId } | { ok: false; errors: string[] } {
  const w = raw as Warrant;
  if (!w || typeof w !== 'object' || typeof w.sig !== 'string') return { ok: false, errors: ['ордер: нет подписи'] };
  const e = warrantErrors(w);
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(w.sig); } catch { return { ok: false, errors: ['ордер: подпись не base64url'] }; }
  if (!verifyBytes(w.issuer, sig, warrantBytes(w), { at: w.issued_at })) return { ok: false, errors: ['ордер: подпись не сходится'] };
  const now = (opts.now ?? new Date()).getTime();
  if (Date.parse(w.expires_at) < now) return { ok: false, errors: ['ордер просрочен'] };
  if (Date.parse(w.issued_at) > now + 60_000) return { ok: false, errors: ['ордер из будущего'] };
  return { ok: true, warrant: w, id: warrantId(w) };
}

// ---------- метка операции: поиск операций человека по ордеру (spec 11 §Поиск по человеку, ADR 0051) ----------
// Каждый орган i выдаёт человеку его ключ метки h_i = HMAC(секрет органа, did). Для каждого набора S из k органов ключ
// набора T_S = H(h_i, i ∈ S). Кошелёк ставит на операцию метку { r, t_S = HMAC(T_S, r) } — случайную: посторонний не
// свяжет две операции одного человека, а один орган не знает чужих h_j. По ордеру на человека k органов отдают свои h_i
// тому, кого назвал ордер: он собирает T_S и находит метки человека, не открывая ни одной копии.
export const MT_AUDIT_TAGKEY = 'audit.tagkey';
const TAG_SECRET = utf8('accord/audit-tag-secret/v0\n'), TAG_KEY = utf8('accord/audit-tag/v0\n'), TAG_SET = utf8('accord/audit-tag-set/v0\n');
const TAG_LEN = 16;

/** Ключ метки человека у органа: от первого набора ключей органа (смена ключей его не меняет). */
export function auditTagKey(authority: KeyPair, did: Did): string {
  const secret = sha256(concat(TAG_SECRET, authority.origin ?? authority.secretKey));
  return toB64u(hmac(sha256, secret, concat(TAG_KEY, utf8(did))));
}
/** Наборы из k органов среди n, по возрастанию номеров (номер — порядок органа в генезисе). */
export function tagSubsets(n: number, k: number): number[][] {
  const out: number[][] = [];
  const go = (start: number, cur: number[]) => { if (cur.length === k) { out.push(cur); return; } for (let i = start; i < n; i++) go(i + 1, [...cur, i]); };
  go(0, []);
  return out;
}
const setKey = (hs: string[]) => sha256(concat(TAG_SET, ...hs.map(fromB64u)));
export interface AuditTag { r: string; t: string[] }

/** Метка операции: ключи метки человека у всех n органов (по порядку), порог k. */
export function makeAuditTag(keys: string[], k: number): AuditTag {
  const r = rand(TAG_LEN);
  return { r: toB64u(r), t: tagSubsets(keys.length, k).map(S => toB64u(hmac(sha256, setKey(S.map(i => keys[i]!)), r).slice(0, TAG_LEN))) };
}
/** Строение метки: случайное и по метке на каждый набор из k органов. Верна ли метка — сеть проверить не может. */
export function auditTagErrors(raw: unknown, n: number, k: number): string[] {
  const t = raw as AuditTag;
  const b = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v);
  if (!t || typeof t !== 'object' || !b(t.r) || !Array.isArray(t.t) || t.t.length !== tagSubsets(n, k).length || !t.t.every(b)) return ['метка операции: { r, t[] } — по метке на каждый набор органов'];
  return [];
}
/**
 * Найти метки человека: given — ключи метки, полученные по ордеру, { номер органа → h_i } (нужно k). Возвращает,
 * какие из меток — его.
 */
export function tagFinder(given: Record<number, string>, n: number, k: number): ((tag: AuditTag) => boolean) | null {
  const subsets = tagSubsets(n, k);
  const s = subsets.findIndex(S => S.every(i => given[i] !== undefined));
  if (s < 0) return null;
  const T = setKey(subsets[s]!.map(i => given[i]!));
  return tag => { try { return toB64u(hmac(sha256, T, fromB64u(tag.r)).slice(0, TAG_LEN)) === tag.t[s]; } catch { return false; } };
}
