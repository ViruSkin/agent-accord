// A member of the commission of a tender (ADR 0168): sees the proposals without names and before any price is known, gives values by the
// criteria of the lot. Each word is signed over the commitment of a bid, and the organizer puts all of them in the network before the reveal.
import { AccordError, createEnvelope, HttpChannel, judge, replyTo, request, ruleOf, type AuctionLot, type BidValues, type Did, type HashId, type Json, type Judgement, type MessageHandler } from 'accord-core';
import type { Agent } from '../../src/index.ts';
import { tenderErrors } from './profile.ts';

export const MT_JUDGE = 'supply.judge', MT_JUDGED = 'supply.judged';
export interface JudgeTask { lot: AuctionLot; url: string; bids: { commit: string; text: string; files: { name: string; data: string }[] }[] }
export interface Judged { lot: string; bids: { commit: string; judgement: Judgement }[] }

/** onTask — show the proposals to the person. Only tenders the person has agreed to judge (whom — their organizers). */
export class Judge {
  private readonly tasks = new Map<string, { task: JudgeTask; organizer: Did }>();
  constructor(readonly agent: Agent, readonly o: { whom: (organizer: Did) => boolean; onTask: (t: JudgeTask) => void }) {}
  handlers(): Record<string, MessageHandler> {
    return { [MT_JUDGE]: async env => {
      const t = env.body as unknown as JudgeTask;
      if (!this.o.whom(env.from) || !t?.lot || tenderErrors(t.lot).length || !t.lot.judges?.dids.includes(this.agent.did) || !Array.isArray(t.bids)) throw new AccordError('forbidden', 'we do not judge this tender');
      this.tasks.set(t.lot.lot, { task: t, organizer: env.from });
      setTimeout(() => this.o.onTask(t), 0);
      return replyTo(this.agent.keys, env, { type: MT_JUDGE, body: { ok: true } });
    } };
  }
  /** Values for every bid: whoever has not judged all of them does not count. */
  async give(lot: string, values: Record<string, BidValues>): Promise<void> {
    const x = this.tasks.get(lot);
    if (!x) throw new Error('no such tender');
    if (x.task.bids.some(b => !values[b.commit])) throw new Error('every bid is to be judged');
    const bids = x.task.bids.map(b => ({ commit: b.commit, judgement: judge(this.agent.keys, ruleOf(x.task.lot), { organizer: x.organizer, lot, commit: b.commit as HashId, values: values[b.commit]! }) }));
    await request(new HttpChannel(x.task.url), this.agent.keys, createEnvelope(this.agent.keys, { to: x.organizer, type: MT_JUDGED, body: { lot, bids } satisfies Judged as unknown as Json }), MT_JUDGED);
  }
}
