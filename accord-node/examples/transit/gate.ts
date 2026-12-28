// An operator's gate or validator (profile transit/v0, ADR 0114): takes one token and opens. It sees no person, no card and no previous rides.
import { HttpChannel, createEnvelope, request, AccordError, type Did, type Token } from 'accord-core';
import type { Node } from '../../src/node.ts';
import { MT } from './profile.ts';

export class Gate {
  constructor(readonly node: Node, readonly network: { did: Did; url: string }) {}
  /** Rides let through, by day — to compare with what the network publishes. */
  readonly rides: Record<string, number> = {};
  /** Open only after the network has marked the token as used. A broken connection — the same ride is asked again. */
  async open(day: string, token: Token, ride: string = crypto.randomUUID()): Promise<{ open: boolean; reason?: string }> {
    const ask = () => request(new HttpChannel(this.network.url), this.node.keys, createEnvelope(this.node.keys, { to: this.network.did, type: MT.ride, body: { day, ride, token: { t: token.t, w: token.w } } }), MT.ride);
    try { await ask().catch(e => { if (e instanceof AccordError) throw e; return ask(); }); } catch (e) { return { open: false, reason: (e as Error).message }; }
    this.rides[day] = (this.rides[day] ?? 0) + 1;
    return { open: true };
  }
}
