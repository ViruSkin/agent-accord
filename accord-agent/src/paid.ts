// Money straight to a person, outside deals: pay and tell them where the note is (spec 12 §Light wallet, ADR 0180). Whoever follows the whole network would find
// it alone; a light wallet does not look for it. What could not be told waits for the recipient to be reachable, also across our restarts.
import { AccordError, createEnvelope, isSealed, keepTrying, readJson, replyTo, request, seal, unseal, writeJson, MT_PAID, type Did, type Json, type MessageHandler } from 'accord-core';
import { join } from 'node:path';
import { isSlip, type NoteSlip, type Party } from '../../accord-chain/src/index.ts';
import type { Agent, ChannelFactory } from './agent.ts';

/** After this the recipient finds the money only by reading the whole network. */
const KEEP_MS = 90 * 86_400_000;
interface Untold { to: Did; url: string; slip: NoteSlip; at: number }

export class Paid {
  private trying = new Map<string, { first: Promise<void>; stop(): void }>();
  constructor(private readonly agent: Agent, private readonly channel: ChannelFactory) {}
  private get file() { return join(this.agent.dir, 'untold.json'); }
  /** Payments the recipient has not been told about yet. */
  untold(): Untold[] { return readJson<Untold[]>(this.file, []); }
  private save(l: Untold[]) { writeJson(this.file, l); }

  /** Send money to somebody by their address in the network of agents: their agent says where to pay. */
  async pay(to: { did: Did; url: string; name?: string }, amount: number, currency: string): Promise<{ cm: string }> {
    const party = this.agent.party;
    if (!party) throw new Error('the agent is not connected to the Accord Network');
    const r = await party.transfer(await this.agent.will.addressOf({ name: to.name ?? to.did, ...to }), amount, currency);
    if (!r.ok) throw new Error(`the payment: ${r.error}`);
    if (r.slip) await this.tell(to.did, to.url, r.slip);
    return { cm: r.cm };
  }
  /** Resolves after the first attempt: the money has arrived anyway. */
  async tell(to: Did, url: string, slip: NoteSlip): Promise<void> {
    const x: Untold = { to, url, slip, at: Date.now() };
    this.save([...this.untold(), x]);
    await this.attempt(x);
  }
  private attempt(x: Untold): Promise<void> {
    const key = `${x.to} ${x.slip.cm}`;
    this.trying.get(key)?.stop();
    const t = keepTrying(async () => {
      if (Date.now() - x.at < KEEP_MS) await request(this.channel(x.url), this.agent.keys, createEnvelope(this.agent.keys, { to: x.to, type: MT_PAID, body: { sealed: await seal(x.slip as unknown as Json, [x.to]) } as unknown as Json }), MT_PAID);
      this.save(this.untold().filter(y => y.to !== x.to || y.slip.cm !== x.slip.cm)); this.trying.delete(key);
    }, { hopeless: e => e instanceof AccordError && e.code === 'bad_request' });
    this.trying.set(key, t);
    return t.first;
  }
  /** At every start: go on telling. */
  resume() { for (const x of this.untold()) void this.attempt(x); }
  stop() { for (const t of this.trying.values()) t.stop(); this.trying.clear(); }

  handlers(): Record<string, MessageHandler> {
    return { [MT_PAID]: async env => {
      const sealed = (env.body as { sealed?: unknown } | null)?.sealed;
      if (!isSealed(sealed)) throw new AccordError('bad_request', 'sealed: where the note is');
      const slip = await unseal(sealed, this.agent.keys).catch(() => null);
      if (!isSlip(slip)) throw new AccordError('bad_request', 'sealed: not a note');
      const party: Party | null = this.agent.party;
      if (!party) throw new AccordError('unavailable', 'not connected to the network now');
      if (!await party.receive(slip)) throw new AccordError('not_found', 'there is no such note of ours in the network');
      return replyTo(this.agent.keys, env, { type: MT_PAID, body: { ok: true } });
    } };
  }
}
