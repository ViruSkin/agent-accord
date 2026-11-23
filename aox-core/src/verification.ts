// Клиентская сторона верификатора: заявка на паспорт и его получение. spec: 09
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import type { Credential, CredentialKind, Disclosure } from './credential.ts';
// MT_VERIFIER_STATUS — разовый запрос состояния; ждать решения — только через awaitCredential (подписка).

export const MT_VERIFIER_APPLY = 'verifier.apply';
export const MT_VERIFIER_STATUS = 'verifier.status';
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
