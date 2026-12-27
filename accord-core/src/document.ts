// Документы у владельца: запись о человеке или вещи, которую выдают одна или несколько сторон и хранит владелец.
// Ядро не знает, что это за документ (рецепт, запись медкарты, ваучер, гарантийный талон): вид и поля задаёт
// тот, кто выдаёт, своей схемой (мета-схема v0, spec 03). Ядро даёт подписи «поверх», выборочное раскрытие полей,
// предъявление владельцем и метки погашения для сети. spec: 09 §Документы у владельца, ADR 0014
import { assertAccordJson, canonicalBytes, hashId, HASH_ID_RE, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { disclosureDigest, verifyCredentialBundle, type Disclosure, type PresentationBody, type TrustView, type Credential } from './credential.ts';

export const DOCUMENT_SIG_DOMAIN = 'accord/document/v0\n';
/** Владелец забирает свои документы у выдавшего: конверт от владельца, ответ запечатан для него. */
export const MT_DOCUMENT_FETCH = 'accord.document.fetch';
export const MT_DOCUMENTS = 'accord.documents';

/** Сколько раз документ можно погасить и не чаще чем раз в сколько (например, рецепт на несколько выдач). */
export interface DocumentUses { count: number; interval_ms: number }

export interface UnsignedDocument {
  v: 0;
  /** Случайные 16 байт, base64url. */
  id: string;
  /** Вид документа — имя из схемы выдавшего (например, тип записи в его схеме). Ядру он ничего не говорит. */
  type: string;
  /** Схема, по которой записаны поля (id схемы, spec 03); null — без схемы. */
  schema: HashId | null;
  /** Владелец: только он предъявляет документ. */
  holder: Did;
  issued_at: string;
  expires_at: string;
  /** Хеши полей с солью, отсортированы; сами поля — у владельца, показываются выборочно. */
  digests: string[];
  /** Погашение через сеть: null — документ не гасится. */
  uses: DocumentUses | null;
  /**
   * Сколько раз документ можно передать другому владельцу (0 — именной, не передаётся). Передаваемый документ выдаётся
   * на одноразовый ключ владельца и регистрируется в сети; кто держит его сейчас — знает сеть (ключ, не личность).
   */
  transfers: number;
}
/** Подписи по порядку: каждая следующая подписывает документ вместе со всеми предыдущими («поверх»). */
export interface Document extends UnsignedDocument { sigs: { by: Did; sig: string }[] }

const FIELDS = ['v', 'id', 'type', 'schema', 'holder', 'issued_at', 'expires_at', 'digests', 'uses', 'transfers'] as const;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const rand16 = () => toB64u(crypto.getRandomValues(new Uint8Array(16)));
const unsignedOf = (d: UnsignedDocument) => Object.fromEntries(FIELDS.map(k => [k, d[k]])) as unknown as UnsignedDocument;

/** Отпечаток документа без подписей: к нему привязаны метки погашения. */
export const documentDigest = (d: UnsignedDocument): HashId => hashId(unsignedOf(d) as unknown as Json);

function sigBytes(d: UnsignedDocument, prev: { by: Did; sig: string }[]): Uint8Array {
  return concat(utf8(DOCUMENT_SIG_DOMAIN), canonicalBytes({ doc: unsignedOf(d), prev } as unknown as Json));
}

export interface NewDocument {
  type: string; holder: Did; fields: Record<string, Json>; ttlMs: number;
  schema?: HashId | null; uses?: DocumentUses | null; now?: Date;
  /** Сколько раз можно передать (по умолчанию 0 — не передаётся). */
  transfers?: number;
  /** Пустышки: скрывают, сколько полей в документе на самом деле. */
  decoys?: number;
}

/** Составить документ (ещё без подписей) и раскрытия полей — их получит владелец. */
export function draftDocument(input: NewDocument): { document: Document; disclosures: Disclosure[] } {
  assertAccordJson(input.fields, 'fields');
  if (!isDid(input.holder)) throw new Error('holder: did');
  if (input.transfers !== undefined && (!Number.isSafeInteger(input.transfers) || input.transfers < 0)) throw new Error('transfers: целое ≥ 0');
  if (input.uses && (!Number.isSafeInteger(input.uses.count) || input.uses.count < 1 || !Number.isSafeInteger(input.uses.interval_ms) || input.uses.interval_ms < 0)) throw new Error('uses: { count ≥ 1, interval_ms ≥ 0 }');
  const now = input.now ?? new Date();
  const disclosures: Disclosure[] = Object.entries(input.fields).map(([name, value]) => ({ salt: rand16(), name, value }));
  const digests = disclosures.map(disclosureDigest);
  for (let i = 0; i < (input.decoys ?? 0); i++) digests.push(hashId({ decoy: rand16() }));
  digests.sort();
  const document: Document = { v: 0, id: rand16(), type: input.type, schema: input.schema ?? null, holder: input.holder,
    issued_at: now.toISOString(), expires_at: new Date(now.getTime() + input.ttlMs).toISOString(), digests, uses: input.uses ?? null, transfers: input.transfers ?? 0, sigs: [] };
  return { document, disclosures };
}

/**
 * Пачка копий одного документа для несвязываемых предъявлений (spec 09 §Несвязываемость, ADR 0040): каждая копия —
 * на свой одноразовый ключ владельца, со своим id и солью полей; время выдачи округлено до начала суток (UTC), срок —
 * до целых суток, пустышек поровну. Тогда у двух проверяющих, получивших разные копии, общего — только раскрытые поля
 * и подпись выдавшего под каждой копией (у каждой своя).
 */
export function draftDocumentBatch(input: Omit<NewDocument, 'holder'> & { holders: Did[] }): { document: Document; disclosures: Disclosure[] }[] {
  if (!input.holders.length || new Set(input.holders).size !== input.holders.length) throw new Error('holders: разные одноразовые ключи');
  const DAY = 86_400_000, t = (input.now ?? new Date()).getTime();
  const now = new Date(t - (t % DAY)), ttlMs = Math.ceil(input.ttlMs / DAY) * DAY;
  return input.holders.map(holder => draftDocument({ ...input, holder, now, ttlMs, decoys: input.decoys ?? 2 }));
}

/** Подписать документ поверх уже стоящих подписей (врач, затем клиника). */
export function signDocument(keys: KeyPair, d: Document): Document {
  if (d.sigs.some(s => s.by === keys.did)) throw new Error('эта сторона уже подписала документ');
  const sig = toB64u(signBytes(keys, sigBytes(d, d.sigs)));
  return { ...d, sigs: [...d.sigs, { by: keys.did, sig }] };
}

export type DocumentResult = { ok: true; document: Document; signers: Did[] } | { ok: false; errors: string[] };

/** Форма, подписи по порядку, срок. Кто должен подписывать — решает проверяющий (правила сферы). */
export function verifyDocument(raw: unknown, opts: { now?: Date } = {}): DocumentResult {
  const d = raw as Document;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, errors: ['документ: объект'] };
  const errors: string[] = [];
  for (const k of Object.keys(d)) if (![...FIELDS, 'sigs'].includes(k as never)) errors.push(`лишнее поле ${k}`);
  if (d.v !== 0) errors.push('v');
  if (typeof d.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(d.id)) errors.push('id');
  if (typeof d.type !== 'string' || !d.type) errors.push('type');
  if (d.schema !== null && !(typeof d.schema === 'string' && HASH_ID_RE.test(d.schema))) errors.push('schema');
  if (!isDid(d.holder)) errors.push('holder');
  for (const k of ['issued_at', 'expires_at'] as const) if (typeof d[k] !== 'string' || !TIME_RE.test(d[k])) errors.push(k);
  if (!Array.isArray(d.digests) || !d.digests.every(x => typeof x === 'string')) errors.push('digests');
  if (d.uses !== null && !(d.uses && Number.isSafeInteger(d.uses.count) && d.uses.count >= 1 && Number.isSafeInteger(d.uses.interval_ms) && d.uses.interval_ms >= 0)) errors.push('uses');
  if (!Number.isSafeInteger(d.transfers) || d.transfers < 0) errors.push('transfers');
  if (!Array.isArray(d.sigs) || !d.sigs.length) errors.push('sigs: хотя бы одна подпись');
  if (errors.length) return { ok: false, errors };
  for (let i = 0; i < d.sigs.length; i++) {
    const s = d.sigs[i]!;
    let sig: Uint8Array;
    try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: [`подпись ${i + 1}: не base64url`] }; }
    if (!isDid(s.by) || !verifyBytes(s.by, sig, sigBytes(d, d.sigs.slice(0, i)))) return { ok: false, errors: [`подпись ${i + 1}: не сходится`] };
  }
  if (new Set(d.sigs.map(s => s.by)).size !== d.sigs.length) return { ok: false, errors: ['одна сторона подписала дважды'] };
  const now = (opts.now ?? new Date()).getTime();
  if (Date.parse(d.issued_at) > now + 60_000) errors.push('issued_at: из будущего');
  if (Date.parse(d.expires_at) <= now) errors.push('срок документа истёк');
  return errors.length ? { ok: false, errors } : { ok: true, document: d, signers: d.sigs.map(s => s.by) };
}

/**
 * Метка n-го погашения (0, 1, …). Сеть хранит метки и не принимает повтор; по метке нельзя узнать ни документ,
 * ни владельца — её может вычислить только тот, кто видел документ.
 */
export const useTag = (d: UnsignedDocument, n: number): HashId => hashId({ document: documentDigest(d), use: n });

/** Метка передаваемого документа в сети: под ней сеть держит текущего владельца (одноразовый ключ) и число передач. */
/** Метка статуса документа (ADR 0039): по ней подписавший отзывает документ в сети; без документа её не связать с ним. */
export const statusTag = (d: UnsignedDocument): HashId => hashId({ document: documentDigest(d), status: true });
export const holdingTag = (d: UnsignedDocument): HashId => hashId({ document: documentDigest(d), holding: true });

// ---------- доказательство владения (вход по билету и т. п.) ----------

export const HOLDER_PROOF_DOMAIN = 'accord/holder-proof/v0\n';
/** Доказательство владения на сейчас: подпись текущего владельца над меткой документа и временем. Свежее — 5 минут. */
/**
 * for — кому выписан код (тот, кто будет его предъявлять по сети или проверять на входе): переслать чужой код нельзя.
 * challenge — вызов турникета по ближнему каналу (ADR 0027): доказательство годится только на этот вызов.
 */
export interface HolderProof { tag: HashId; at: string; nonce: string; by: Did; for?: Did; challenge?: string; sig: string }
const proofBytes = (p: Omit<HolderProof, 'sig'>) => concat(utf8(HOLDER_PROOF_DOMAIN), canonicalBytes({ tag: p.tag, at: p.at, nonce: p.nonce, by: p.by, ...(p.for ? { for: p.for } : {}), ...(p.challenge !== undefined ? { challenge: p.challenge } : {}) } as unknown as Json));
export function signHolderProof(keys: KeyPair, tag: HashId, now = new Date(), forDid?: Did, challenge?: string): HolderProof {
  const p = { tag, at: now.toISOString(), nonce: rand16(), by: keys.did, ...(forDid ? { for: forDid } : {}), ...(challenge !== undefined ? { challenge } : {}) };
  return { ...p, sig: toB64u(signBytes(keys, proofBytes(p))) };
}
/** Проверить доказательство: подпись, свежесть, что подписал тот, кто держит документ сейчас (по сети). */
export function holderProofErrors(p: unknown, o: { tag: HashId; holder: Did; now?: Date; maxAgeMs?: number; requester?: Did; challenge?: string }): string[] {
  const x = p as HolderProof;
  if (!x || typeof x !== 'object' || typeof x.sig !== 'string' || !isDid(x.by)) return ['доказательство: { tag, at, nonce, by, sig }'];
  if (x.tag !== o.tag) return ['доказательство — для другого документа'];
  if (x.by !== o.holder) return ['подписал не тот, кто держит документ сейчас'];
  if (o.requester && x.for !== o.requester) return ['код выписан не вам'];
  if (o.challenge !== undefined && x.challenge !== o.challenge) return ['доказательство — на другой вызов'];
  const age = (o.now ?? new Date()).getTime() - Date.parse(x.at);
  if (!(age >= -60_000 && age <= (o.maxAgeMs ?? 5 * 60_000))) return ['доказательство устарело — покажите код заново'];
  try { if (!verifyBytes(x.by, fromB64u(x.sig), proofBytes(x))) return ['подпись не сходится']; } catch { return ['подпись не сходится']; }
  return [];
}
/** Строка для передачи по сети и отладки: префикс и base64url. На входе — не картинка, а ближний канал (ADR 0027). */
export const holderProofToQr = (p: HolderProof) => 'accordhold:' + toB64u(utf8(JSON.stringify(p)));
export function holderProofFromQr(s: string): HolderProof {
  if (!s.startsWith('accordhold:')) throw new Error('не код владения');
  return JSON.parse(new TextDecoder().decode(fromB64u(s.slice('accordhold:'.length)))) as HolderProof;
}

// ---------- предъявление ----------

/**
 * Что владелец показывает проверяющему: документ, выбранные поля и паспорта подписавших (с раскрытыми
 * утверждениями — их приложил выдавший). Отправлять в конверте от владельца: подпись конверта доказывает владение.
 */
export interface DocumentPresentation { document: Document; disclosures: Disclosure[]; signers: PresentationBody[] }

/** То, что владелец хранит у себя: документ, все поля и паспорта подписавших. */
export interface HeldDocument { document: Document; disclosures: Disclosure[]; signers: PresentationBody[] }

/** Показать только нужные поля. */
export const presentDocument = (h: HeldDocument, fields: string[]): DocumentPresentation =>
  ({ document: h.document, disclosures: h.disclosures.filter(d => fields.includes(d.name)), signers: h.signers });

export type PresentedDocument =
  | { ok: true; document: Document; fields: Record<string, Json>; signers: { did: Did; kind: Credential['kind']; issuer: Did; claims: Record<string, Json> }[] }
  | { ok: false; errors: string[] };

/**
 * Проверить предъявленный документ: подписи, владелец, срок, поля из документа, паспорт каждого подписавшего
 * (через картину доверия). Какие подписи нужны и какие у подписавших утверждения — решает проверяющий.
 */
export function verifyDocumentPresentation(body: unknown, holder: Did, view: TrustView, opts: { now?: Date; currentHolder?: Did } = {}): PresentedDocument {
  const b = body as Partial<DocumentPresentation> | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.disclosures) || !Array.isArray(b.signers)) return { ok: false, errors: ['ожидается { document, disclosures, signers }'] };
  const v = verifyDocument(b.document, opts);
  if (!v.ok) return v;
  const doc = v.document;
  // передаваемый документ: владелец сейчас — по сети (currentHolder), а не тот, кому выдали
  if ((opts.currentHolder ?? doc.holder) !== holder) return { ok: false, errors: ['документ предъявляет не его владелец'] };
  const digests = new Set(doc.digests), fields: Record<string, Json> = {}, errors: string[] = [];
  for (const x of b.disclosures as Partial<Disclosure>[]) {
    if (!x || typeof x.salt !== 'string' || typeof x.name !== 'string' || !('value' in x)) { errors.push('поле: { salt, name, value }'); continue; }
    if (!digests.has(disclosureDigest(x as Disclosure))) { errors.push(`поле ${x.name}: не из этого документа`); continue; }
    if (x.name in fields) { errors.push(`поле ${x.name}: повтор`); continue; }
    fields[x.name] = x.value as Json;
  }
  const signers: Extract<PresentedDocument, { ok: true }>['signers'] = [];
  for (const did of v.signers) {
    const sb = (b.signers as PresentationBody[]).find(s => s?.credential?.subject === did);
    if (!sb) { errors.push(`нет паспорта подписавшего ${did.slice(0, 24)}…`); continue; }
    const cr = verifyCredentialBundle(sb, did, view, opts.now ? { now: opts.now } : {});
    if (!cr.ok) { errors.push(`паспорт подписавшего ${did.slice(0, 24)}…: ${cr.errors.join('; ')}`); continue; }
    signers.push({ did, kind: cr.credential.kind, issuer: cr.credential.issuer, claims: cr.claims });
  }
  return errors.length ? { ok: false, errors } : { ok: true, document: doc, fields, signers };
}
