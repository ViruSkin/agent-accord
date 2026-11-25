// Подтверждение встречи: подпись стороны ключом её роли в сделке, полученная рядом (QR-код; позже NFC,
// Bluetooth). Доказывает, что стороны встретились: пассажир сел в машину, получатель взял посылку. ADR 0012
import { canonicalBytes } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const MEETING_SIG_DOMAIN = 'aox/meeting/v0\n';
/** Сколько живёт токен: показал — отсканировали — отправили в сеть. */
export const MEETING_MAX_AGE_MS = 5 * 60_000;
const QR_PREFIX = 'aoxmeet:';

/** about — хеш того, что сторона подтверждает при встрече (например, акт выдачи или возврата); факт ДОЛЖЕН нести тот же about. */
export interface MeetingToken { role: string; escrow: string; nonce: string; at: number; about?: string; sig: string }

const bytes = (t: Omit<MeetingToken, 'sig'>) => concat(utf8(MEETING_SIG_DOMAIN), canonicalBytes({ role: t.role, escrow: t.escrow, nonce: t.nonce, at: t.at, ...(t.about !== undefined ? { about: t.about } : {}) }));

/** Токен встречи: подписывает ключ роли в этой сделке (одноразовый ключ сделки, не did человека). */
export function signMeeting(key: KeyPair, input: { role: string; escrow: string; about?: string; now?: number }): MeetingToken {
  const t = { role: input.role, escrow: input.escrow, nonce: toB64u(crypto.getRandomValues(new Uint8Array(16))), at: input.now ?? Date.now(), ...(input.about !== undefined ? { about: input.about } : {}) };
  return { ...t, sig: toB64u(signBytes(key.secretKey, bytes(t))) };
}

/** Проверка токена: подпись ключом роли, та же сделка, не старше MEETING_MAX_AGE_MS. */
/** about — что подтверждено фактом (поле about факта): токен с about годится только для факта с тем же about. */
export function meetingErrors(raw: unknown, input: { key: Did | undefined; escrow: string; now: number; about?: unknown }): string[] {
  const t = raw as MeetingToken;
  if (!t || typeof t !== 'object' || typeof t.role !== 'string' || typeof t.escrow !== 'string' || typeof t.nonce !== 'string' || !Number.isSafeInteger(t.at) || typeof t.sig !== 'string') return ['токен встречи: { role, escrow, nonce, at, sig }'];
  if (!input.key || !isDid(input.key)) return [`у роли ${t.role} нет ключа в сделке`];
  if (t.escrow !== input.escrow) return ['токен встречи — о другой сделке'];
  // акт в факте и акт в подписи — одно и то же: без акта в подписи факт с актом не подтверждён, и наоборот
  if ((t.about ?? undefined) !== (input.about ?? undefined)) return [t.about === undefined ? 'подтверждение встречи не покрывает акт факта' : 'подтверждение встречи — о другом акте'];
  if (t.at > input.now + 60_000 || input.now - t.at > MEETING_MAX_AGE_MS) return ['токен встречи устарел'];
  let sig: Uint8Array;
  try { sig = fromB64u(t.sig); } catch { return ['токен встречи: sig']; }
  return sig.length === 64 && verifyBytes(input.key, sig, bytes(t)) ? [] : ['подпись токена встречи не сходится'];
}

/** Строка для QR-кода и обратно. */
export const meetingToQr = (t: MeetingToken): string => QR_PREFIX + toB64u(utf8(JSON.stringify(t)));
export function meetingFromQr(s: string): MeetingToken {
  if (!s.startsWith(QR_PREFIX)) throw new Error('это не QR-код встречи AOX');
  return JSON.parse(new TextDecoder().decode(fromB64u(s.slice(QR_PREFIX.length)))) as MeetingToken;
}
