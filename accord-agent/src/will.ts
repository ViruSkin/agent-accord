// The person's will (spec 01 §Will, ADR 0133): collects the heirs' addresses, puts the will on the network, files it with the registry.
import { createEnvelope, payToHandler, request, writeJson, MT_PAY_TO, MT_WILL_FILE, type Did, type Json, type MessageHandler } from 'accord-core';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileWillSig, isFieldHex, type Heir, type ShieldedAddress, type WillState } from '../../accord-chain/src/index.ts';
import type { Agent, ChannelFactory } from './agent.ts';

export interface WillPerson { name: string; did: Did; url: string }
/** An heir — a person, or a joint purse we are a member of. bp — the share, all together 10 000. */
export type WillHeir = (WillPerson | { name: string; purse: string }) & { bp: number };
export interface WillWish { heirs: WillHeir[]; registry: WillPerson; /** Who keep the key of the letters to the heirs; any one of them is enough. */ keepers: WillPerson[]; /** How long the person can object after the registry's record, ms. */ wait: number }
/** Long enough to notice a mistake while travelling or ill. */
export const WILL_WAIT_MS = 30 * 86_400_000;

export class Will {
  constructor(private readonly agent: Agent, private readonly channel: ChannelFactory) {}
  private get file() { return join(this.agent.dir, 'will.json'); }
  /** What the person has asked for, in names. */
  wish(): (WillWish & { will: string; filed: boolean }) | null { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as WillWish & { will: string; filed: boolean } : null; }
  private net() { if (!this.agent.party) throw new Error('the agent is not connected to the Accord Network'); return this.agent.party; }

  /** Where money can be sent to this person: their agent says. */
  async addressOf(p: WillPerson): Promise<ShieldedAddress> {
    const r = await request(this.channel(p.url), this.agent.keys, createEnvelope(this.agent.keys, { to: p.did, type: MT_PAY_TO, body: {} }), MT_PAY_TO);
    const a = (r.body as { pay_to?: ShieldedAddress } | null)?.pay_to;
    if (!a || a.did !== p.did || !isFieldHex(a.owner) || typeof a.view !== 'string') throw new Error(`${p.name}: did not give an address`);
    return { did: a.did, owner: a.owner, view: a.view };
  }
  /** Make a will or change it. Asked again after a failure, it goes on from where it stopped. */
  async make(w: WillWish): Promise<{ will: string }> {
    const heirs: Heir[] = await Promise.all(w.heirs.map(async h => ({ to: 'purse' in h ? this.agent.purses.address(h.purse) : await this.addressOf(h), bp: h.bp })));
    // the answer also shows the present keys of whoever we are going to encrypt for
    await Promise.all(w.keepers.map(k => this.addressOf(k)));
    const { will } = await this.net().makeWill({ heirs, registry: w.registry.did, keepers: w.keepers.map(k => k.did), wait: w.wait });
    writeJson(this.file, { ...w, will, filed: false });
    await this.fileWith(will, w.registry);
    writeJson(this.file, { ...w, will, filed: true });
    return { will };
  }
  private async fileWith(will: string, r: WillPerson): Promise<void> {
    const body = { will, sig: fileWillSig(this.net().willKey(will), { chain: this.net().client.chain, will, owner: this.agent.did, registry: r.did }) };
    await request(this.channel(r.url), this.agent.keys, createEnvelope(this.agent.keys, { to: r.did, type: MT_WILL_FILE, body }), MT_WILL_FILE);
  }
  async state(): Promise<WillState['state'] | 'withdrawn' | null> {
    const mine = this.net().myWill(), s = mine && await this.net().will(mine.id);
    return s ? s.terms === null ? 'withdrawn' : s.state : null;
  }
  withdraw(): Promise<void> { return this.net().withdrawWill(); }
  /** The person says they are alive. MUST come from the person: see spec 01 §Will. */
  async alive(): Promise<void> { const r = await this.net().objectWill(); if (!r.ok) throw new Error(r.error ?? 'the network did not accept it'); }
  handlers(): Record<string, MessageHandler> { return payToHandler(this.agent.keys, () => this.agent.payTo() as unknown as Json); }
}
