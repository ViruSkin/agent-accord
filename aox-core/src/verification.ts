// Клиентская сторона верификатора: заявка на паспорт и его получение. spec: 09
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import type { Credential, CredentialKind, Disclosure } from './credential.ts';

export const MT_VERIFIER_APPLY = 'verifier.apply';
export const MT_VERIFIER_STATUS = 'verifier.status';
export const MT_VERIFIER_APPLICATION = 'verifier.application';

export interface CredentialApplication { id: string; status: string; reason: string | null; credential?: Credential; disclosures?: Disclosure[] }

export async function applyForCredential(ch: Channel, keys: KeyPair, verifier: Did, input: { kind: CredentialKind; claims: Record<string, Json>; audience?: Did }): Promise<CredentialApplication> {
  const res = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_APPLY, body: input as unknown as Json }), MT_VERIFIER_APPLICATION);
  return res.body as unknown as CredentialApplication;
}

export async function credentialStatus(ch: Channel, keys: KeyPair, verifier: Did, id: string): Promise<CredentialApplication> {
  const res = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_STATUS, body: { id } }), MT_VERIFIER_APPLICATION);
  const b = res.body as unknown as CredentialApplication;
  if (b.credential && b.credential.subject !== keys.did) throw new Error('верификатор выдал паспорт не на этот ключ');
  return b;
}
