// Meeting proof over the near channel: Bluetooth LE, NFC (ADR 0026, spec: 05 §Meeting over the near channel).
// Instead of a picture that can be photographed and forwarded — a conversation of two devices nearby:
//   1. the checker (a courier, a car) sends a challenge: a fresh random challenge, a deal hint and its signature with the role key —
//      everything except challenge and the hint is encrypted with a key from (deal, challenge): an outsider learns neither the deal nor the roles;
//   2. the person's device finds the deal by the hint, verifies the other party's signature and measures the ping-pong round trip;
//   3. the person confirms — the device signs a meeting token for this challenge and only for the checker's key;
//   4. the checker measures the round trip itself and verifies the token. The token cannot be printed in advance: there is no challenge yet.
// The channel is an interface: the concrete BLE GATT or NFC ISO-DEP is implemented by the participant's device.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { signMeeting, meetingErrors, type MeetingToken } from './meeting.ts';
import { signHolderProof, holderProofErrors, type HolderProof } from './document.ts';
import type { HashId } from './canonical.ts';

/** Near channel: byte frames between two devices nearby. receive waits for the next frame no longer than timeoutMs. */
export interface ProximityLink {
  send(frame: Uint8Array): void;
  receive(timeoutMs: number): Promise<Uint8Array>;
  close(): void;
}

export const MEET_LINK_V = 1;
/** Largest ping-pong round trip over the near channel. Forwarding over a network (a relay) takes noticeably longer. */
export const MEET_MAX_RTT_MS = 30;
export const MEET_PINGS = 4;
/** How long to wait for the person's decision. */
export const MEET_CONFIRM_MS = 60_000;
const FRAME_MS = 2_000;

type Frame =
  | { t: 'hello'; v: number; challenge: string; hint: string; box: string }
  | { t: 'ping'; n: string } | { t: 'pong'; mac: string }
  | { t: 'token'; box: string } | { t: 'refuse'; reason: string } | { t: 'done' }
  | { t: 'entry'; v: number; challenge: string; venue: Did; at: number; sig: string } | { t: 'present'; hint: string } | { t: 'go' } | { t: 'proof'; box: string };

/** A deal for which the person's device is ready to confirm a meeting. peers — the role keys of this deal. */
export interface MeetingDeal { escrow: string; role: string; key: KeyPair; peers: Record<string, Did> }
/** What the person sees before confirming: the deal, whose role is asking and what is being confirmed (the act). */
export interface MeetingRequest { escrow: string; role: string; peerRole: string; about?: string; rttMs: number }

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const enc = (f: Frame) => utf8(JSON.stringify(f));
const dec = (b: Uint8Array): Frame => { const f = JSON.parse(new TextDecoder().decode(b)) as Frame; if (!f || typeof f !== 'object' || typeof f.t !== 'string') throw new Error('meeting frame'); return f; };
const linkKey = (escrow: string, challenge: string) => sha256(concat(utf8('accord/meet-key/v1\n'), utf8(escrow), utf8('\n'), fromB64u(challenge)));
/** Deal hint: the person's device finds its deal by it; an outsider without the deal id finds nothing. */
export const meetingHint = (escrow: string, challenge: string) => toB64u(sha256(concat(utf8('accord/meet-hint/v1\n'), utf8(escrow), utf8('\n'), fromB64u(challenge))).slice(0, 16));
const pongMac = (k: Uint8Array, n: string) => toB64u(sha256(concat(utf8('accord/meet-pong/v1\n'), k, fromB64u(n))).slice(0, 16));
const helloBytes = (h: { escrow: string; role: string; with: string; challenge: string; at: number; about?: string }) =>
  concat(utf8('accord/meet-hello/v1\n'), canonicalBytes({ escrow: h.escrow, role: h.role, with: h.with, challenge: h.challenge, at: h.at, ...(h.about !== undefined ? { about: h.about } : {}) }));
const AAD = utf8('accord/meet/v1');
const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
async function box(k: Uint8Array, v: unknown): Promise<string> {
  const iv = rand(12), key = await crypto.subtle.importKey('raw', buf(k), 'AES-GCM', false, ['encrypt']);
  return toB64u(concat(iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(iv), additionalData: buf(AAD) }, key, buf(utf8(JSON.stringify(v)))))));
}
async function unbox<T>(k: Uint8Array, s: string): Promise<T> {
  const b = fromB64u(s), key = await crypto.subtle.importKey('raw', buf(k), 'AES-GCM', false, ['decrypt']);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf(b.slice(0, 12)), additionalData: buf(AAD) }, key, buf(b.slice(12)))))) as T;
}
const next = async (link: ProximityLink, ms = FRAME_MS) => dec(await link.receive(ms));

/**
 * This is a check that someone on this link answers at once, not a proof of distance: whoever knows the deal id can answer pings from
 * nearby and relay the rest. The distance is up to the radio layer (NFC, Bluetooth LE); what protects the person is that they
 * confirm the meeting on their own device (spec 05 §Meeting).
 */
/** Measure the round trip: MEET_PINGS pings, each with a reply known only to whoever has the channel key. Returns the longest round trip. */
async function measure(link: ProximityLink, k: Uint8Array): Promise<number> {
  let worst = 0;
  for (let i = 0; i < MEET_PINGS; i++) {
    const n = toB64u(rand(16)), t0 = performance.now();
    link.send(enc({ t: 'ping', n }));
    const f = await next(link);
    const rtt = performance.now() - t0;
    if (f.t !== 'pong' || f.mac !== pongMac(k, n)) throw new Error('the reply to the ping does not match');
    worst = Math.max(worst, rtt);
  }
  return worst;
}
/** Answer pings until a frame of another kind arrives; return that frame. */
async function answerPings(link: ProximityLink, k: Uint8Array, ms: number): Promise<Frame> {
  for (;;) {
    const f = await next(link, ms);
    if (f.t !== 'ping') return f;
    link.send(enc({ t: 'pong', mac: pongMac(k, f.n) }));
  }
}

/**
 * The checking party (its fact will carry the proof): challenge, replies to pings, token, its own round trip measurement.
 * key — the key of its role in the deal; peerKey — the key of role with, whose proof is needed.
 */
export async function requestMeeting(link: ProximityLink, input: { key: KeyPair; role: string; with: string; escrow: string; peerKey: Did; about?: string; maxRttMs?: number; now?: () => number }): Promise<{ token: MeetingToken; rttMs: number }> {
  const now = input.now ?? Date.now;
  const challenge = toB64u(rand(16)), k = linkKey(input.escrow, challenge), at = now();
  const h = { escrow: input.escrow, role: input.role, with: input.with, challenge, at, ...(input.about !== undefined ? { about: input.about } : {}) };
  const sig = toB64u(signBytes(input.key, helloBytes(h)));
  link.send(enc({ t: 'hello', v: MEET_LINK_V, challenge, hint: meetingHint(input.escrow, challenge), box: await box(k, { role: h.role, with: h.with, at, about: h.about ?? null, sig }) }));
  const f = await answerPings(link, k, MEET_CONFIRM_MS);
  if (f.t === 'refuse') throw new Error(`meeting not confirmed: ${f.reason}`);
  if (f.t !== 'token') throw new Error('expected a meeting token');
  const token = await unbox<MeetingToken>(k, f.box);
  const errs = meetingErrors(token, { key: input.peerKey, escrow: input.escrow, now: now(), about: input.about, peer: input.key.did, challenge });
  if (token.role !== input.with) errs.push('the meeting token is from another role');
  if (errs.length) throw new Error(errs.join('; '));
  const rttMs = await measure(link, k);
  link.send(enc({ t: 'done' }));
  if (rttMs > (input.maxRttMs ?? MEET_MAX_RTT_MS)) throw new Error(`the other party is far away: round trip ${Math.round(rttMs)} ms — looks like relaying`);
  return { token, rttMs };
}

/**
 * The person's device: receive the challenge, find the deal by the hint, verify the other party's signature and the
 * round trip, ask the person and sign a token for this challenge only for the checker's key. null — a refusal (the
 * reason went to the other party).
 */
export async function answerMeeting(link: ProximityLink, input: { deals: MeetingDeal[]; confirm: (r: MeetingRequest) => boolean | Promise<boolean>; maxRttMs?: number; now?: () => number }): Promise<MeetingToken | null> {
  const now = input.now ?? Date.now;
  const refuse = (reason: string) => { link.send(enc({ t: 'refuse', reason })); return null; };
  const f = await next(link, MEET_CONFIRM_MS);
  if (f.t !== 'hello' || f.v !== MEET_LINK_V || typeof f.challenge !== 'string' || typeof f.hint !== 'string') return refuse('expected a meeting challenge');
  const deal = input.deals.find(d => meetingHint(d.escrow, f.challenge) === f.hint);
  if (!deal) return refuse('no such deal');
  const k = linkKey(deal.escrow, f.challenge);
  let inner: { role: string; with: string; at: number; about: string | null; sig: string };
  try { inner = await unbox(k, f.box); } catch { return refuse('the challenge could not be decrypted'); }
  if (inner.with !== deal.role) return refuse('the challenge is for another role');
  const peer = deal.peers[inner.role];
  if (!peer || !isDid(peer) || inner.role === deal.role) return refuse('there is no such role in the deal');
  if (!Number.isSafeInteger(inner.at) || Math.abs(now() - inner.at) > 60_000) return refuse('the challenge is out of date');
  const about = inner.about ?? undefined;
  let signed = false;
  try { signed = verifyBytes(peer, fromB64u(inner.sig), helloBytes({ escrow: deal.escrow, role: inner.role, with: inner.with, challenge: f.challenge, at: inner.at, ...(about !== undefined ? { about } : {}) }), { live: true }); } catch { /* not base64url */ }
  if (!signed) return refuse('the challenge is not signed by a party to the deal');
  const rttMs = await measure(link, k);
  if (rttMs > (input.maxRttMs ?? MEET_MAX_RTT_MS)) return refuse(`the other party is far away: round trip ${Math.round(rttMs)} ms`);
  if (!await input.confirm({ escrow: deal.escrow, role: deal.role, peerRole: inner.role, ...(about !== undefined ? { about } : {}), rttMs })) return refuse('the person did not confirm');
  const token = signMeeting(deal.key, { role: deal.role, escrow: deal.escrow, challenge: f.challenge, peer, ...(about !== undefined ? { about } : {}), now: now() });
  link.send(enc({ t: 'token', box: await box(k, token) }));
  const end = await answerPings(link, k, FRAME_MS * (MEET_PINGS + 1));
  return end.t === 'done' ? token : null;
}

// ---------- entry by a document (ticket) over the near channel, ADR 0027 ----------

/** A document the person's device is ready to enter with: the mark (as in the holder proof), who issued it, the holder's key. */
export interface EntryTicket { tag: HashId; issuer: Did; key: KeyPair; id?: string; label?: string }
/** What the person sees before entering: who is calling (the issuer) and which of its documents allow entry. */
export interface EntryRequest { venue: Did; tickets: EntryTicket[] }

const entryKey = (tag: string, challenge: string) => sha256(concat(utf8('accord/entry-key/v1\n'), utf8(tag), utf8('\n'), fromB64u(challenge)));
/** Document hint: the turnstile finds the ticket among the issued ones by it; an outsider learns neither the ticket nor its holder. */
export const entryHint = (tag: string, challenge: string) => toB64u(sha256(concat(utf8('accord/entry-hint/v1\n'), utf8(tag), utf8('\n'), fromB64u(challenge))).slice(0, 16));
const entryHelloBytes = (h: { venue: Did; challenge: string; at: number }) => concat(utf8('accord/entry-hello/v1\n'), canonicalBytes({ venue: h.venue, challenge: h.challenge, at: h.at }));

/**
 * Turnstile (the document's issuer): a challenge with its signature, a hint from the phone — which ticket, a ping-pong
 * round trip, a holder proof for this challenge and for itself (for). tags — marks of the issued documents; holderOf —
 * who holds the document now (a transferable one — by the network). Returns the mark and the proof; using up the
 * document is up to the caller.
 */
export async function requestEntry(link: ProximityLink, input: { key: KeyPair; tags: HashId[]; holderOf: (tag: HashId) => Did | null | Promise<Did | null>; maxRttMs?: number; now?: () => number }): Promise<{ tag: HashId; proof: HolderProof; rttMs: number }> {
  const now = input.now ?? Date.now;
  const fail = (reason: string): never => { link.send(enc({ t: 'refuse', reason })); throw new Error(reason); };
  const challenge = toB64u(rand(16)), at = now(), venue = input.key.did;
  link.send(enc({ t: 'entry', v: MEET_LINK_V, challenge, venue, at, sig: toB64u(signBytes(input.key, entryHelloBytes({ venue, challenge, at }))) }));
  const f = await next(link, MEET_CONFIRM_MS);
  if (f.t === 'refuse') throw new Error(`entry not confirmed: ${f.reason}`);
  if (f.t !== 'present' || typeof f.hint !== 'string') return fail('expected a ticket');
  const tag = input.tags.find(t => entryHint(t, challenge) === f.hint);
  if (!tag) return fail('we did not issue such a ticket');
  const k = entryKey(tag, challenge);
  const rttMs = await measure(link, k);
  link.send(enc({ t: 'go' }));
  const p = await answerPings(link, k, FRAME_MS * (MEET_PINGS + 2));
  if (p.t === 'refuse') throw new Error(`entry not confirmed: ${p.reason}`);
  if (p.t !== 'proof') return fail('expected a holder proof');
  if (rttMs > (input.maxRttMs ?? MEET_MAX_RTT_MS)) return fail(`the phone is far away: round trip ${Math.round(rttMs)} ms — looks like relaying`);
  let proof: HolderProof;
  try { proof = await unbox<HolderProof>(k, p.box); } catch { return fail('the proof could not be decrypted'); }
  const holder = await input.holderOf(tag);
  if (!holder) return fail('the ticket is not registered in the network');
  const errs = holderProofErrors(proof, { tag, holder, requester: venue, challenge, now: new Date(now()) });
  if (errs.length) return fail(errs.join('; '));
  link.send(enc({ t: 'done' }));
  return { tag, proof, rttMs };
}

/**
 * The person's phone at the entrance: verify the issuer's signature, ask the person which ticket to use (confirm
 * returns the mark or null), measure the round trip and sign a holder proof for this challenge only for the turnstile.
 * null — a refusal (the reason went to the turnstile).
 */
export async function answerEntry(link: ProximityLink, input: { tickets: EntryTicket[]; confirm: (r: EntryRequest) => HashId | null | Promise<HashId | null>; maxRttMs?: number; now?: () => number }): Promise<HolderProof | null> {
  const now = input.now ?? Date.now;
  const refuse = (reason: string) => { link.send(enc({ t: 'refuse', reason })); return null; };
  const f = await next(link, MEET_CONFIRM_MS);
  if (f.t !== 'entry' || f.v !== MEET_LINK_V || typeof f.challenge !== 'string' || !isDid(f.venue) || !Number.isSafeInteger(f.at)) return refuse('expected an entry challenge');
  if (Math.abs(now() - f.at) > 60_000) return refuse('the challenge is out of date');
  let ok = false;
  try { ok = verifyBytes(f.venue, fromB64u(f.sig), entryHelloBytes({ venue: f.venue, challenge: f.challenge, at: f.at }), { live: true }); } catch { ok = false; }
  if (!ok) return refuse('the challenge is not signed by whoever is calling');
  const mine = input.tickets.filter(t => t.issuer === f.venue);
  if (!mine.length) return refuse('I have none of your tickets');
  const tag = await input.confirm({ venue: f.venue, tickets: mine });
  const t = tag ? mine.find(x => x.tag === tag) : undefined;
  if (!t) return refuse('the person did not confirm');
  link.send(enc({ t: 'present', hint: entryHint(t.tag, f.challenge) }));
  const k = entryKey(t.tag, f.challenge);
  const g = await answerPings(link, k, MEET_CONFIRM_MS);
  if (g.t === 'refuse') return null;
  if (g.t !== 'go') return refuse('expected a round trip measurement');
  const rttMs = await measure(link, k);
  if (rttMs > (input.maxRttMs ?? MEET_MAX_RTT_MS)) return refuse(`the turnstile is far away: round trip ${Math.round(rttMs)} ms`);
  const proof = signHolderProof(t.key, t.tag, new Date(now()), f.venue, f.challenge);
  link.send(enc({ t: 'proof', box: await box(k, proof) }));
  // the turnstile now asks the network who holds the document: this takes as long as the network needs
  const end = await next(link, MEET_CONFIRM_MS);
  return end.t === 'done' ? proof : null;
}

/** Tag for BLE advertising: random for each session — it reveals neither the person nor the deal. */
export const meetingBeacon = (): string => toB64u(rand(16));

/**
 * A pair of connected near-channel ends in memory — for tests and demos (instead of radio). delayMs — one-way
 * delay: this is how relaying over a network is tested.
 */
export function proximityPair(opts: { delayMs?: number } = {}): [ProximityLink, ProximityLink] {
  const make = () => ({ queue: [] as Uint8Array[], waiter: null as ((b: Uint8Array) => void) | null, closed: false });
  const a = make(), b = make();
  const deliver = (to: ReturnType<typeof make>, frame: Uint8Array) => {
    const put = () => { if (to.closed) return; if (to.waiter) { const w = to.waiter; to.waiter = null; w(frame); } else to.queue.push(frame); };
    if (opts.delayMs) setTimeout(put, opts.delayMs); else queueMicrotask(put);
  };
  const end = (me: ReturnType<typeof make>, other: ReturnType<typeof make>): ProximityLink => ({
    send: f => deliver(other, f),
    receive: ms => new Promise((resolve, reject) => {
      const q = me.queue.shift();
      if (q) return resolve(q);
      if (me.closed) return reject(new Error('the channel is closed'));
      const t = setTimeout(() => { me.waiter = null; reject(new Error('no reply over the near channel')); }, ms);
      me.waiter = x => { clearTimeout(t); resolve(x); };
    }),
    close: () => { me.closed = true; other.closed = true; },
  });
  return [end(a, b), end(b, a)];
}
