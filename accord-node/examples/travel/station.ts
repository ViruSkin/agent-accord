// A station of profile travel/v0 (ADR 0112): an airport, a railway or a coach station. It sells nothing and takes part in no deal; it posts
// when a trip left and arrived — once, and every deal of everybody on board is settled by it.
import type { TxResult } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import { callTopic, type Call, type CallValues } from './profile.ts';

export class Station {
  constructor(readonly node: Node, readonly code: string) {}
  get did() { return this.node.did; }
  /** The board: late in whole minutes, or cancelled. A posted call cannot be corrected: post when it has happened. */
  post(call: Omit<Call, 'station'>, values: CallValues): Promise<TxResult> {
    return this.node.party!.post(callTopic({ ...call, station: this.code }), { ...values });
  }
}
