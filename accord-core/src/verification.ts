// Клиентская сторона верификатора: заявка на паспорт и его получение. spec: 09
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { verifyBytes, type Did, type KeyPair } from './identity.ts';
import { fromB64u, toB64u, toHex } from './bytes.ts';
import { ristretto255_oprf } from '@noble/curves/ed25519.js';
import type { Json } from './canonical.ts';
import { verifyUserCredential } from './user-credential.ts';
import { MT_PRESENT, verifyCredentialBundle, credentialSigningBytes, disclosureDigest, type Credential, type CredentialKind, type Disclosure, type PresentationResult, type TrustView } from './credential.ts';
// Решение по заявке приходит только по подписке (awaitCredential).

export const MT_VERIFIER_APPLY = 'verifier.apply';
export const MT_VERIFIER_APPLICATION = 'verifier.application';
export const MT_VERIFIER_WATCH = 'verifier.watch';

export interface CredentialApplication { id: string; status: string; reason: string | null; credential?: Credential; disclosures?: Disclosure[] }

export async function applyForCredential(ch: Channel, keys: KeyPair, verifier: Did, input: { kind: CredentialKind; claims: Record<string, Json>; audience?: Did }): Promise<CredentialApplication> {
  const res = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_APPLY, body: input as unknown as Json }), MT_VERIFIER_APPLICATION);
  return res.body as unknown as CredentialApplication;
}


// ---------- решение приходит само ----------
import { subscribeStream } from './ws.ts';

/**
 * Дождаться решения верификатора по заявке: подписка по WebSocket, решение и паспорт
 * приходят в момент одобрения или отказа. Без опроса.
 */
export function awaitCredential(verifierUrl: string, keys: KeyPair, verifier: Did, id: string): Promise<CredentialApplication> {
  return new Promise((resolve, reject) => {
    let done = false;
    const sub = subscribeStream(verifierUrl, keys, verifier, MT_VERIFIER_WATCH, { id }, {
      onEvent: env => {
        if (env.type !== MT_VERIFIER_APPLICATION) return;
        const b = env.body as unknown as CredentialApplication;
        if (b.status === 'pending') return;
        if (b.credential && b.credential.subject !== keys.did) { done = true; sub.close(); reject(new Error('верификатор выдал паспорт не на этот ключ')); return; }
        done = true; sub.close(); resolve(b);
      },
      onError: e => { if (!done) reject(e); },
      onClose: () => { if (!done) reject(new Error('соединение с верификатором закрыто до решения')); },
    });
  });
}

// ---------- предъявление по запросу (spec 09 §Предъявление) ----------

/** Попросить участника предъявить паспорт: тело — имена нужных утверждений. Ответ — конверт accord.credential.present. */
export const MT_PRESENT_REQUEST = 'accord.credential.request';

/**
 * Попросить участника (например, магазин, найденный без индексатора) предъявить паспорт и проверить
 * его по своей картине доверия. Участник раскрывает только то, что сам согласен раскрывать.
 */
export async function requestPresentation(channel: Channel, keys: KeyPair, holder: Did, claims: string[], view: TrustView): Promise<PresentationResult> {
  const res = await request(channel, keys, createEnvelope(keys, { to: holder, type: MT_PRESENT_REQUEST, body: { claims } }), MT_PRESENT);
  if (res.from !== holder) return { ok: false, errors: ['паспорт предъявил не тот участник'] };
  return verifyCredentialBundle(res.body, holder, view, { audience: keys.did });
}

// ---------- якорь репутации (ADR 0012) ----------

/**
 * Якорь вычисляется вслепую (spec 09 §Якорь, ADR 0067): верификатор шлёт { sphere, blinded } — ослеплённый номер
 * документа (OPRF, RFC 9497, ristretto255-SHA512), аккредитор отвечает { evaluated }. Номера и страны аккредитор не видит.
 */
export const MT_ANCHOR_REQUEST = 'accreditor.anchor';
export const MT_ANCHOR = 'accreditor.anchor_value';
export const ANCHOR_SPHERE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Вход функции якоря: «страна|номер», номер без пробелов, заглавными. */
export function anchorInput(country: string, number: string): Uint8Array {
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('country: код страны ISO 3166, две буквы');
  const n = number.replace(/\s+/g, '').toUpperCase();
  if (!n || n.length > 64) throw new Error('number: номер документа');
  return new TextEncoder().encode(`${country}|${n}`);
}

/** Ключ сферы у аккредитора: выводится из его закрытого зерна якорей и имени сферы. */
export function anchorKey(seed: Uint8Array, sphere: string): Uint8Array {
  return ristretto255_oprf.oprf.deriveKeyPair(seed, new TextEncoder().encode(`accord/anchor/v1/${sphere}`)).secretKey;
}

/** Сторона аккредитора: вычислить функцию над ослеплённым входом. Вход он не узнаёт. */
export function evaluateAnchor(key: Uint8Array, blinded: string): string {
  return toB64u(ristretto255_oprf.oprf.blindEvaluate(key, fromB64u(blinded)));
}

/** Якорь по документу, который выдают один раз в жизни: OPRF ключом сферы у аккредитора, вход ослеплён. */
export async function requestAnchor(channel: Channel, keys: KeyPair, accreditor: Did, input: { sphere: string; country: string; number: string }): Promise<string> {
  if (!ANCHOR_SPHERE_RE.test(input.sphere)) throw new Error('sphere: имя сферы');
  const x = anchorInput(input.country, input.number);
  const b = ristretto255_oprf.oprf.blind(x);
  const res = await request(channel, keys, createEnvelope(keys, { to: accreditor, type: MT_ANCHOR_REQUEST, body: { sphere: input.sphere, blinded: toB64u(b.blinded) } }), MT_ANCHOR);
  const e = (res.body as { evaluated?: unknown } | null)?.evaluated;
  if (typeof e !== 'string') throw new Error('аккредитор не вернул ответ на якорь');
  return `anchor:${input.sphere}:${toHex(ristretto255_oprf.oprf.finalize(x, b.blind, fromB64u(e)))}`;
}

// ---------- пачка копий паспорта (spec 09 §Пачка копий паспорта, ADR 0065) ----------
export const MT_VERIFIER_COPIES = 'verifier.copies';
export const MT_VERIFIER_COPIES_ISSUED = 'verifier.copies.issued';

/**
 * Попросить у верификатора копии своего паспорта на одноразовые ключи: конверт от владельца (did в паспорте), с исходным
 * паспортом и раскрытыми утверждениями — значений утверждений верификатор после выдачи не хранит. Каждая копия
 * проверяется: подпись верификатора, свой ключ, утверждения из неё.
 */
export async function requestCredentialCopies(ch: Channel, keys: KeyPair, verifier: Did, input: { credential: Credential; disclosures: Disclosure[]; keys: Did[] }): Promise<{ credential: Credential; disclosures: Disclosure[] }[]> {
  const r = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_COPIES, body: input as unknown as Json }), MT_VERIFIER_COPIES_ISSUED);
  const copies = ((r.body as { copies?: unknown } | null)?.copies ?? []) as { credential: Credential; disclosures: Disclosure[] }[];
  if (!Array.isArray(copies) || copies.length !== input.keys.length) throw new Error('верификатор выдал не столько копий');
  copies.forEach((c, i) => {
    const sig = (() => { try { return fromB64u(c.credential.sig); } catch { return new Uint8Array(); } })();
    if (c.credential?.issuer !== verifier || c.credential.subject !== input.keys[i] || c.credential.kind !== input.credential.kind
      || !verifyBytes(verifier, sig, credentialSigningBytes(c.credential), { at: c.credential.issued_at }) || !c.disclosures.every(d => c.credential.digests.includes(disclosureDigest(d))))
      throw new Error(`копия ${i + 1} не сходится`);
  });
  return copies;
}

// ---------- удостоверение человека для мандатов AP2 (spec 14 §Мандаты от удостоверения человека, ADR 0069) ----------
export const MT_VERIFIER_USER_CREDENTIAL = 'verifier.user_credential';
export const MT_VERIFIER_USER_CREDENTIAL_ISSUED = 'verifier.user_credential.issued';

/**
 * Попросить удостоверение человека на ключ своего устройства: конверт от владельца паспорта, с паспортом и did ключа
 * устройства. Ответ проверяется: подпись верификатора, ключ устройства, раскрытый did — свой. view нужен, чтобы
 * проверить аккредитацию верификатора; без него — только подпись и поля.
 */
export async function requestUserCredential(ch: Channel, keys: KeyPair, verifier: Did, input: { credential: Credential; device: Did }, view?: TrustView): Promise<string> {
  const r = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_USER_CREDENTIAL, body: input as unknown as Json }), MT_VERIFIER_USER_CREDENTIAL_ISSUED);
  const sd = (r.body as { user_credential?: unknown } | null)?.user_credential;
  if (typeof sd !== 'string') throw new Error('верификатор не выдал удостоверения');
  const anyView = { accreditationFor: () => ({}), isCredentialRevoked: () => false } as unknown as TrustView;
  const v = verifyUserCredential(sd, view ?? anyView);
  if (!v.ok) throw new Error(`удостоверение не сходится: ${v.errors.join('; ')}`);
  if (v.info.issuer !== verifier || v.info.device !== input.device || v.info.subject !== keys.did) throw new Error('удостоверение не на тот ключ или не тому человеку');
  return sd;
}
