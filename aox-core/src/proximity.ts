// Подтверждение встречи по ближнему каналу: Bluetooth LE, NFC (ADR 0026, spec: 05 §Встреча по ближнему каналу).
// Вместо картинки, которую можно сфотографировать и переслать, — разговор двух устройств рядом:
//   1. проверяющий (курьер, машина) шлёт вызов: свежее случайное challenge, подсказку о сделке и свою подпись ключом роли —
//      всё, кроме challenge и подсказки, зашифровано ключом из (сделка, challenge): посторонний не узнаёт ни сделку, ни роли;
//   2. устройство человека находит сделку по подсказке, проверяет подпись другой стороны и меряет круг «пинг–понг»;
//   3. человек подтверждает — устройство подписывает токен встречи на этот challenge и только для ключа проверяющего;
//   4. проверяющий меряет круг сам и проверяет токен. Токен заранее не напечатать: вызова ещё нет.
// Канал — интерфейс: конкретный BLE GATT или NFC ISO-DEP реализует устройство участника.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { signMeeting, meetingErrors, type MeetingToken } from './meeting.ts';

/** Ближний канал: кадры байтов между двумя устройствами рядом. receive ждёт следующий кадр не дольше timeoutMs. */
export interface ProximityLink {
  send(frame: Uint8Array): void;
  receive(timeoutMs: number): Promise<Uint8Array>;
  close(): void;
}

export const MEET_LINK_V = 1;
/** Наибольший круг «пинг–понг» по ближнему каналу. Пересылка через сеть (ретранслятор) даёт заметно больше. */
export const MEET_MAX_RTT_MS = 30;
export const MEET_PINGS = 4;
/** Сколько ждать решения человека. */
export const MEET_CONFIRM_MS = 60_000;
const FRAME_MS = 2_000;

type Frame =
  | { t: 'hello'; v: number; challenge: string; hint: string; box: string }
  | { t: 'ping'; n: string } | { t: 'pong'; mac: string }
  | { t: 'token'; box: string } | { t: 'refuse'; reason: string } | { t: 'done' };

/** Сделка, по которой устройство человека готово подтвердить встречу. peers — ключи ролей этой сделки. */
export interface MeetingDeal { escrow: string; role: string; key: KeyPair; peers: Record<string, Did> }
/** Что видит человек перед подтверждением: сделка, чья роль просит и что подтверждается (акт). */
export interface MeetingRequest { escrow: string; role: string; peerRole: string; about?: string; rttMs: number }

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const enc = (f: Frame) => utf8(JSON.stringify(f));
const dec = (b: Uint8Array): Frame => { const f = JSON.parse(new TextDecoder().decode(b)) as Frame; if (!f || typeof f !== 'object' || typeof f.t !== 'string') throw new Error('кадр встречи'); return f; };
const linkKey = (escrow: string, challenge: string) => sha256(concat(utf8('aox/meet-key/v1\n'), utf8(escrow), utf8('\n'), fromB64u(challenge)));
/** Подсказка о сделке: по ней устройство человека находит свою сделку, посторонний без id сделки — ничего. */
export const meetingHint = (escrow: string, challenge: string) => toB64u(sha256(concat(utf8('aox/meet-hint/v1\n'), utf8(escrow), utf8('\n'), fromB64u(challenge))).slice(0, 16));
const pongMac = (k: Uint8Array, n: string) => toB64u(sha256(concat(utf8('aox/meet-pong/v1\n'), k, fromB64u(n))).slice(0, 16));
const helloBytes = (h: { escrow: string; role: string; with: string; challenge: string; at: number; about?: string }) =>
  concat(utf8('aox/meet-hello/v1\n'), canonicalBytes({ escrow: h.escrow, role: h.role, with: h.with, challenge: h.challenge, at: h.at, ...(h.about !== undefined ? { about: h.about } : {}) }));
const AAD = utf8('aox/meet/v1');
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

/** Измерить круг: MEET_PINGS раз «пинг» и ответ, который знает только тот, у кого ключ канала. Возвращает наибольший круг. */
async function measure(link: ProximityLink, k: Uint8Array): Promise<number> {
  let worst = 0;
  for (let i = 0; i < MEET_PINGS; i++) {
    const n = toB64u(rand(16)), t0 = performance.now();
    link.send(enc({ t: 'ping', n }));
    const f = await next(link);
    const rtt = performance.now() - t0;
    if (f.t !== 'pong' || f.mac !== pongMac(k, n)) throw new Error('ответ на пинг не сходится');
    worst = Math.max(worst, rtt);
  }
  return worst;
}
/** Отвечать на пинги, пока не придёт кадр другого вида; его и вернуть. */
async function answerPings(link: ProximityLink, k: Uint8Array, ms: number): Promise<Frame> {
  for (;;) {
    const f = await next(link, ms);
    if (f.t !== 'ping') return f;
    link.send(enc({ t: 'pong', mac: pongMac(k, f.n) }));
  }
}

/**
 * Проверяющая сторона (её факт понесёт подтверждение): вызов, ответы на пинги, токен, свой замер круга.
 * key — ключ её роли role в сделке; peerKey — ключ роли with, чьё подтверждение нужно.
 */
export async function requestMeeting(link: ProximityLink, input: { key: KeyPair; role: string; with: string; escrow: string; peerKey: Did; about?: string; maxRttMs?: number; now?: () => number }): Promise<{ token: MeetingToken; rttMs: number }> {
  const now = input.now ?? Date.now;
  const challenge = toB64u(rand(16)), k = linkKey(input.escrow, challenge), at = now();
  const h = { escrow: input.escrow, role: input.role, with: input.with, challenge, at, ...(input.about !== undefined ? { about: input.about } : {}) };
  const sig = toB64u(signBytes(input.key, helloBytes(h)));
  link.send(enc({ t: 'hello', v: MEET_LINK_V, challenge, hint: meetingHint(input.escrow, challenge), box: await box(k, { role: h.role, with: h.with, at, about: h.about ?? null, sig }) }));
  const f = await answerPings(link, k, MEET_CONFIRM_MS);
  if (f.t === 'refuse') throw new Error(`встреча не подтверждена: ${f.reason}`);
  if (f.t !== 'token') throw new Error('ожидался токен встречи');
  const token = await unbox<MeetingToken>(k, f.box);
  const errs = meetingErrors(token, { key: input.peerKey, escrow: input.escrow, now: now(), about: input.about, peer: input.key.did, challenge });
  if (token.role !== input.with) errs.push('токен встречи — от другой роли');
  if (errs.length) throw new Error(errs.join('; '));
  const rttMs = await measure(link, k);
  link.send(enc({ t: 'done' }));
  if (rttMs > (input.maxRttMs ?? MEET_MAX_RTT_MS)) throw new Error(`другая сторона далеко: круг ${Math.round(rttMs)} мс — похоже на пересылку`);
  return { token, rttMs };
}

/**
 * Устройство человека: принять вызов, найти сделку по подсказке, проверить подпись другой стороны и круг, спросить
 * человека и подписать токен на этот вызов только для ключа проверяющего. null — отказ (причина ушла другой стороне).
 */
export async function answerMeeting(link: ProximityLink, input: { deals: MeetingDeal[]; confirm: (r: MeetingRequest) => boolean | Promise<boolean>; maxRttMs?: number; now?: () => number }): Promise<MeetingToken | null> {
  const now = input.now ?? Date.now;
  const refuse = (reason: string) => { link.send(enc({ t: 'refuse', reason })); return null; };
  const f = await next(link, MEET_CONFIRM_MS);
  if (f.t !== 'hello' || f.v !== MEET_LINK_V || typeof f.challenge !== 'string' || typeof f.hint !== 'string') return refuse('ожидался вызов встречи');
  const deal = input.deals.find(d => meetingHint(d.escrow, f.challenge) === f.hint);
  if (!deal) return refuse('нет такой сделки');
  const k = linkKey(deal.escrow, f.challenge);
  let inner: { role: string; with: string; at: number; about: string | null; sig: string };
  try { inner = await unbox(k, f.box); } catch { return refuse('вызов не расшифрован'); }
  if (inner.with !== deal.role) return refuse('вызов — к другой роли');
  const peer = deal.peers[inner.role];
  if (!peer || !isDid(peer) || inner.role === deal.role) return refuse('такой роли нет в сделке');
  if (!Number.isSafeInteger(inner.at) || Math.abs(now() - inner.at) > 60_000) return refuse('вызов устарел');
  const about = inner.about ?? undefined;
  if (!verifyBytes(peer, fromB64u(inner.sig), helloBytes({ escrow: deal.escrow, role: inner.role, with: inner.with, challenge: f.challenge, at: inner.at, ...(about !== undefined ? { about } : {}) })))
    return refuse('вызов подписан не стороной сделки');
  const rttMs = await measure(link, k);
  if (rttMs > (input.maxRttMs ?? MEET_MAX_RTT_MS)) return refuse(`другая сторона далеко: круг ${Math.round(rttMs)} мс`);
  if (!await input.confirm({ escrow: deal.escrow, role: deal.role, peerRole: inner.role, ...(about !== undefined ? { about } : {}), rttMs })) return refuse('человек не подтвердил');
  const token = signMeeting(deal.key, { role: deal.role, escrow: deal.escrow, challenge: f.challenge, peer, ...(about !== undefined ? { about } : {}), now: now() });
  link.send(enc({ t: 'token', box: await box(k, token) }));
  const end = await answerPings(link, k, FRAME_MS * (MEET_PINGS + 1));
  return end.t === 'done' ? token : null;
}

/** Метка для рекламы по BLE: случайная на каждый сеанс — по ней не узнать ни человека, ни сделку. */
export const meetingBeacon = (): string => toB64u(rand(16));

/**
 * Пара связанных концов ближнего канала в памяти — для тестов и демо (вместо радио). delayMs — задержка в одну
 * сторону: так проверяется пересылка через сеть.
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
      if (me.closed) return reject(new Error('канал закрыт'));
      const t = setTimeout(() => { me.waiter = null; reject(new Error('нет ответа по ближнему каналу')); }, ms);
      me.waiter = x => { clearTimeout(t); resolve(x); };
    }),
    close: () => { me.closed = true; other.closed = true; },
  });
  return [end(a, b), end(b, a)];
}
