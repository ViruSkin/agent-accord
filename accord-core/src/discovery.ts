// Знакомство по ссылке: участник отдаёт подписанную карточку /.well-known/accord.json. spec: 10 §Знакомство
import { canonicalBytes } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const INFO_PATH = '/.well-known/accord.json';
export const INFO_SIG_DOMAIN = 'accord/info/v0\n';

export interface UnsignedInfo {
  v: 0;
  did: Did;
  /** Роль участника: accreditor, verifier, indexer, node, ledger, gateway… */
  role: string;
  name: string;
  endpoints: { messages: string; ws: string };
  /** Документация для людей и ИИ-агентов, если есть. */
  docs: string | null;
}
export interface ParticipantInfo extends UnsignedInfo { sig: string }

const infoBytes = (i: UnsignedInfo) => concat(utf8(INFO_SIG_DOMAIN), canonicalBytes({ v: i.v, did: i.did, role: i.role, name: i.name, endpoints: i.endpoints, docs: i.docs }));

export function signInfo(keys: KeyPair, i: { role: string; name: string; docs?: string | null }): ParticipantInfo {
  const u: UnsignedInfo = { v: 0, did: keys.did, role: i.role, name: i.name, endpoints: { messages: '/accord/v0/messages', ws: '/accord/v0/ws' }, docs: i.docs ?? null };
  return { ...u, sig: toB64u(signBytes(keys, infoBytes(u))) };
}

export function verifyInfo(raw: unknown): ParticipantInfo {
  const i = raw as ParticipantInfo;
  if (!i || i.v !== 0 || !isDid(i.did) || typeof i.role !== 'string' || typeof i.name !== 'string' || typeof i.sig !== 'string') throw new Error('карточка участника: неверный формат');
  if (!verifyBytes(i.did, fromB64u(i.sig), infoBytes(i))) throw new Error('карточка участника: подпись не сходится');
  return i;
}

/**
 * Узнать участника по ссылке: did, роль, название. Подпись карточки проверяется; дальше
 * всё общение идёт подписанными сообщениями от этого did, поэтому подменить его нельзя.
 */
export async function discover(url: string): Promise<ParticipantInfo> {
  const res = await fetch(new URL(INFO_PATH, url), { keepalive: false });
  if (!res.ok) throw new Error(`${url}: нет карточки участника Accord (HTTP ${res.status})`);
  return verifyInfo(await res.json());
}
