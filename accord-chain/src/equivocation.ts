// Двойной голос валидатора (spec 12 §Двойной голос): два подписанных голоса одного валидатора за разные блоки
// на одной высоте, в одном раунде и шаге. Доказательство проверяет кто угодно; сеть изымает депозит и снимает роль.
import { voteOk, type Vote } from './block.ts';

export interface Equivocation { validator: string; height: number; round: number; kind: Vote['kind']; key: string }

/** Проверить пару голосов: null — это не доказательство (с причиной в errors). */
export function equivocationOf(votes: unknown, chain: string): { ok: true; e: Equivocation } | { ok: false; error: string } {
  if (!Array.isArray(votes) || votes.length !== 2) return { ok: false, error: 'votes: два голоса' };
  const [a, b] = votes as [Vote, Vote];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return { ok: false, error: 'votes: два голоса' };
  if (a.chain !== chain || b.chain !== chain) return { ok: false, error: 'голос из другой сети' };
  if (a.validator !== b.validator) return { ok: false, error: 'голоса разных валидаторов' };
  if (a.kind !== b.kind || a.height !== b.height || a.round !== b.round) return { ok: false, error: 'голоса за разные шаги' };
  if (!Number.isSafeInteger(a.height) || !Number.isSafeInteger(a.round)) return { ok: false, error: 'height, round: целые' };
  if (a.block === b.block) return { ok: false, error: 'голоса за один и тот же блок — не двойной голос' };
  if (!voteOk(a) || !voteOk(b)) return { ok: false, error: 'подпись голоса не сходится' };
  return { ok: true, e: { validator: a.validator, height: a.height, round: a.round, kind: a.kind, key: `${a.validator}:${a.height}:${a.round}:${a.kind}` } };
}
