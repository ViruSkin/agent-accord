// Клиентская сторона верификатора: заявка на паспорт и его получение. spec: 09
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { verifyBytes, type Did, type KeyPair } from './identity.ts';
import { fromB64u } from './bytes.ts';
import type { Json } from './canonical.ts';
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

/** Попросить участника предъявить паспорт: тело — имена нужных утверждений. Ответ — конверт aox.credential.present. */
export const MT_PRESENT_REQUEST = 'aox.credential.request';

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

/** Верификатор просит аккредитора вычислить якорь: тело { sphere, country, number }; ответ — { anchor }. */
export const MT_ANCHOR_REQUEST = 'accreditor.anchor';
export const MT_ANCHOR = 'accreditor.anchor_value';

/** Якорь по документу, который выдают один раз в жизни: HMAC закрытым ключом сферы у аккредитора. */
export async function requestAnchor(channel: Channel, keys: KeyPair, accreditor: Did, input: { sphere: string; country: string; number: string }): Promise<string> {
  const res = await request(channel, keys, createEnvelope(keys, { to: accreditor, type: MT_ANCHOR_REQUEST, body: input }), MT_ANCHOR);
  const a = (res.body as { anchor?: unknown } | null)?.anchor;
  if (typeof a !== 'string') throw new Error('аккредитор не вернул якорь');
  return a;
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
      || !verifyBytes(verifier, sig, credentialSigningBytes(c.credential)) || !c.disclosures.every(d => c.credential.digests.includes(disclosureDigest(d))))
      throw new Error(`копия ${i + 1} не сходится`);
  });
  return copies;
}
