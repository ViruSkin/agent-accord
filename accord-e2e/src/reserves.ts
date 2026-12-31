// A regulator and judges for reserves behind promises (ADR 0169): the terms of a stake, whom the people trust, an accusation decided by the judges.
import { generateKeyPair, type Did, type KeyPair } from '../../accord-core/src/index.ts';
import { ChainClient, type ReserveTrust } from '../../accord-chain/src/index.ts';
import type { Reserve } from '../../accord-node/src/index.ts';
import { CUR, type World } from './world.ts';

export async function startRegulator(w: World, o: { min_bp: number; every_ms: number }) {
  const regulator = generateKeyPair(), judges = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const as = async <T>(k: KeyPair, fn: (c: ChainClient) => Promise<T>) => { const c = await ChainClient.connect(w.chain.url, k, w.chain.chain); try { return await fn(c); } finally { c.close(); } };
  const terms = { judges: judges.map(j => j.did), need: 2, answer_ms: 1_000, decide_ms: 60_000, hold_ms: 1_000, backs: o };
  const trust: ReserveTrust = { regulators: [regulator.did], judges: terms.judges, min_bp: o.min_bp, max_every_ms: o.every_ms };
  return { regulator, trust,
    /** An organization's passport in the network gives it the limit of operations its statements need. */
    async lock(r: Reserve, amount: number) { await w.accreditChain(w.verifier.did, ['verifier']); const b = await r.node.bindPassport(); if (!b.ok) throw new Error(`the passport: ${b.error}`); await w.issue(r.node.did, amount); return r.lock({ amount, currency: CUR, regulator: regulator.did, terms }); },
    /** The regulator accuses, two judges of three take the money for whoever has suffered. */
    async take(stake: string, amount: number, to: Did, reason: string) {
      const a = await as(regulator, c => c.must('stake.accuse', { id: stake, amount, to, reason }));
      await Bun.sleep(terms.answer_ms + 200);                                    // the time for the answer of the accused
      for (const j of judges.slice(0, 2)) await as(j, c => c.must('stake.vote', { id: stake, accusation: a.id, guilty: true }));
    } };
}
