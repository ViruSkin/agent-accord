// Meeting proof: a party's signature with the key of its role in the deal, obtained nearby — over a near radio channel
// (Bluetooth LE, NFC; proximity.ts, ADR 0026). Proves that the parties met: the passenger got into the car, the
// recipient took the parcel. ADR 0012. The accordmeet: string is only a transport for the concept and tests, it is
// absent from the target architecture.
import { canonicalBytes } from './canonical.ts';
import { historyFor, isDid, signBytes, verifyBytes, type Did, type KeyHistories, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const MEETING_SIG_DOMAIN = 'accord/meeting/v0\n';
/** How long a token without a challenge lives (a string, a picture): shown — scanned — sent to the network. */
export const MEETING_MAX_AGE_MS = 5 * 60_000;
/** Tolerated clock difference between devices and the network. */
export const MEETING_CLOCK_SKEW_MS = 60_000;
const QR_PREFIX = 'accordmeet:';

/**
 * about — hash of what the party confirms at the meeting (for example, a handover or return act); the fact MUST carry
 * the same about. challenge and peer — the token was obtained over the near channel (ADR 0026): a reply to a fresh
 * challenge from the other party and only for it (peer — the key of its role in the deal). Such a token cannot be
 * printed in advance or forwarded: there is no challenge yet.
 */
export interface MeetingToken { role: string; escrow: string; nonce: string; at: number; about?: string; challenge?: string; peer?: Did; sig: string }

const bytes = (t: Omit<MeetingToken, 'sig'>) => concat(utf8(MEETING_SIG_DOMAIN), canonicalBytes({ role: t.role, escrow: t.escrow, nonce: t.nonce, at: t.at,
  ...(t.about !== undefined ? { about: t.about } : {}), ...(t.challenge !== undefined ? { challenge: t.challenge } : {}), ...(t.peer !== undefined ? { peer: t.peer } : {}) }));

/** Meeting token: signed by the role key in this deal (a one-time deal key, not the person's did). */
export function signMeeting(key: KeyPair, input: { role: string; escrow: string; about?: string; challenge?: string; peer?: Did; now?: number }): MeetingToken {
  const t = { role: input.role, escrow: input.escrow, nonce: toB64u(crypto.getRandomValues(new Uint8Array(16))), at: input.now ?? Date.now(),
    ...(input.about !== undefined ? { about: input.about } : {}), ...(input.challenge !== undefined ? { challenge: input.challenge } : {}), ...(input.peer !== undefined ? { peer: input.peer } : {}) };
  return { ...t, sig: toB64u(signBytes(key, bytes(t))) };
}

/**
 * Token verification: signed by the role key, the same deal. A token without a challenge is no older than
 * MEETING_MAX_AGE_MS. A near-channel token (challenge and peer) cannot be signed in advance, so it has no expiry: it is
 * signed no earlier than since (the locking of the deal) — an offline meeting goes to the network when the connection
 * appears (ADR 0090).
 */
/** about — what is confirmed by the fact (the about field of the fact): a token with about is valid only for a fact with the same about. */
/** peer — the key of the role that carries the token in its fact: a token with peer is valid only for it. */
export function meetingErrors(raw: unknown, input: { key: Did | undefined; escrow: string; now: number; since?: number; about?: unknown; peer?: Did; challenge?: string } & KeyHistories): string[] {
  const t = raw as MeetingToken;
  if (!t || typeof t !== 'object' || typeof t.role !== 'string' || typeof t.escrow !== 'string' || typeof t.nonce !== 'string' || !Number.isSafeInteger(t.at) || typeof t.sig !== 'string') return ['meeting token: { role, escrow, nonce, at, sig }'];
  if (!input.key || !isDid(input.key)) return [`role ${t.role} has no key in the deal`];
  if (t.escrow !== input.escrow) return ['the meeting token is about another deal'];
  // the act in the fact and the act in the signature are the same thing: without an act in the signature a fact with an
  // act is not confirmed, and vice versa
  if ((t.about ?? undefined) !== (input.about ?? undefined)) return [t.about === undefined ? 'the meeting proof does not cover the act of the fact' : 'the meeting proof is about another act'];
  if ((t.challenge === undefined) !== (t.peer === undefined) || (t.challenge !== undefined && typeof t.challenge !== 'string') || (t.peer !== undefined && !isDid(t.peer))) return ['meeting token: challenge and peer go together'];
  if (t.at > input.now + MEETING_CLOCK_SKEW_MS) return ['the meeting token is from the future'];
  if (t.challenge === undefined ? input.now - t.at > MEETING_MAX_AGE_MS : input.since !== undefined && t.at < input.since - MEETING_CLOCK_SKEW_MS) return ['the meeting token is out of date'];
  if (t.peer !== undefined && input.peer !== undefined && t.peer !== input.peer) return ['the meeting proof is issued to another party'];
  if (input.challenge !== undefined && t.challenge !== input.challenge) return ['the meeting proof is not for our challenge'];
  let sig: Uint8Array;
  try { sig = fromB64u(t.sig); } catch { return ['meeting token: sig']; }
  return verifyBytes(input.key, sig, bytes(t), { live: true, ...historyFor(input, input.key) }) ? [] : ['the meeting token signature does not match'];
}

/** Text string of the token and back — a transport for the concept and tests (in the target architecture — the near channel, proximity.ts). */
export const meetingToQr = (t: MeetingToken): string => QR_PREFIX + toB64u(utf8(JSON.stringify(t)));
export function meetingFromQr(s: string): MeetingToken {
  if (!s.startsWith(QR_PREFIX)) throw new Error('this is not an Accord meeting QR code');
  return JSON.parse(new TextDecoder().decode(fromB64u(s.slice(QR_PREFIX.length)))) as MeetingToken;
}
