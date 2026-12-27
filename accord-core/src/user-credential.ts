// Удостоверение человека для мандатов AP2 и подписи JOSE гибридным ключом ядра. spec: 14 §Мандаты от удостоверения
// человека, ADR 0069.
//
// AP2 (модель User Credential) строит мандат как предъявление удостоверения человека: аккредитованный верификатор
// выдаёт SD-JWT VC с ключом устройства человека в cnf, устройство подписывает мандат как KB-SD-JWT
// (draft-gco-oauth-delegate-sd-jwt). Здесь обе подписи — гибридные постквантовые подписи ядра (01), а не ES256:
// согласие человека не подделать и квантовым компьютером. Подпись ядра несёт набор ключей подписавшего, поэтому
// ключ указывается просто его did: cnf = { kid: did } (RFC 7800 §3.4).
import { sha256 } from '@noble/hashes/sha2.js';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { fromB64u, toB64u, utf8 } from './bytes.ts';
import type { Json } from './canonical.ts';
import { DEFAULT_SKEW_MS } from './envelope.ts';
import type { Credential, TrustView } from './credential.ts';

/** alg в заголовке JWS: гибридная подпись ядра (подписи всеми ключами набора, 01 §Подпись). */
export const JOSE_ALG = 'ACCORD-HYBRID';
/** vct удостоверения человека. */
export const VCT_USER = 'accord.user.1';
const JOSE_DOMAIN = 'accord/jose/v1\n';
const td = new TextDecoder();

export const b64uJson = (v: unknown): string => toB64u(utf8(JSON.stringify(v)));
const jsonOf = (s: string): Record<string, unknown> => {
  const v = JSON.parse(td.decode(fromB64u(s))) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('часть JWT — не объект JSON');
  return v as Record<string, unknown>;
};
/** SHA-256 строки в base64url — отпечатки раскрытий, sd_hash, transaction_data_hashes (RFC 9901). */
export const sha256b64u = (s: string): string => toB64u(sha256(utf8(s)));

/** Компактный JWS с гибридной подписью ядра. kid — did подписавшего. */
export function signHybridJws(keys: KeyPair, header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const h = b64uJson({ ...header, alg: JOSE_ALG, kid: keys.did }), p = b64uJson(payload);
  return `${h}.${p}.${toB64u(signBytes(keys, utf8(JOSE_DOMAIN + h + '.' + p)))}`;
}

/** Проверить JWS ядра: alg, kid = ожидаемый подписавший (если задан), подпись. at — время подписи для сменённых ключей. */
export function verifyHybridJws(jws: string, signer?: Did, at?: string | ((payload: Record<string, unknown>) => string | undefined)): { header: Record<string, unknown>; payload: Record<string, unknown>; signer: Did } {
  const parts = typeof jws === 'string' ? jws.split('.') : [];
  if (parts.length !== 3) throw new Error('JWS — не из трёх частей');
  const [h, p, s] = parts as [string, string, string];
  const header = jsonOf(h), payload = jsonOf(p);
  if (header.alg !== JOSE_ALG) throw new Error(`алгоритм ${String(header.alg)} — ожидается ${JOSE_ALG}`);
  if (!isDid(header.kid)) throw new Error('kid — не did');
  if (signer !== undefined && header.kid !== signer) throw new Error('подписал не тот, кто ожидается');
  let sig: Uint8Array;
  try { sig = fromB64u(s); } catch { throw new Error('подпись — не base64url'); }
  const when = typeof at === 'function' ? at(payload) : at;
  if (!verifyBytes(header.kid, sig, utf8(JOSE_DOMAIN + h + '.' + p), when !== undefined ? { at: when } : {})) throw new Error('подпись не сходится');
  return { header, payload, signer: header.kid };
}

/** Раскрытие свойства объекта [соль, имя, значение] (RFC 9901 §4.2.1) и его отпечаток. */
export function discloseClaim(name: string, value: Json): { disclosure: string; digest: string } {
  const disclosure = b64uJson([toB64u(crypto.getRandomValues(new Uint8Array(16))), name, value]);
  return { disclosure, digest: sha256b64u(disclosure) };
}

export interface UserCredentialInfo { id: string; issuer: Did; device: Did; subject: Did | null; iat: number; exp: number }

/**
 * Выдать удостоверение человека: SD-JWT VC (typ dc+sd-jwt, vct accord.user.1) на ключ устройства человека. Основа —
 * действующий паспорт человека у этого верификатора; срок — не дольше паспорта. did человека (sub) — выборочно
 * раскрываемое утверждение: устройство показывает его только тому, кому нужно. id удостоверения верификатор
 * запоминает при паспорте: отзыв паспорта отзывает и удостоверение (09 §Отзыв).
 */
export function issueUserCredential(issuer: KeyPair, input: { base: Credential; device: Did; now?: Date }): { sdjwt: string; id: string } {
  const { base, device } = input;
  if (!isDid(device) || device === base.subject) throw new Error('device: did ключа устройства, не did человека');
  if (base.kind !== 'person') throw new Error('удостоверение человека — только по паспорту человека');
  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000), exp = Math.floor(Date.parse(base.expires_at) / 1000);
  if (exp <= iat) throw new Error('паспорт истёк');
  const id = toB64u(crypto.getRandomValues(new Uint8Array(16)));
  const sub = discloseClaim('sub', base.subject);
  const jwt = signHybridJws(issuer, { typ: 'dc+sd-jwt' }, { iss: issuer.did, vct: VCT_USER, jti: id, iat, exp, cnf: { kid: device }, _sd_alg: 'sha-256', _sd: [sub.digest] });
  return { sdjwt: `${jwt}~${sub.disclosure}~`, id };
}

/** Разобрать звено SD-JWT jwt~d1~…~ (без отдельного KB-JWT). */
export function splitSd(s: string): { jwt: string; disclosures: string[] } {
  const parts = typeof s === 'string' ? s.split('~') : [];
  if (parts.length < 2 || parts.at(-1) !== '') throw new Error('SD-JWT должен кончаться «~»');
  const [jwt, ...rest] = parts.slice(0, -1) as [string, ...string[]];
  if (!jwt || rest.some(d => !d)) throw new Error('пустая часть SD-JWT');
  return { jwt, disclosures: rest };
}

/**
 * Проверить удостоверение человека: подпись верификатора, верификатор аккредитован на паспорта людей на момент выдачи,
 * удостоверение не отозвано и не истекло, раскрытия — из него. Возвращает did устройства (cnf.kid) и, если раскрыт, did
 * человека.
 */
export function verifyUserCredential(sd: string, view: TrustView, opts: { now?: Date } = {}): { ok: true; info: UserCredentialInfo } | { ok: false; errors: string[] } {
  try {
    const { jwt, disclosures } = splitSd(sd);
    // подпись — набором ключей верификатора на момент выдачи (iat)
    const { header, payload: p } = verifyHybridJws(jwt, undefined, x => Number.isSafeInteger(x.iat) ? new Date((x.iat as number) * 1000).toISOString() : undefined);
    const iss = p.iss, now = Math.floor((opts.now ?? new Date()).getTime() / 1000);
    const errors: string[] = [];
    if (header.typ !== 'dc+sd-jwt') errors.push('typ — не dc+sd-jwt');
    if (iss !== header.kid) errors.push('iss — не тот, кто подписал');
    if (p.vct !== VCT_USER) errors.push(`vct — не ${VCT_USER}`);
    if (typeof p.jti !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(p.jti)) errors.push('jti: 16 байт в base64url');
    if (!Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp)) errors.push('iat, exp — целые секунды');
    const device = (p.cnf as { kid?: unknown } | undefined)?.kid;
    if (!isDid(device)) errors.push('cnf.kid — не did устройства');
    if (p._sd_alg !== 'sha-256') errors.push('_sd_alg — только sha-256');
    if (errors.length) return { ok: false, errors };
    const iat = p.iat as number, exp = p.exp as number;
    if (exp <= now) errors.push('удостоверение истекло');
    if (iat * 1000 > (now * 1000) + DEFAULT_SKEW_MS) errors.push('iat из будущего');
    if (!view.accreditationFor(iss as Did, 'person', new Date(iat * 1000))) errors.push('верификатор не был аккредитован на паспорта людей на момент выдачи');
    if (view.isCredentialRevoked(iss as Did, p.jti as string)) errors.push('удостоверение отозвано');
    const digests = new Set(Array.isArray(p._sd) ? p._sd as string[] : []);
    let subject: Did | null = null;
    for (const d of disclosures) {
      if (!digests.delete(sha256b64u(d))) { errors.push('раскрытие не из этого удостоверения'); continue; }
      const a = JSON.parse(td.decode(fromB64u(d))) as unknown;
      if (!Array.isArray(a) || a.length !== 3 || a[1] !== 'sub' || !isDid(a[2])) { errors.push('раскрытие — не [соль, "sub", did]'); continue; }
      subject = a[2];
    }
    return errors.length ? { ok: false, errors } : { ok: true, info: { id: p.jti as string, issuer: iss as Did, device: device as Did, subject, iat, exp } };
  } catch (e) { return { ok: false, errors: [(e as Error).message] }; }
}
