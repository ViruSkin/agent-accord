// Introduction by link: a participant serves a signed card at /.well-known/accord.json. spec: 10 §Introduction by link
import { canonicalBytes } from './canonical.ts';
import { isDid, keySetOf, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const INFO_PATH = '/.well-known/accord.json';
export const INFO_SIG_DOMAIN = 'accord/info/v0\n';

export interface UnsignedInfo {
  v: 0;
  did: Did;
  /** Participant role: accreditor, verifier, indexer, node, ledger, gateway… */
  role: string;
  name: string;
  endpoints: { messages: string; ws: string };
  /** Documentation for people and AI agents, if any. */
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
  if (!i || i.v !== 0 || !isDid(i.did) || typeof i.role !== 'string' || typeof i.name !== 'string' || typeof i.sig !== 'string') throw new Error('participant card: invalid format');
  if (!verifyBytes(i.did, fromB64u(i.sig), infoBytes(i), { live: true })) throw new Error('participant card: the signature does not match');
  return i;
}

/**
 * Get to know a participant by link: did, role, name. The card's signature is checked; from then on
 * all communication goes in signed messages from this did, so it cannot be impersonated.
 */
export async function discover(url: string, o: { signal?: AbortSignal } = {}): Promise<ParticipantInfo> {
  const res = await fetch(new URL(INFO_PATH, url), { keepalive: false, ...o });
  if (!res.ok) throw new Error(`${url}: no Accord participant card (HTTP ${res.status})`);
  return verifyInfo(await res.json());
}

/** Before sealing something for a participant we have not heard from: its keys come from its card, and the card must be of this did. */
export async function learnKeys(did: Did, url: string): Promise<void> {
  if (!keySetOf(did) && (await discover(url)).did !== did) throw new Error(`${url}: another participant is at this address`);
}
