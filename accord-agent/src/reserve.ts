// The holder's side of a reserve behind promises (spec 12 §Reserve behind promises, ADR 0169): before a deal — whether the insurer, the bank or the
// fund can bear one more promise; after it — whether our promise is in its statement in full, and again when the next statement is due.
import { atTime, createEnvelope, request, type Did, type HashId, type Json } from 'accord-core';
import { promiseProofError, reserveError, reserveOf, type ReserveTrust, type Stake } from '../../accord-chain/src/index.ts';
import type { Agent } from './agent.ts';

const MT_PROMISE = 'accord.promise';
export type { ReserveTrust };
export interface PromiseHeld { owner: Did; url: string; stake: string; deal: HashId; amount: number; currency: string; trust: ReserveTrust }

/** The reserve on the network, by a proof; throws if it cannot bear extra more. */
export async function checkReserve(agent: Agent, o: { owner: Did; stake: string; currency: string; extra: number; trust: ReserveTrust }): Promise<Stake> {
  const s = await reserveOf(agent.party!.client, o.stake), bad = reserveError(s, { ...o, now: Date.now() });
  if (bad) throw new Error(bad);
  return s!;
}
/** Whether our promise is in the present statement in full; null — it is. */
export async function promiseProblem(agent: Agent, p: PromiseHeld): Promise<string | null> {
  let bad: string | null = null;
  // a new statement may come between the two answers: then we ask about the new one
  for (let i = 0; i < 4; i++) {
    const s = await reserveOf(agent.party!.client, p.stake);
    bad = reserveError(s, { owner: p.owner, currency: p.currency, trust: p.trust, now: Date.now() });
    if (bad) return bad;
    const res = await request(agent.reach(p.owner, p.url, p.deal), agent.keys, createEnvelope(agent.keys, { to: p.owner, type: MT_PROMISE, body: { deal: p.deal } }), MT_PROMISE);
    bad = promiseProofError((res.body as { proof?: Json }).proof, { deal: p.deal, amount: p.amount }, s!.promised!);
    if (!bad) return null;
  }
  return bad;
}
/** Check the promise now and each time the statement it stands in runs out, until stopped. amount — how much must still be in it; null — nothing any more. */
export function watchPromise(agent: Agent, p: Omit<PromiseHeld, 'amount'>, amount: () => number | null, onProblem: (reason: string) => void): () => void {
  let cancel = () => {}, stopped = false;
  const look = async () => {
    const now = amount();
    if (stopped || now === null) return;
    const bad = await promiseProblem(agent, { ...p, amount: now }).catch(e => (e as Error).message);
    if (stopped) return;
    if (bad) { if (amount() !== now) return void look(); onProblem(bad); }
    const s = await reserveOf(agent.party!.client, p.stake).catch(() => null);
    const next = s?.promised ? s.promised.at + s.terms!.backs!.every_ms + 1_000 : 0;
    if (!stopped && next > Date.now()) cancel = atTime(next, () => void look());
  };
  void look();
  return () => { stopped = true; cancel(); };
}
