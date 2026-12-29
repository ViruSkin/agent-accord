// Holder documents: a record about a person or a thing, issued by one or more parties and kept by its holder. The core
// does not know what the document is (a prescription, a health card entry, a voucher, a warranty slip): the kind and
// the fields are set by the issuer in its schema (meta-schema v0, spec 03). The core provides signatures "on top",
// selective disclosure of fields, presentation by the holder and use marks for the network. spec: 09 §Holder documents,
// ADR 0014
import { assertAccordJson, canonicalBytes, hashId, HASH_ID_RE, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { disclosureDigest, verifyCredentialBundle, type Disclosure, type PresentationBody, type TrustView, type Credential } from './credential.ts';

export const DOCUMENT_SIG_DOMAIN = 'accord/document/v0\n';
/** The holder collects its documents from the issuer: an envelope from the holder, the response is sealed for it. */
export const MT_DOCUMENT_FETCH = 'accord.document.fetch';
export const MT_DOCUMENTS = 'accord.documents';

/** How many times the document can be used and the minimum interval between uses (for example, a prescription for several dispensings). */
export interface DocumentUses { count: number; interval_ms: number }

export interface UnsignedDocument {
  v: 0;
  /** Random 16 bytes, base64url. */
  id: string;
  /** Document kind — a name from the issuer's schema (for example, a record type in its schema). It means nothing to the core. */
  type: string;
  /** The schema the fields follow (schema id, spec 03); null — no schema. */
  schema: HashId | null;
  /** Holder: only it presents the document. */
  holder: Did;
  issued_at: string;
  expires_at: string;
  /** Salted hashes of the fields, sorted; the fields themselves are with the holder and shown selectively. */
  digests: string[];
  /** Use through the network: null — the document is not used up. */
  uses: DocumentUses | null;
  /**
   * How many times the document can be transferred to another holder (0 — registered to one holder, not transferable).
   * A transferable document is issued to the holder's one-time key and registered in the network; the network knows who
   * holds it now (a key, not a person).
   */
  transfers: number;
  /** Under whose courts the document is (the code of a jurisdiction of the network, spec 11): they may annul it as well as the signers (ADR 0160). Absent — only the signers. */
  jurisdiction?: string;
}
/** Signatures in order: each next one signs the document together with all previous ones ("on top"). */
export interface Document extends UnsignedDocument { sigs: { by: Did; sig: string }[] }

const FIELDS = ['v', 'id', 'type', 'schema', 'holder', 'issued_at', 'expires_at', 'digests', 'uses', 'transfers'] as const;
const rand16 = () => toB64u(crypto.getRandomValues(new Uint8Array(16)));
const unsignedOf = (d: UnsignedDocument) => ({ ...Object.fromEntries(FIELDS.map(k => [k, d[k]])), ...(d.jurisdiction === undefined ? {} : { jurisdiction: d.jurisdiction }) }) as unknown as UnsignedDocument;

/** Digest of the document without signatures: use marks are bound to it. */
export const documentDigest = (d: UnsignedDocument): HashId => hashId(unsignedOf(d) as unknown as Json);

function sigBytes(d: UnsignedDocument, prev: { by: Did; sig: string }[]): Uint8Array {
  return concat(utf8(DOCUMENT_SIG_DOMAIN), canonicalBytes({ doc: unsignedOf(d), prev } as unknown as Json));
}

export interface NewDocument {
  type: string; holder: Did; fields: Record<string, Json>; ttlMs: number;
  schema?: HashId | null; uses?: DocumentUses | null; now?: Date;
  /** How many times it can be transferred (0 by default — not transferable). */
  transfers?: number;
  /** Whose courts may annul it (absent — nobody but the signers). */
  jurisdiction?: string;
  /** Decoys: they hide how many fields the document really has. */
  decoys?: number;
}

/** Compose a document (still without signatures) and the field disclosures — the holder will get them. */
export function draftDocument(input: NewDocument): { document: Document; disclosures: Disclosure[] } {
  assertAccordJson(input.fields, 'fields');
  if (!isDid(input.holder)) throw new Error('holder: did');
  if (input.transfers !== undefined && (!Number.isSafeInteger(input.transfers) || input.transfers < 0)) throw new Error('transfers: an integer ≥ 0');
  if (input.uses && (!Number.isSafeInteger(input.uses.count) || input.uses.count < 1 || !Number.isSafeInteger(input.uses.interval_ms) || input.uses.interval_ms < 0)) throw new Error('uses: { count ≥ 1, interval_ms ≥ 0 }');
  const now = input.now ?? new Date();
  const disclosures: Disclosure[] = Object.entries(input.fields).map(([name, value]) => ({ salt: rand16(), name, value }));
  const digests = disclosures.map(disclosureDigest);
  for (let i = 0; i < (input.decoys ?? 0); i++) digests.push(hashId({ decoy: rand16() }));
  digests.sort();
  const document: Document = { v: 0, id: rand16(), type: input.type, schema: input.schema ?? null, holder: input.holder,
    issued_at: now.toISOString(), expires_at: new Date(now.getTime() + input.ttlMs).toISOString(), digests, uses: input.uses ?? null, transfers: input.transfers ?? 0, ...(input.jurisdiction === undefined ? {} : { jurisdiction: input.jurisdiction }), sigs: [] };
  return { document, disclosures };
}

/**
 * A batch of copies of one document for unlinkable presentations (spec 09 §Unlinkability, ADR 0040): each copy is for
 * its own one-time key of the holder, with its own id and field salts; the issue time is rounded to the start of the
 * day (UTC), the expiry — to whole days, the number of decoys is equal. Then two checkers who got different copies
 * share only the disclosed fields and the issuer's signature under each copy (different for each).
 */
export function draftDocumentBatch(input: Omit<NewDocument, 'holder'> & { holders: Did[] }): { document: Document; disclosures: Disclosure[] }[] {
  if (!input.holders.length || new Set(input.holders).size !== input.holders.length) throw new Error('holders: different one-time keys');
  const DAY = 86_400_000, t = (input.now ?? new Date()).getTime();
  const now = new Date(t - (t % DAY)), ttlMs = Math.ceil(input.ttlMs / DAY) * DAY;
  return input.holders.map(holder => draftDocument({ ...input, holder, now, ttlMs, decoys: input.decoys ?? 2 }));
}

/** Sign a document on top of the existing signatures (a doctor, then the clinic). */
export function signDocument(keys: KeyPair, d: Document): Document {
  if (d.sigs.some(s => s.by === keys.did)) throw new Error('this party has already signed the document');
  const sig = toB64u(signBytes(keys, sigBytes(d, d.sigs)));
  return { ...d, sigs: [...d.sigs, { by: keys.did, sig }] };
}

export type DocumentResult = { ok: true; document: Document; signers: Did[] } | { ok: false; errors: string[] };

/** Form, signatures in order, validity period. Who must sign is decided by the checker (the sphere's rules). */
export function verifyDocument(raw: unknown, opts: { now?: Date } = {}): DocumentResult {
  const d = raw as Document;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, errors: ['document: an object'] };
  const errors: string[] = [];
  for (const k of Object.keys(d)) if (![...FIELDS, 'jurisdiction', 'sigs'].includes(k as never)) errors.push(`extra field ${k}`);
  if (d.v !== 0) errors.push('v');
  if (typeof d.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(d.id)) errors.push('id');
  if (typeof d.type !== 'string' || !d.type) errors.push('type');
  if (d.schema !== null && !(typeof d.schema === 'string' && HASH_ID_RE.test(d.schema))) errors.push('schema');
  if (!isDid(d.holder)) errors.push('holder');
  for (const k of ['issued_at', 'expires_at'] as const) if (!isTime(d[k])) errors.push(k);
  if (!Array.isArray(d.digests) || !d.digests.every(x => typeof x === 'string')) errors.push('digests');
  if (d.uses !== null && !(d.uses && Number.isSafeInteger(d.uses.count) && d.uses.count >= 1 && Number.isSafeInteger(d.uses.interval_ms) && d.uses.interval_ms >= 0)) errors.push('uses');
  if (!Number.isSafeInteger(d.transfers) || d.transfers < 0) errors.push('transfers');
  if (d.jurisdiction !== undefined && (typeof d.jurisdiction !== 'string' || !d.jurisdiction || d.jurisdiction.length > 20)) errors.push('jurisdiction');
  if (!Array.isArray(d.sigs) || !d.sigs.length) errors.push('sigs: at least one signature');
  if (errors.length) return { ok: false, errors };
  for (let i = 0; i < d.sigs.length; i++) {
    const s = d.sigs[i]!;
    let sig: Uint8Array;
    try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: [`signature ${i + 1}: not base64url`] }; }
    if (!isDid(s.by) || !verifyBytes(s.by, sig, sigBytes(d, d.sigs.slice(0, i)), { at: d.issued_at })) return { ok: false, errors: [`signature ${i + 1}: does not match`] };
  }
  if (new Set(d.sigs.map(s => s.by)).size !== d.sigs.length) return { ok: false, errors: ['one party signed twice'] };
  const now = (opts.now ?? new Date()).getTime();
  if (Date.parse(d.issued_at) > now + 60_000) errors.push('issued_at: from the future');
  if (Date.parse(d.expires_at) <= now) errors.push('the document has expired');
  return errors.length ? { ok: false, errors } : { ok: true, document: d, signers: d.sigs.map(s => s.by) };
}

/**
 * Mark of the n-th use (0, 1, …). The network keeps the marks and rejects a repeat; the mark reveals neither the document
 * nor the holder — only someone who has seen the document can compute it.
 */
export const useTag = (d: UnsignedDocument, n: number): HashId => hashId({ document: documentDigest(d), use: n });

/** Mark of a transferable document in the network: under it the network keeps the current holder (a one-time key) and the number of transfers. */
/** Document status mark (ADR 0039): a signer uses it to revoke the document in the network; without the document it cannot be linked to it. */
export const statusTag = (d: UnsignedDocument): HashId => hashId({ document: documentDigest(d), status: true });
export const holdingTag = (d: UnsignedDocument): HashId => hashId({ document: documentDigest(d), holding: true });

// ---------- holder proof (entry by ticket etc.) ----------

export const HOLDER_PROOF_DOMAIN = 'accord/holder-proof/v0\n';
/** Holder proof for this moment: the current holder's signature over the document mark and the time. Fresh for 5 minutes. */
/**
 * for — whom the code is issued to (the one who will present it over the network or check it at the entrance): someone
 * else's code cannot be forwarded. challenge — the turnstile's challenge over the near channel (ADR 0027): the proof is
 * valid only for this challenge.
 */
export interface HolderProof { tag: HashId; at: string; nonce: string; by: Did; for?: Did; challenge?: string; sig: string }
const proofBytes = (p: Omit<HolderProof, 'sig'>) => concat(utf8(HOLDER_PROOF_DOMAIN), canonicalBytes({ tag: p.tag, at: p.at, nonce: p.nonce, by: p.by, ...(p.for ? { for: p.for } : {}), ...(p.challenge !== undefined ? { challenge: p.challenge } : {}) } as unknown as Json));
export function signHolderProof(keys: KeyPair, tag: HashId, now = new Date(), forDid?: Did, challenge?: string): HolderProof {
  const p = { tag, at: now.toISOString(), nonce: rand16(), by: keys.did, ...(forDid ? { for: forDid } : {}), ...(challenge !== undefined ? { challenge } : {}) };
  return { ...p, sig: toB64u(signBytes(keys, proofBytes(p))) };
}
/** Verify the proof: signature, freshness, signed by whoever holds the document now (by the network). */
export function holderProofErrors(p: unknown, o: { tag: HashId; holder: Did; now?: Date; maxAgeMs?: number; requester: Did; challenge?: string }): string[] {
  const x = p as HolderProof;
  if (!x || typeof x !== 'object' || typeof x.sig !== 'string' || !isDid(x.by)) return ['proof: { tag, at, nonce, by, sig }'];
  if (x.tag !== o.tag) return ['the proof is for another document'];
  if (x.by !== o.holder) return ['signed by someone other than the current holder of the document'];
  // a proof issued to nobody could be shown again by anyone who has seen it
  if (x.for !== o.requester) return ['the code is not issued to you'];
  if (o.challenge !== undefined && x.challenge !== o.challenge) return ['the proof is for another challenge'];
  if (!isTime(x.at)) return ['proof: at'];
  const age = (o.now ?? new Date()).getTime() - Date.parse(x.at);
  if (!(age >= -60_000 && age <= (o.maxAgeMs ?? 5 * 60_000))) return ['the proof is out of date — show the code again'];
  try { if (!verifyBytes(x.by, fromB64u(x.sig), proofBytes(x), { live: true })) return ['the signature does not match']; } catch { return ['the signature does not match']; }
  return [];
}
/** String for sending over the network and debugging: a prefix and base64url. At the entrance it is not a picture but the near channel (ADR 0027). */
export const holderProofToQr = (p: HolderProof) => 'accordhold:' + toB64u(utf8(JSON.stringify(p)));
export function holderProofFromQr(s: string): HolderProof {
  if (!s.startsWith('accordhold:')) throw new Error('not a holder proof code');
  return JSON.parse(new TextDecoder().decode(fromB64u(s.slice('accordhold:'.length)))) as HolderProof;
}

// ---------- presentation ----------

/**
 * What the holder shows the checker: the document, the selected fields and the signers' passports (with disclosed
 * claims — attached by the issuer). Send it in an envelope from the holder: the envelope's signature proves possession.
 */
export interface DocumentPresentation { document: Document; disclosures: Disclosure[]; signers: PresentationBody[] }

/** What the holder keeps: the document, all fields and the signers' passports. */
export interface HeldDocument { document: Document; disclosures: Disclosure[]; signers: PresentationBody[] }

/** Show only the needed fields. */
export const presentDocument = (h: HeldDocument, fields: string[]): DocumentPresentation =>
  ({ document: h.document, disclosures: h.disclosures.filter(d => fields.includes(d.name)), signers: h.signers });

export type PresentedDocument =
  | { ok: true; document: Document; fields: Record<string, Json>; signers: { did: Did; kind: Credential['kind']; issuer: Did; claims: Record<string, Json> }[] }
  | { ok: false; errors: string[] };

/**
 * Verify a presented document: signatures, holder, validity period, fields from the document, the passport of each signer
 * (through the trust view). Which signatures are needed and which claims the signers have is decided by the checker.
 */
export function verifyDocumentPresentation(body: unknown, holder: Did, view: TrustView, opts: { now?: Date; currentHolder?: Did } = {}): PresentedDocument {
  const b = body as Partial<DocumentPresentation> | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.disclosures) || !Array.isArray(b.signers)) return { ok: false, errors: ['expected { document, disclosures, signers }'] };
  const v = verifyDocument(b.document, opts);
  if (!v.ok) return v;
  const doc = v.document;
  // transferable document: the current holder is by the network (currentHolder), not whoever it was issued to
  if ((opts.currentHolder ?? doc.holder) !== holder) return { ok: false, errors: ['the document is not presented by its holder'] };
  const digests = new Set(doc.digests), fields: Record<string, Json> = {}, errors: string[] = [];
  for (const x of b.disclosures as Partial<Disclosure>[]) {
    if (!x || typeof x.salt !== 'string' || typeof x.name !== 'string' || !('value' in x)) { errors.push('field: { salt, name, value }'); continue; }
    if (!digests.has(disclosureDigest(x as Disclosure))) { errors.push(`field ${x.name}: not from this document`); continue; }
    if (x.name in fields) { errors.push(`field ${x.name}: repeated`); continue; }
    fields[x.name] = x.value as Json;
  }
  const signers: Extract<PresentedDocument, { ok: true }>['signers'] = [];
  for (const did of v.signers) {
    const sb = (b.signers as PresentationBody[]).find(s => s?.credential?.subject === did);
    if (!sb) { errors.push(`no passport of signer ${did.slice(0, 24)}…`); continue; }
    const cr = verifyCredentialBundle(sb, did, view, opts.now ? { now: opts.now } : {});
    if (!cr.ok) { errors.push(`passport of signer ${did.slice(0, 24)}…: ${cr.errors.join('; ')}`); continue; }
    signers.push({ did, kind: cr.credential.kind, issuer: cr.credential.issuer, claims: cr.claims });
  }
  return errors.length ? { ok: false, errors } : { ok: true, document: doc, fields, signers };
}
