// Свидетельство съёмки: устройство (камера, телефон) со своим ключом и паспортом устройства подписывает отпечаток снимка,
// время и место съёмки в момент съёмки. Кто угодно потом проверит: подпись устройства, паспорт устройства от
// аккредитованного верификатора (производителя), паспорт не отозван. Ядро не знает, где снимок пригодится (новости,
// акт аренды, жалоба): это доказательство «этот файл снят этим устройством тогда-то и там-то», не более.
// spec: 09 §Свидетельство съёмки
import { canonicalBytes, HASH_ID_RE, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { verifyCredentialBundle, type Credential, type Disclosure, type TrustView } from './credential.ts';
import { DEFAULT_SKEW_MS } from './envelope.ts';
import { sha256 } from '@noble/hashes/sha2.js';

export const CAPTURE_SIG_DOMAIN = 'accord/capture/v0\n';
/** Строковая форма свидетельства (для полей записей): префикс и base64url канонического JSON. */
export const CAPTURE_TOKEN_PREFIX = 'axc0.';

/** Что подписывает устройство. hash — sha256 файла снимка (sha256:<hex>). */
export interface CaptureClaim {
  v: 0;
  device: Did;
  hash: HashId;
  taken_at: string;
  zone: { lat_e6: number; lon_e6: number } | null;
}
/** Свидетельство целиком: подпись устройства и его паспорт с раскрытыми утверждениями (производитель, модель). */
export interface Capture extends CaptureClaim { sig: string; credential: Credential; disclosures: Disclosure[] }

const FIELDS = ['v', 'device', 'hash', 'taken_at', 'zone'] as const;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const claimOf = (c: CaptureClaim): CaptureClaim => Object.fromEntries(FIELDS.map(k => [k, c[k]])) as unknown as CaptureClaim;
const sigBytes = (c: CaptureClaim) => concat(utf8(CAPTURE_SIG_DOMAIN), canonicalBytes(claimOf(c) as unknown as Json));

/** sha256 файла в виде id (sha256:<hex>) — то, что подписывает устройство и что кладут в доказательства. */
export function fileHash(bytes: Uint8Array): HashId {
  const d = sha256(bytes);
  return `sha256:${[...d].map(b => b.toString(16).padStart(2, '0')).join('')}` as HashId;
}

/**
 * Подписать снимок ключом устройства. Вызывается в самом устройстве в момент съёмки (ключ не покидает его). passport —
 * паспорт устройства (kind: device) и раскрытия, которые устройство показывает (обычно производитель и модель).
 */
export function signCapture(device: KeyPair, input: { hash: HashId; taken_at?: string; zone?: { lat_e6: number; lon_e6: number } | null }, passport: { credential: Credential; disclosures: Disclosure[] }): Capture {
  if (!HASH_ID_RE.test(input.hash)) throw new TypeError('hash: sha256:<hex>');
  if (passport.credential.subject !== device.did || passport.credential.kind !== 'device') throw new Error('нужен паспорт этого устройства (kind: device)');
  const c: CaptureClaim = { v: 0, device: device.did, hash: input.hash, taken_at: input.taken_at ?? new Date().toISOString(), zone: input.zone ?? null };
  return { ...c, sig: toB64u(signBytes(device, sigBytes(c))), credential: passport.credential, disclosures: passport.disclosures };
}

export type CaptureResult =
  | { ok: true; capture: Capture; device: Did; claims: Record<string, Json>; accreditation: { id: string; accreditor: Did } }
  | { ok: false; errors: string[] };

/**
 * Проверка: форма, подпись устройства, паспорт устройства действовал в момент съёмки (верификатор аккредитован
 * доверенным аккредитором, паспорт не отозван — отзыв значит, что ключу устройства больше не верят), время не из будущего.
 */
export function verifyCapture(raw: unknown, view: TrustView, o: { now?: Date } = {}): CaptureResult {
  const c = raw as Capture;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, errors: ['свидетельство: объект'] };
  const errors: string[] = [];
  for (const k of Object.keys(c)) if (![...FIELDS, 'sig', 'credential', 'disclosures'].includes(k)) errors.push(`лишнее поле ${k}`);
  if (c.v !== 0) errors.push('v: ожидается 0');
  if (!isDid(c.device)) errors.push('device: did');
  if (typeof c.hash !== 'string' || !HASH_ID_RE.test(c.hash)) errors.push('hash: sha256:<hex>');
  if (typeof c.taken_at !== 'string' || !TIME_RE.test(c.taken_at) || Number.isNaN(Date.parse(c.taken_at))) errors.push('taken_at: RFC 3339 UTC');
  if (c.zone !== null && !(c.zone && Number.isSafeInteger(c.zone.lat_e6) && Number.isSafeInteger(c.zone.lon_e6) && Object.keys(c.zone).length === 2)) errors.push('zone: { lat_e6, lon_e6 } или null');
  if (typeof c.sig !== 'string') errors.push('sig: строка');
  if (errors.length) return { ok: false, errors };
  let sig: Uint8Array;
  try { sig = fromB64u(c.sig); } catch { return { ok: false, errors: ['sig: не base64url'] }; }
  if (!verifyBytes(c.device, sig, sigBytes(c))) return { ok: false, errors: ['подпись устройства не сходится'] };
  const now = (o.now ?? new Date()).getTime();
  if (Date.parse(c.taken_at) > now + DEFAULT_SKEW_MS) return { ok: false, errors: ['taken_at: из будущего'] };
  if (c.credential?.kind !== 'device') return { ok: false, errors: ['паспорт не устройства'] };
  const p = verifyCredentialBundle({ credential: c.credential, disclosures: c.disclosures }, c.device, view, { now: new Date(c.taken_at) });
  if (!p.ok) return { ok: false, errors: p.errors.map(e => `паспорт устройства: ${e}`) };
  return { ok: true, capture: c, device: c.device, claims: p.claims, accreditation: p.accreditation };
}

/** Свидетельство строкой — для поля записи. */
export const captureToken = (c: Capture): string => CAPTURE_TOKEN_PREFIX + toB64u(canonicalBytes(c as unknown as Json));
/** Разобрать строку свидетельства; null — не свидетельство. */
export function parseCaptureToken(s: string): Capture | null {
  if (typeof s !== 'string' || !s.startsWith(CAPTURE_TOKEN_PREFIX)) return null;
  try { return JSON.parse(new TextDecoder().decode(fromB64u(s.slice(CAPTURE_TOKEN_PREFIX.length)))) as Capture; } catch { return null; }
}
