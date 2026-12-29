// Claims against the organization after a deal is closed (spec 06 §Claim, ADR 0138, 0140). What is common with a person's agent is in accord-chain; here — the
// operator's way to answer: a message to the running node, signed by the node's own key.
import { AccordError, HttpChannel, createEnvelope, replyTo, request, type Channel, type Json, type MessageHandler } from 'accord-core';
import { ClaimsAgainstUs } from '../../accord-chain/src/index.ts';
import type { Node } from './node.ts';
export type { ClaimAgainstUs, ClaimState, ClaimNews } from '../../accord-chain/src/index.ts';

/** The operator of the node → the running node, signed by the node's own key: { claim, text, data?, deposit? }. The node itself holds the wallet, so it makes the deposit. */
export const MT_CLAIM_ANSWER = 'node.claim.answer';

export class Claims extends ClaimsAgainstUs {
  constructor(private readonly node: Node, channel?: (url: string) => Channel) {
    super({ dir: node.dir, keys: node.keys, get party() { return node.party; }, closure: id => node.closure(id), deal: id => node.deals().deal(id)?.agreement ?? null, arbiterUrl: d => node.arbiterUrl(d), keep: a => { node.deals().keep(a); } }, channel);
  }
  override handlers(): Record<string, MessageHandler> {
    return { ...super.handlers(), [MT_CLAIM_ANSWER]: async env => {
      if (env.from !== this.node.did) throw new AccordError('forbidden', 'only the node itself answers its claims');
      const b = env.body as { claim?: unknown; text?: unknown; data?: Json; deposit?: unknown } | null;
      if (typeof b?.claim !== 'string' || typeof b.text !== 'string' || !b.text) throw new AccordError('bad_request', 'claim and text are required');
      try { await this.answer(b.claim, { text: b.text, ...(b.data === undefined ? {} : { data: b.data }), ...(b.deposit === true ? { deposit: true } : {}) }); }
      catch (e) { throw e instanceof AccordError ? e : new AccordError('failed', (e as Error).message); }
      return replyTo(this.node.keys, env, { type: MT_CLAIM_ANSWER, body: { deposit: this.get(b.claim)!.deposit ?? null } });
    } };
  }
}

/** Answer through the running service of the node (the command line, an operator's desk): the same key, another process. Returns the deposit made. */
export async function answerThrough(node: Node, url: string, o: { claim: string; text: string; data?: Json; deposit?: boolean }): Promise<number | null> {
  const res = await request(new HttpChannel(url), node.keys, createEnvelope(node.keys, { to: node.did, type: MT_CLAIM_ANSWER, body: o as unknown as Json }), MT_CLAIM_ANSWER);
  return (res.body as { deposit: number | null }).deposit;
}
