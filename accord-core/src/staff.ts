// An organization's staff member (courier, cashier, technician): their device holds the role key of one deal, not the
// organization's key. The organization's node issues the key over a subscription and takes it back when the deal
// closes. spec: 01 §Organization staff, ADR 0063
import { keyPairFromHistory, type Did, type KeyPair, type KeyRotation, type KeySetHead } from './identity.ts';
import { fromB64u, toB64u } from './bytes.ts';
import type { HashId, Json } from './canonical.ts';
import { seal, unseal, type Sealed } from './sealed.ts';
import { subscribeStream, type StreamSubscription } from './ws.ts';

/** Stream: a staff member's device subscribes at its organization's node (the envelope is signed with the staff member's key). */
export const MT_STAFF_WATCH = 'staff.watch';
/** Node → staff member: assignments with their role keys (on subscription — all active ones). */
export const MT_STAFF_ASSIGN = 'staff.assign';
/** Node → staff member: the assignment is withdrawn (the deal is closed, handed to another, the staff member removed) — erase the key. */
export const MT_STAFF_RELEASE = 'staff.release';

/** An assignment in the stream: the role key is sealed for the staff member; peers — the role keys of the deal (from the agreement). */
export interface StaffAssignment { escrow: string; role: string; key: Sealed; peers: Record<string, Did>; task?: Json }
/** An assignment at the staff member: the role key is open. Works as a deal for a near-channel meeting (MeetingDeal). */
export interface StaffTask { escrow: string; role: string; key: KeyPair; peers: Record<string, Did>; task?: Json }

/**
 * What a staff member's device gets: the present secret of the role key and the public history. The secret of the next set stays at the
 * organization: with it the organization replaces the key when it takes the assignment back, and the device cannot.
 */
export interface RoleKeySecret { seed: string; next: HashId; inception: KeySetHead; rotations: KeyRotation[] }
export const roleKeySecret = (k: KeyPair): RoleKeySecret => ({ seed: toB64u(k.secretKey), next: k.keyset.next, inception: k.inception, rotations: k.rotations.slice() });

/** Seal a role key for a staff member's device. */
export async function staffAssignment(staff: Did, a: { escrow: string; role: string; secret: RoleKeySecret; peers: Record<string, Did>; task?: Json }): Promise<StaffAssignment> {
  return { escrow: a.escrow, role: a.role, key: await seal(a.secret as unknown as Json, [staff]), peers: a.peers, ...(a.task !== undefined ? { task: a.task } : {}) };
}

/** Open an assignment: the key from the secret MUST match the key of this role in the deal, otherwise the assignment is dropped. */
export async function openAssignment(keys: KeyPair, a: StaffAssignment): Promise<StaffTask | null> {
  try {
    const s = await unseal(a.key, keys) as unknown as RoleKeySecret;
    const key = keyPairFromHistory({ seed: fromB64u(s.seed), next: s.next, inception: s.inception, rotations: s.rotations, previous: [] });
    if (a.peers?.[a.role] !== key.did) return null;
    return { escrow: a.escrow, role: a.role, key, peers: a.peers, ...(a.task !== undefined ? { task: a.task } : {}) };
  } catch { return null; }
}

/**
 * A staff member's device: subscribe to assignments at the organization's node. Assignments arrive at the moment of
 * issue, withdrawals — at the moment the deal closes; tasks() — the active ones. The key of a withdrawn assignment is
 * forgotten.
 */
export function watchStaffTasks(url: string, keys: KeyPair, node: Did, h: { onAssign?: (t: StaffTask) => void; onRelease?: (escrow: string) => void; onClose?: () => void } = {}): StreamSubscription & { tasks(): StaffTask[]; task(escrow: string): StaffTask | undefined } {
  const tasks = new Map<string, StaffTask>();
  let q: Promise<void> = Promise.resolve();
  const sub = subscribeStream(url, keys, node, MT_STAFF_WATCH, null, {
    keep: true, onDown: () => tasks.clear(),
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
      }).catch(() => { /* a corrupted assignment must not break the stream */ });
    },
    onClose: () => { tasks.clear(); h.onClose?.(); },
    onError: () => { tasks.clear(); },
  });
  return { close: () => { tasks.clear(); sub.close(); }, ready: sub.ready.then(() => q), tasks: () => [...tasks.values()], task: e => tasks.get(e) };
}
