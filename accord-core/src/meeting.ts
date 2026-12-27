// Подтверждение встречи: подпись стороны ключом её роли в сделке, полученная рядом — по ближнему радиоканалу
// (Bluetooth LE, NFC; proximity.ts, ADR 0026). Доказывает, что стороны встретились: пассажир сел в машину, получатель
// взял посылку. ADR 0012. Строка accordmeet: — только транспорт концепта и тестов, в целевой архитектуре её нет.
import { canonicalBytes } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const MEETING_SIG_DOMAIN = 'accord/meeting/v0\n';
/** Сколько живёт токен без вызова (строка, картинка): показал — отсканировали — отправили в сеть. */
export const MEETING_MAX_AGE_MS = 5 * 60_000;
/** Расхождение часов устройств и сети, которое прощается. */
export const MEETING_CLOCK_SKEW_MS = 60_000;
const QR_PREFIX = 'accordmeet:';

/**
 * about — хеш того, что сторона подтверждает при встрече (например, акт выдачи или возврата); факт ДОЛЖЕН нести тот же about.
 * challenge и peer — токен получен по ближнему каналу (ADR 0026): ответ на свежий вызов другой стороны и только для неё
 * (peer — ключ её роли в сделке). Такой токен заранее не напечатать и не переслать: вызова ещё нет.
 */
export interface MeetingToken { role: string; escrow: string; nonce: string; at: number; about?: string; challenge?: string; peer?: Did; sig: string }

const bytes = (t: Omit<MeetingToken, 'sig'>) => concat(utf8(MEETING_SIG_DOMAIN), canonicalBytes({ role: t.role, escrow: t.escrow, nonce: t.nonce, at: t.at,
  ...(t.about !== undefined ? { about: t.about } : {}), ...(t.challenge !== undefined ? { challenge: t.challenge } : {}), ...(t.peer !== undefined ? { peer: t.peer } : {}) }));

/** Токен встречи: подписывает ключ роли в этой сделке (одноразовый ключ сделки, не did человека). */
export function signMeeting(key: KeyPair, input: { role: string; escrow: string; about?: string; challenge?: string; peer?: Did; now?: number }): MeetingToken {
  const t = { role: input.role, escrow: input.escrow, nonce: toB64u(crypto.getRandomValues(new Uint8Array(16))), at: input.now ?? Date.now(),
    ...(input.about !== undefined ? { about: input.about } : {}), ...(input.challenge !== undefined ? { challenge: input.challenge } : {}), ...(input.peer !== undefined ? { peer: input.peer } : {}) };
  return { ...t, sig: toB64u(signBytes(key, bytes(t))) };
}

/**
 * Проверка токена: подпись ключом роли, та же сделка. Токен без вызова — не старше MEETING_MAX_AGE_MS. Токен ближнего
 * канала (challenge и peer) заранее не подписать, поэтому срока у него нет: подписан не раньше since (блокировки
 * сделки) — встреча без связи уходит в сеть, когда связь появится (ADR 0090).
 */
/** about — что подтверждено фактом (поле about факта): токен с about годится только для факта с тем же about. */
/** peer — ключ роли, которая несёт токен в своём факте: токен с peer годится только ей. */
export function meetingErrors(raw: unknown, input: { key: Did | undefined; escrow: string; now: number; since?: number; about?: unknown; peer?: Did; challenge?: string }): string[] {
  const t = raw as MeetingToken;
  if (!t || typeof t !== 'object' || typeof t.role !== 'string' || typeof t.escrow !== 'string' || typeof t.nonce !== 'string' || !Number.isSafeInteger(t.at) || typeof t.sig !== 'string') return ['токен встречи: { role, escrow, nonce, at, sig }'];
  if (!input.key || !isDid(input.key)) return [`у роли ${t.role} нет ключа в сделке`];
  if (t.escrow !== input.escrow) return ['токен встречи — о другой сделке'];
  // акт в факте и акт в подписи — одно и то же: без акта в подписи факт с актом не подтверждён, и наоборот
  if ((t.about ?? undefined) !== (input.about ?? undefined)) return [t.about === undefined ? 'подтверждение встречи не покрывает акт факта' : 'подтверждение встречи — о другом акте'];
  if ((t.challenge === undefined) !== (t.peer === undefined) || (t.challenge !== undefined && typeof t.challenge !== 'string') || (t.peer !== undefined && !isDid(t.peer))) return ['токен встречи: challenge и peer — вместе'];
  if (t.at > input.now + MEETING_CLOCK_SKEW_MS) return ['токен встречи — из будущего'];
  if (t.challenge === undefined ? input.now - t.at > MEETING_MAX_AGE_MS : input.since !== undefined && t.at < input.since - MEETING_CLOCK_SKEW_MS) return ['токен встречи устарел'];
  if (t.peer !== undefined && input.peer !== undefined && t.peer !== input.peer) return ['подтверждение встречи выдано другой стороне'];
  if (input.challenge !== undefined && t.challenge !== input.challenge) return ['подтверждение встречи — не на наш вызов'];
  let sig: Uint8Array;
  try { sig = fromB64u(t.sig); } catch { return ['токен встречи: sig']; }
  return verifyBytes(input.key, sig, bytes(t)) ? [] : ['подпись токена встречи не сходится'];
}

/** Текстовая строка токена и обратно — транспорт концепта и тестов (в целевой архитектуре — ближний канал, proximity.ts). */
export const meetingToQr = (t: MeetingToken): string => QR_PREFIX + toB64u(utf8(JSON.stringify(t)));
export function meetingFromQr(s: string): MeetingToken {
  if (!s.startsWith(QR_PREFIX)) throw new Error('это не QR-код встречи Accord');
  return JSON.parse(new TextDecoder().decode(fromB64u(s.slice(QR_PREFIX.length)))) as MeetingToken;
}
