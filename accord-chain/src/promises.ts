// A reserve behind promises (spec 12 §Reserve behind promises, ADR 0169): an insurer, a bank or a guarantee fund owes to many people at once and
// does not freeze the whole sum for each of them. Its stake under judges names how much of the sum it covers; from time to time the owner states
// the sum on the network together with the root of a sum tree. Every holder checks that their own promise is in it in full: a promise left out or
// made smaller is seen by the one it was given to, and the statement signed by the owner is the proof.
import { hashId, toB64u, HASH_ID_RE, type Did, type HashId, type Json } from 'accord-core';
import type { ChainClient } from './client.ts';
import { provenState } from './client.ts';
import type { ChainTrust } from './client.ts';
import type { Stake } from './state.ts';

/** deal — the deal in which it was given; amount — the most that may have to be paid under it from now on. */
export interface Owed { deal: HashId; amount: number }
/** The place of one promise in a statement. salt hides from the neighbours whose promise it is; the path names only sums. */
export interface PromiseProof { root: string; total: number; amount: number; salt: string; path: { side: 'left' | 'right'; hash: string; sum: number }[] }
interface Part { hash: string; sum: number }

const leaf = (p: Owed, salt: string): Part => ({ hash: hashId({ promise: { deal: p.deal, amount: p.amount, salt } }), sum: p.amount });
const join = (l: Part, r: Part): Part => ({ hash: hashId({ promises: [l.hash, l.sum, r.hash, r.sum] } as unknown as Json), sum: l.sum + r.sum });
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
export const NO_PROMISES: HashId = hashId({ promises: [] });

/** The tree over all promises: what goes to the network and a proof for everybody. The order is by hash, so neighbours say nothing about time. */
export function promiseTree(promises: Owed[], salt: () => string = () => toB64u(crypto.getRandomValues(new Uint8Array(16)))): { root: string; total: number; proofs: Record<string, PromiseProof> } {
  if (promises.some(p => !natural(p.amount)) || new Set(promises.map(p => p.deal)).size !== promises.length) throw new Error('promises: whole sums, one per deal');
  const all = promises.map(p => { const s = salt(); return { p, s, part: leaf(p, s) }; }).sort((a, b) => (a.part.hash < b.part.hash ? -1 : 1));
  const paths = all.map(() => [] as PromiseProof['path']);
  let row = all.map((x, i) => ({ part: x.part, of: [i] }));
  while (row.length > 1) {
    const up: typeof row = [];
    for (let i = 0; i < row.length; i += 2) {
      const l = row[i]!, r = row[i + 1];
      if (!r) { up.push(l); continue; }
      for (const k of l.of) paths[k]!.push({ side: 'right', ...r.part });
      for (const k of r.of) paths[k]!.push({ side: 'left', ...l.part });
      up.push({ part: join(l.part, r.part), of: [...l.of, ...r.of] });
    }
    row = up;
  }
  const top = row[0]?.part ?? { hash: NO_PROMISES, sum: 0 };
  if (!natural(top.sum)) throw new Error('the sum of the promises is too large');
  return { root: top.hash, total: top.sum, proofs: Object.fromEntries(all.map((x, i) => [x.p.deal, { root: top.hash, total: top.sum, amount: x.p.amount, salt: x.s, path: paths[i]! }])) };
}

/** Whether the promise is in the statement in full; null — it is, otherwise the reason. */
export function promiseProofError(raw: unknown, promise: Owed, stated: { root: string; total: number }): string | null {
  const p = raw as PromiseProof | null;
  if (!p || typeof p !== 'object' || !natural(p.amount) || typeof p.salt !== 'string' || !Array.isArray(p.path) || p.path.length > 64) return 'no proof of the promise';
  if (p.amount < promise.amount) return `the statement holds ${p.amount} for this promise instead of ${promise.amount}`;
  let at = leaf({ deal: promise.deal, amount: p.amount }, p.salt);
  for (const x of p.path) {
    // a negative sum of a neighbour would hide somebody's promise
    if (!x || !natural(x.sum) || typeof x.hash !== 'string' || !HASH_ID_RE.test(x.hash) || (x.side !== 'left' && x.side !== 'right')) return 'the proof is damaged';
    at = x.side === 'left' ? join(x, at) : join(at, x);
    if (!natural(at.sum)) return 'the proof is damaged';
  }
  return at.hash === stated.root && at.sum === stated.total ? null : 'the promise is not in the statement';
}

/** Whose reserves we trust: the beneficiary (a regulator) and the judges, and how much of the promises must be covered at least. */
export interface ReserveTrust { regulators: Did[]; judges: Did[]; min_bp: number; max_every_ms: number }
/** Whether owner can bear one more promise of amount by its reserve on the network; null — it can. */
export function reserveError(s: Stake | null, o: { owner: Did; currency: string; trust: ReserveTrust; now: number; /** A promise not yet in the statement. */ extra?: number }): string | null {
  const t = s?.terms, b = t?.backs;
  if (!s || !t || !b) return 'there is no reserve behind promises';
  if (s.party !== o.owner || s.currency !== o.currency) return 'the reserve is of another owner or in another currency';
  if (!o.trust.regulators.includes(s.beneficiary) || !t.judges.every(j => o.trust.judges.includes(j))) return 'the reserve is under a regulator or judges we do not trust';
  if (b.min_bp < o.trust.min_bp || b.every_ms > o.trust.max_every_ms) return 'the terms of the reserve are too weak';
  if (s.state !== 'locked' || s.leaving !== undefined) return 'the reserve is being returned or is gone';
  if (!s.promised || s.promised.at + b.every_ms < o.now) return 'the statement of promises is overdue';
  const total = BigInt(s.promised.total) + BigInt(o.extra ?? 0), free = BigInt(s.amount - (s.accused?.amount ?? 0));
  return free * 10_000n < total * BigInt(b.min_bp) ? 'the reserve is too small for the promises' : null;
}
/** The reserve by a proof from the network. */
export const reserveOf = async (c: ChainClient | { url: string; trust: ChainTrust }, id: string): Promise<Stake | null> =>
  ('proven' in c ? await c.proven(['stake', id]) : (await provenState(c.url, ['stake', id], c.trust)).value) as unknown as Stake | null;
