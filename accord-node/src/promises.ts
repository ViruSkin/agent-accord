// The owner's side of a reserve behind promises (spec 12 §Reserve behind promises, ADR 0169): an insurer, a bank, a guarantee fund. The stake is
// locked in favor of a regulator under judges. The statement goes to the network when the promises change and, by a one-shot trigger, before the
// last one is overdue. Whoever holds a promise takes the proof of it from here.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, atTime, partiesOf, replyTo, writeJson, type Did, type HashId, type Json, type MessageHandler } from 'accord-core';
import { promiseTree, type Owed, type PromiseProof, type Stake, type StakeTerms } from '../../accord-chain/src/index.ts';
import type { Node } from './node.ts';

export const MT_PROMISE = 'accord.promise';
interface Saved { stake: string; every_ms: number; stated?: { root: string; total: number; at: number; proofs: Record<string, PromiseProof> } }

export class Reserve {
  private running: Promise<void> | null = null;
  private again: Promise<void> | null = null;
  private cancel = () => {};
  private stopped = false;
  /** current — everything that is promised now, one entry per deal. */
  constructor(readonly node: Node, readonly current: () => Owed[], readonly log: (s: string) => void = () => {}) {}
  private get file() { return join(this.node.dir, 'reserve.json'); }
  private read(): Saved | null { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Saved : null; }
  /** The stake that is shown in our quotes. */
  get id(): string { const s = this.read(); if (!s) throw new AccordError('unavailable', 'the reserve has not been locked yet'); return s.stake; }

  /** Lock the reserve from the open account and state that nothing is promised yet. */
  async lock(o: { amount: number; currency: string; regulator: Did; terms: StakeTerms & { backs: NonNullable<StakeTerms['backs']> } }): Promise<string> {
    if (this.read()) throw new Error('the reserve is already locked');
    const r = await this.node.party!.client.send('stake.lock', { currency: o.currency, amount: o.amount, beneficiary: o.regulator, purpose: 'reserve', terms: o.terms as unknown as Json });
    if (!r.ok) throw new Error(`the reserve was not locked: ${r.error}`);
    writeJson(this.file, { stake: r.id, every_ms: o.terms.backs.every_ms } satisfies Saved);
    await this.state();
    return r.id;
  }
  async add(amount: number): Promise<void> {
    const r = await this.node.party!.client.send('stake.add', { id: this.id, amount });
    if (!r.ok) throw new Error(`the reserve was not topped up: ${r.error}`);
  }
  /** State the promises on the network. Several changes at once make one statement; it rejects if the reserve cannot bear them. */
  state(): Promise<void> {
    if (!this.running) return this.running = this.publish().finally(() => { this.running = null; });
    // whoever comes while one is on its way waits for the next one: that one holds their change
    return this.again ??= this.running.catch(() => {}).then(() => { this.again = null; return this.state(); });
  }
  private async publish(): Promise<void> {
    const s = this.read();
    if (!s) throw new AccordError('unavailable', 'the reserve has not been locked yet');
    const t = promiseTree(this.current().filter(p => p.amount > 0));
    const r = await this.node.party!.client.send('stake.promise', { id: s.stake, root: t.root, total: t.total });
    if (!r.ok) throw new Error(`the statement of promises was not accepted: ${r.error}`);
    writeJson(this.file, { ...s, stated: { root: t.root, total: t.total, at: Date.now(), proofs: t.proofs } } satisfies Saved);
    this.arm();
  }
  /** The next statement by the terms of the stake: once, halfway to its deadline. */
  private arm() {
    const s = this.read();
    this.cancel();
    if (this.stopped || !s?.stated) return;
    this.cancel = atTime(s.stated.at + s.every_ms / 2, () => { void this.state().catch(e => { if (!this.stopped) this.log((e as Error).message); }); });
  }
  /** After a restart. */
  resume(): void { this.stopped = false; this.arm(); }
  stop(): void { this.stopped = true; this.cancel(); }

  handlers(): Record<string, MessageHandler> {
    return { [MT_PROMISE]: async env => {
      const id = String((env.body as { deal?: unknown } | null)?.deal ?? ''), a = this.node.deals().deal(id as HashId)?.agreement;
      if (!a || !partiesOf(a.offer).includes(env.from)) throw new AccordError('forbidden', 'only a party of the deal sees its promise');
      return replyTo(this.node.keys, env, { type: MT_PROMISE, body: { proof: (this.read()?.stated?.proofs[id] ?? null) as unknown as Json } });
    } };
  }
}
export type { Owed, PromiseProof, Stake };
