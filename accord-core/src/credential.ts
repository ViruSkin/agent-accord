// Паспорта, аккредитации, отзывы, выборочное раскрытие. spec: 09
import { assertAccordJson, canonicalBytes, hashId, HASH_ID_RE, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { verifyRecord, type RecordId, type SignedRecord } from './record.ts';
import { createEnvelope, verifyEnvelope, DEFAULT_SKEW_MS, type Envelope, type VerifyEnvelopeOptions } from './envelope.ts';

export const CREDENTIAL_VERSION = 0;
export const CREDENTIAL_SIG_DOMAIN = 'accord/credential/v0\n';

/** Типы записей в публичных журналах. */
export const RT = {
  accreditation: 'accord.accreditation',
  /** Аккредитация арбитра: { arbiter, valid_from, valid_until, url, name, stake }. */
  arbiterAccreditation: 'accord.accreditation.arbiter',
  accreditationRevoke: 'accord.accreditation.revoke',
  credentialRevoke: 'accord.credential.revoke',
} as const;

/** Тип сообщения, которым владелец показывает паспорт. */
export const MT_PRESENT = 'accord.credential.present';

/** Виды паспортов: человек, организация, машина (сфера такси, ADR 0012), устройство (камера, телефон — свидетельство съёмки). */
export type CredentialKind = 'person' | 'organization' | 'vehicle' | 'device';
export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['person', 'organization', 'vehicle', 'device'];
const KINDS = CREDENTIAL_KINDS;

// ---------- паспорт ----------

export interface UnsignedCredential {
  v: 0;
  id: string;              // случайные 16 байт, base64url; по нему отзывают
  kind: CredentialKind;
  issuer: Did;             // верификатор
  subject: Did;            // владелец
  audience: Did | null;    // адресный паспорт: только для этого получателя
  issued_at: string;
  expires_at: string;
  digests: string[];       // хеши утверждений, отсортированы
}
export interface Credential extends UnsignedCredential { sig: string }

/** Утверждение в раскрытом виде. Хранится у владельца, показывается выборочно. */
export interface Disclosure { salt: string; name: string; value: Json }

const CRED_FIELDS = ['v', 'id', 'kind', 'issuer', 'subject', 'audience', 'issued_at', 'expires_at', 'digests'] as const;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isTime = (s: unknown): s is string => typeof s === 'string' && TIME_RE.test(s) && !Number.isNaN(Date.parse(s));
const rand16 = () => toB64u(crypto.getRandomValues(new Uint8Array(16)));

export const disclosureDigest = (d: Disclosure): string => hashId({ salt: d.salt, name: d.name, value: d.value });

export function credentialSigningBytes(c: UnsignedCredential): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of CRED_FIELDS) u[k] = c[k];
  return concat(utf8(CREDENTIAL_SIG_DOMAIN), canonicalBytes(u));
}

export interface IssueInput {
  subject: Did;
  kind: CredentialKind;
  claims: Record<string, Json>;
  audience?: Did | null;
  ttlMs: number;
  now?: Date;
  id?: string;
  /** Пустышки: скрывают, сколько утверждений в паспорте на самом деле. */
  decoys?: number;
  /** Для детерминированных примеров. */
  salts?: Record<string, string>;
}

export function issueCredential(issuer: KeyPair, input: IssueInput): { credential: Credential; disclosures: Disclosure[] } {
  assertAccordJson(input.claims, 'claims');
  const now = input.now ?? new Date();
  const disclosures: Disclosure[] = Object.entries(input.claims).map(([name, value]) => ({ salt: input.salts?.[name] ?? rand16(), name, value }));
  const digests = disclosures.map(disclosureDigest);
  for (let i = 0; i < (input.decoys ?? 0); i++) digests.push(hashId({ decoy: rand16() }));
  digests.sort();
  const u: UnsignedCredential = {
    v: CREDENTIAL_VERSION,
    id: input.id ?? rand16(),
    kind: input.kind,
    issuer: issuer.did,
    subject: input.subject,
    audience: input.audience ?? null,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.ttlMs).toISOString(),
    digests,
  };
  const errs = credentialStructureErrors(u, false);
  if (errs.length) throw new TypeError(`некорректный паспорт: ${errs.join('; ')}`);
  return { credential: { ...u, sig: toB64u(signBytes(issuer, credentialSigningBytes(u))) }, disclosures };
}

// ---------- пачка копий паспорта (spec 09 §Пачка копий паспорта, ADR 0065) ----------

export const MAX_CREDENTIAL_COPIES = 20;
const DAY_MS = 86_400_000;

/**
 * Копии паспорта на одноразовые ключи владельца: у каждой свой id, соли, пустышки и подпись; время выдачи — начало
 * суток, срок — до начала суток окончания исходного паспорта. Общего у копий — только раскрытые утверждения и
 * верификатор, поэтому два проверяющих, получивших разные копии, не свяжут предъявления. Утверждения — те, что
 * владелец раскрыл верификатору из исходного паспорта.
 */
/** notBefore — общая для всех копий верификатора граница (например, его первый выданный паспорт): начало суток не
 *  может быть раньше его аккредитации. */
export function issueCredentialCopies(issuer: KeyPair, input: { base: Credential; claims: Record<string, Json>; keys: Did[]; now?: Date; decoys?: number; notBefore?: Date }): { credential: Credential; disclosures: Disclosure[] }[] {
  const { base, keys } = input;
  if (!keys.length || keys.length > MAX_CREDENTIAL_COPIES || new Set(keys).size !== keys.length || !keys.every(isDid) || keys.includes(base.subject))
    throw new Error(`keys: от 1 до ${MAX_CREDENTIAL_COPIES} разных одноразовых ключей, не did владельца`);
  if (base.audience !== null) throw new Error('адресный паспорт копий не даёт');
  const t = (input.now ?? new Date()).getTime(), issued = Math.max(t - (t % DAY_MS), input.notBefore?.getTime() ?? 0);
  const e = Date.parse(base.expires_at), expires = e - (e % DAY_MS);
  if (expires <= issued) throw new Error('исходный паспорт истекает в эти сутки: копий не выдать');
  return keys.map(subject => issueCredential(issuer, { subject, kind: base.kind, claims: input.claims, ttlMs: expires - issued, now: new Date(issued), decoys: input.decoys ?? 4 }));
}

function credentialStructureErrors(c: unknown, signed: boolean): string[] {
  const e: string[] = [];
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return ['паспорт должен быть объектом'];
  const o = c as Record<string, unknown>;
  const allowed = new Set<string>([...CRED_FIELDS, ...(signed ? ['sig'] : [])]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) e.push(`${k}: лишнее поле`);
  for (const k of allowed) if (!(k in o)) e.push(`${k}: отсутствует`);
  if (e.length) return e;
  if (o.v !== CREDENTIAL_VERSION) e.push('v: ожидается 0');
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) e.push('id: 16 байт в base64url');
  if (!KINDS.includes(o.kind as CredentialKind)) e.push('kind: person | organization | vehicle | device');
  if (!isDid(o.issuer)) e.push('issuer: не did');
  if (!isDid(o.subject)) e.push('subject: не did');
  if (o.audience !== null && !isDid(o.audience)) e.push('audience: did или null');
  if (!isTime(o.issued_at)) e.push('issued_at: RFC 3339 UTC');
  if (!isTime(o.expires_at)) e.push('expires_at: RFC 3339 UTC');
  if (isTime(o.issued_at) && isTime(o.expires_at) && Date.parse(o.expires_at) <= Date.parse(o.issued_at)) e.push('expires_at: раньше issued_at');
  if (!Array.isArray(o.digests) || !o.digests.every(d => typeof d === 'string' && HASH_ID_RE.test(d))) e.push('digests: массив sha256:<hex>');
  else {
    const ds = o.digests as string[];
    const sorted = [...ds].sort();
    if (sorted.some((d, i) => d !== ds[i] || (i > 0 && d === sorted[i - 1]))) e.push('digests: должны быть отсортированы и без повторов');
  }
  if (signed && typeof o.sig !== 'string') e.push('sig: строка');
  return e;
}

// ---------- публичные записи: аккредитация и отзывы ----------

export interface AccreditationBody {
  verifier: Did;
  kinds: CredentialKind[];
  valid_from: string;
  valid_until: string;
  deposit: Json;          // пока описание; блокировка — в сети Accord позже
  [k: string]: Json;
}
export interface AccreditationRevokeBody { accreditation: RecordId; since: string; reason: string; [k: string]: Json }
/** copies — id копий этого паспорта (spec 09 §Пачка копий паспорта): отзываются вместе с ним. */
export interface CredentialRevokeBody { credential: string; reason: string; copies?: string[]; [k: string]: Json | undefined }

export function accreditationBodyErrors(b: unknown): string[] {
  const e: string[] = [];
  const o = b as Record<string, unknown>;
  if (typeof b !== 'object' || b === null) return ['body: объект'];
  if (!isDid(o.verifier)) e.push('verifier: did');
  if (!Array.isArray(o.kinds) || o.kinds.length === 0 || !o.kinds.every(k => KINDS.includes(k as CredentialKind))) e.push('kinds: непустой список person | organization | vehicle | device');
  if (!isTime(o.valid_from) || !isTime(o.valid_until) || Date.parse(o.valid_until as string) <= Date.parse(o.valid_from as string)) e.push('valid_from / valid_until: RFC 3339, from < until');
  if (!('deposit' in o)) e.push('deposit: отсутствует');
  return e;
}

interface AccreditationEntry { id: RecordId; accreditor: Did; body: AccreditationBody; revokedSince: number | null }

export interface ArbiterAccreditationBody { arbiter: Did; valid_from: string; valid_until: string; url: string; name: string; stake: Json; [k: string]: Json }
interface ArbiterEntry { id: RecordId; accreditor: Did; body: ArbiterAccreditationBody; revokedSince: number | null }

/**
 * Картина доверия проверяющего: что он знает из журналов аккредиторов и верификаторов.
 * Записи сначала проверяются как цепочка (verifyChain), потом передаются сюда.
 */
export class TrustView {
  private readonly roots: Set<Did>;
  private accreditations = new Map<RecordId, AccreditationEntry>();
  private pendingRevokes = new Map<RecordId, { accreditor: Did; since: number }>();
  private revoked = new Map<string, Set<string>>(); // issuer → id паспортов
  private arbiters = new Map<RecordId, ArbiterEntry>();

  constructor(trustRoots: Did[]) { this.roots = new Set(trustRoots); }

  isTrustRoot(d: Did): boolean { return this.roots.has(d); }

  /** Принимает записи; возвращает список пропущенных с причиной. Неизвестные типы игнорируются. */
  ingest(records: SignedRecord[]): string[] {
    const skipped: string[] = [];
    for (const r of records) {
      const v = verifyRecord(r);
      if (!v.ok) { skipped.push(`${r?.type}: ${v.errors.join('; ')}`); continue; }
      if (r.type === RT.accreditation) {
        if (!this.roots.has(r.author)) { skipped.push('аккредитация от недоверенного аккредитора'); continue; }
        const errs = accreditationBodyErrors(r.body);
        if (errs.length) { skipped.push(`аккредитация: ${errs.join('; ')}`); continue; }
        const pend = this.pendingRevokes.get(v.id);
        const entry: AccreditationEntry = { id: v.id, accreditor: r.author, body: r.body as AccreditationBody, revokedSince: null };
        if (pend && pend.accreditor === r.author) entry.revokedSince = pend.since;
        this.accreditations.set(v.id, entry);
      } else if (r.type === RT.arbiterAccreditation) {
        if (!this.roots.has(r.author)) { skipped.push('аккредитация арбитра от недоверенного аккредитора'); continue; }
        const b = r.body as Partial<ArbiterAccreditationBody>;
        if (!isDid(b?.arbiter) || !isTime(b.valid_from) || !isTime(b.valid_until) || typeof b.url !== 'string') { skipped.push('аккредитация арбитра: некорректное тело'); continue; }
        const pend = this.pendingRevokes.get(v.id);
        this.arbiters.set(v.id, { id: v.id, accreditor: r.author, body: b as ArbiterAccreditationBody, revokedSince: pend && pend.accreditor === r.author ? pend.since : null });
      } else if (r.type === RT.accreditationRevoke) {
        const b = r.body as Partial<AccreditationRevokeBody>;
        if (typeof b?.accreditation !== 'string' || !isTime(b.since)) { skipped.push('отзыв аккредитации: некорректное тело'); continue; }
        const since = Date.parse(b.since);
        const a = this.accreditations.get(b.accreditation as RecordId) ?? this.arbiters.get(b.accreditation as RecordId);
        if (a) { if (a.accreditor === r.author) a.revokedSince = Math.min(a.revokedSince ?? Infinity, since); else skipped.push('отзыв чужой аккредитации'); }
        else this.pendingRevokes.set(b.accreditation as RecordId, { accreditor: r.author, since });
      } else if (r.type === RT.credentialRevoke) {
        const b = r.body as Partial<CredentialRevokeBody>;
        if (typeof b?.credential !== 'string' || (b.copies !== undefined && (!Array.isArray(b.copies) || !b.copies.every(x => typeof x === 'string')))) { skipped.push('отзыв паспорта: некорректное тело'); continue; }
        let set = this.revoked.get(r.author);
        if (!set) this.revoked.set(r.author, set = new Set());
        set.add(b.credential);
        for (const c of b.copies ?? []) set.add(c);
      }
    }
    return skipped;
  }

  /** Действующая на момент at аккредитация верификатора на данный вид паспортов. */
  accreditationFor(verifier: Did, kind: CredentialKind, at: Date): { id: RecordId; accreditor: Did } | null {
    const t = at.getTime();
    for (const a of this.accreditations.values()) {
      if (a.body.verifier !== verifier || !a.body.kinds.includes(kind)) continue;
      if (t < Date.parse(a.body.valid_from) || t >= Date.parse(a.body.valid_until)) continue;
      if (a.revokedSince !== null && t >= a.revokedSince) continue;
      return { id: a.id, accreditor: a.accreditor };
    }
    return null;
  }

  /** Действующая на момент at аккредитация арбитра. */
  arbiterAccreditation(arbiter: Did, at: Date = new Date()): { id: RecordId; accreditor: Did; url: string; name: string } | null {
    const t = at.getTime();
    for (const a of this.arbiters.values()) {
      if (a.body.arbiter !== arbiter) continue;
      if (t < Date.parse(a.body.valid_from) || t >= Date.parse(a.body.valid_until)) continue;
      if (a.revokedSince !== null && t >= a.revokedSince) continue;
      return { id: a.id, accreditor: a.accreditor, url: a.body.url, name: a.body.name };
    }
    return null;
  }

  /** Все арбитры, аккредитованные доверенными аккредиторами на момент at, с адресами. */
  accreditedArbiters(at: Date = new Date()): { did: Did; url: string; name: string }[] {
    const seen = new Map<Did, { did: Did; url: string; name: string }>();
    for (const a of this.arbiters.values()) { const x = this.arbiterAccreditation(a.body.arbiter, at); if (x) seen.set(a.body.arbiter, { did: a.body.arbiter, url: x.url, name: x.name }); }
    return [...seen.values()];
  }

  isCredentialRevoked(issuer: Did, credentialId: string): boolean {
    return this.revoked.get(issuer)?.has(credentialId) ?? false;
  }
}

export interface VerifyCredentialOptions {
  now?: Date;
  /** Кто проверяет. Обязателен, если паспорт адресный. */
  audience?: Did;
  maxSkewMs?: number;
}

export type CredentialResult =
  | { ok: true; credential: Credential; accreditation: { id: RecordId; accreditor: Did } }
  | { ok: false; errors: string[] };

/**
 * Проверка цепочки: подпись паспорта → верификатор аккредитован на момент выдачи
 * доверенным аккредитором → аккредитация не отозвана на тот момент → паспорт не отозван и не просрочен.
 */
export function verifyCredential(c: unknown, view: TrustView, opts: VerifyCredentialOptions = {}): CredentialResult {
  const errors = credentialStructureErrors(c, true);
  if (errors.length) return { ok: false, errors };
  const cred = c as Credential;
  let sig: Uint8Array;
  try { sig = fromB64u(cred.sig); } catch { return { ok: false, errors: ['sig: не base64url'] }; }
  if (!verifyBytes(cred.issuer, sig, credentialSigningBytes(cred), { at: cred.issued_at })) return { ok: false, errors: ['sig: подпись не сходится'] };

  const now = (opts.now ?? new Date()).getTime();
  const skew = opts.maxSkewMs ?? DEFAULT_SKEW_MS;
  if (Date.parse(cred.issued_at) > now + skew) errors.push('issued_at: из будущего');
  if (Date.parse(cred.expires_at) <= now) errors.push('паспорт просрочен');
  if (cred.audience !== null && cred.audience !== opts.audience) errors.push('паспорт адресован другому получателю');
  const acc = view.accreditationFor(cred.issuer, cred.kind, new Date(cred.issued_at));
  if (!acc) errors.push('верификатор не был аккредитован доверенным аккредитором на момент выдачи');
  if (view.isCredentialRevoked(cred.issuer, cred.id)) errors.push('паспорт отозван');
  return errors.length || !acc ? { ok: false, errors } : { ok: true, credential: cred, accreditation: acc };
}

// ---------- предъявление ----------

export interface PresentationBody { credential: Credential; disclosures: Disclosure[] }

/** Выбрать раскрываемые утверждения по именам. */
export const selectDisclosures = (all: Disclosure[], names: string[]): Disclosure[] => all.filter(d => names.includes(d.name));

/**
 * Предъявление — конверт от владельца паспорта получателю. Подпись конверта доказывает,
 * что предъявляет сам владелец, а `to` и срок не дают переслать предъявление другим.
 */
export function createPresentation(holder: KeyPair, input: { to: Did; credential: Credential; disclosures: Disclosure[]; now?: Date; ttlMs?: number }): Envelope {
  if (input.credential.subject !== holder.did) throw new Error('предъявлять паспорт может только его владелец');
  const body: PresentationBody = { credential: input.credential, disclosures: input.disclosures };
  return createEnvelope(holder, { to: input.to, type: MT_PRESENT, body: body as unknown as Json, ...(input.now ? { now: input.now } : {}), ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}) });
}

export type PresentationResult =
  | { ok: true; holder: Did; credential: Credential; claims: Record<string, Json>; accreditation: { id: RecordId; accreditor: Did } }
  | { ok: false; errors: string[] };

/** Проверка паспорта с раскрытыми утверждениями, предъявленного участником holder. */
export function verifyCredentialBundle(body: unknown, holder: Did, view: TrustView, opts: VerifyCredentialOptions = {}): PresentationResult {
  const b = body as Partial<PresentationBody> | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.disclosures)) return { ok: false, errors: ['ожидается { credential, disclosures }'] };
  const cr = verifyCredential(b.credential, view, opts);
  if (!cr.ok) return cr;
  if (cr.credential.subject !== holder) return { ok: false, errors: ['паспорт предъявляет не его владелец'] };
  const digests = new Set(cr.credential.digests);
  const claims: Record<string, Json> = {};
  const errors: string[] = [];
  for (const d of b.disclosures as unknown[]) {
    const x = d as Partial<Disclosure>;
    if (!x || typeof x.salt !== 'string' || typeof x.name !== 'string' || !('value' in x)) { errors.push('раскрытие: { salt, name, value }'); continue; }
    try { assertAccordJson(x.value); } catch (err) { errors.push((err as Error).message); continue; }
    if (!digests.has(disclosureDigest(x as Disclosure))) { errors.push(`утверждение ${x.name}: не из этого паспорта`); continue; }
    if (x.name in claims) { errors.push(`утверждение ${x.name}: повтор`); continue; }
    claims[x.name] = x.value as Json;
  }
  return errors.length ? { ok: false, errors } : { ok: true, holder, credential: cr.credential, claims, accreditation: cr.accreditation };
}

export function verifyPresentation(envelope: unknown, view: TrustView, opts: VerifyEnvelopeOptions & { self: Did }): PresentationResult {
  const ev = verifyEnvelope(envelope, opts);
  if (!ev.ok) return ev;
  if (ev.envelope.type !== MT_PRESENT) return { ok: false, errors: [`type: ожидается ${MT_PRESENT}`] };
  return verifyCredentialBundle(ev.envelope.body, ev.envelope.from, view, { audience: opts.self, ...(opts.now ? { now: opts.now } : {}) });
}
