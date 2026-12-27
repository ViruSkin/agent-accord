// Сотрудник организации (курьер, кассир, мастер): на его устройстве — ключ роли одной сделки, а не ключ организации.
// Узел организации выдаёт ключ по подписке и забирает его по закрытию сделки. spec: 01 §Сотрудники организации, ADR 0063
import { keyPairFromSeed, type Did, type KeyPair } from './identity.ts';
import { fromB64u } from './bytes.ts';
import type { Json } from './canonical.ts';
import { seal, unseal, type Sealed } from './sealed.ts';
import { subscribeStream, type StreamSubscription } from './ws.ts';

/** Поток: устройство сотрудника подписывается у узла своей организации (конверт подписан ключом сотрудника). */
export const MT_STAFF_WATCH = 'staff.watch';
/** Узел → сотрудник: поручения со своими ключами ролей (при подписке — все действующие). */
export const MT_STAFF_ASSIGN = 'staff.assign';
/** Узел → сотрудник: поручение снято (сделка закрыта, передана другому, сотрудник исключён) — ключ стереть. */
export const MT_STAFF_RELEASE = 'staff.release';

/** Поручение в потоке: ключ роли запечатан для сотрудника; peers — ключи ролей сделки (из соглашения). */
export interface StaffAssignment { escrow: string; role: string; key: Sealed; peers: Record<string, Did>; task?: Json }
/** Поручение у сотрудника: ключ роли открыт. Годится как сделка для встречи по ближнему каналу (MeetingDeal). */
export interface StaffTask { escrow: string; role: string; key: KeyPair; peers: Record<string, Did>; task?: Json }

/** Запечатать ключ роли (секрет 32 байта, base64url) для устройства сотрудника. */
export async function staffAssignment(staff: Did, a: { escrow: string; role: string; seed: string; peers: Record<string, Did>; task?: Json }): Promise<StaffAssignment> {
  return { escrow: a.escrow, role: a.role, key: await seal(a.seed, [staff]), peers: a.peers, ...(a.task !== undefined ? { task: a.task } : {}) };
}

/** Открыть поручение: ключ из секрета ДОЛЖЕН совпасть с ключом этой роли в сделке, иначе поручение отбрасывается. */
export async function openAssignment(keys: KeyPair, a: StaffAssignment): Promise<StaffTask | null> {
  try {
    const key = keyPairFromSeed(fromB64u(String(await unseal(a.key, keys))));
    if (a.peers?.[a.role] !== key.did) return null;
    return { escrow: a.escrow, role: a.role, key, peers: a.peers, ...(a.task !== undefined ? { task: a.task } : {}) };
  } catch { return null; }
}

/**
 * Устройство сотрудника: подписаться на поручения у узла организации. Поручения приходят в момент выдачи, снятие —
 * в момент закрытия сделки; tasks() — действующие. Ключ снятого поручения забывается.
 */
export function watchStaffTasks(url: string, keys: KeyPair, node: Did, h: { onAssign?: (t: StaffTask) => void; onRelease?: (escrow: string) => void; onClose?: () => void } = {}): StreamSubscription & { tasks(): StaffTask[]; task(escrow: string): StaffTask | undefined } {
  const tasks = new Map<string, StaffTask>();
  let q: Promise<void> = Promise.resolve();
  const sub = subscribeStream(url, keys, node, MT_STAFF_WATCH, null, {
    onEvent: env => {
      q = q.then(async () => {
        if (env.type === MT_STAFF_ASSIGN) {
          for (const a of ((env.body as { tasks?: StaffAssignment[] } | null)?.tasks ?? [])) {
            const t = await openAssignment(keys, a);
            if (t) { tasks.set(t.escrow, t); h.onAssign?.(t); }
          }
        } else if (env.type === MT_STAFF_RELEASE) {
          const e = String((env.body as { escrow?: unknown } | null)?.escrow);
          if (tasks.delete(e)) h.onRelease?.(e);
        }
      }).catch(() => { /* испорченное поручение не ломает поток */ });
    },
    onClose: () => { tasks.clear(); h.onClose?.(); },
    onError: () => { tasks.clear(); },
  });
  return { close: () => { tasks.clear(); sub.close(); }, ready: sub.ready.then(() => q), tasks: () => [...tasks.values()], task: e => tasks.get(e) };
}
