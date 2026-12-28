// Example: a civil registry (ADR 0133). People file their wills with it; a record of a death sets them in motion. It knows whose will it is,
// but neither the heirs nor the shares nor the money: those are in letters it cannot read.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, payToHandler, replyTo, writeJson, MT_WILL_FILE, type Did, type FileWill, type Json, type KeyPair, type MessageHandler } from 'accord-core';
import { fileWillFits, type Party } from '../../../accord-chain/src/index.ts';

export class CivilRegistry {
  private readonly wills: Record<Did, string[]>;
  private readonly file: string;
  constructor(dir: string, private readonly keys: KeyPair, private readonly party: Party) {
    this.file = join(dir, 'wills.json');
    this.wills = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Record<Did, string[]> : {};
  }
  handlers(): Record<string, MessageHandler> {
    return { ...payToHandler(this.keys, () => this.party.address as unknown as Json), [MT_WILL_FILE]: async env => {
      const b = env.body as unknown as FileWill, w = typeof b?.will === 'string' ? await this.party.will(b.will) : null;
      if (!w || w.registry !== this.keys.did) throw new AccordError('bad_request', 'no such will with this registry');
      if (!fileWillFits(w.key, b.sig, { chain: this.party.client.chain, will: b.will, owner: env.from, registry: this.keys.did })) throw new AccordError('forbidden', 'the will is not shown to be yours');
      if (!this.wills[env.from]?.includes(b.will)) { (this.wills[env.from] ??= []).push(b.will); writeJson(this.file, this.wills); }
      return replyTo(this.keys, env, { type: MT_WILL_FILE, body: { will: b.will } });
    } };
  }
  /** An official has recorded a death (by a doctor's or a court's document — how it is established is the registry's business). */
  async died(person: Did): Promise<void> { for (const id of this.wills[person] ?? []) if ((await this.party.will(id))?.terms) this.check(await this.party.recordDeath(id)); }
  /** The record was a mistake. */
  async mistaken(person: Did): Promise<void> { for (const id of this.wills[person] ?? []) if ((await this.party.will(id))?.state !== 'set') this.check(await this.party.correctDeath(id)); }
  private check(r: { ok: boolean; error?: string | null }) { if (!r.ok) throw new Error(r.error ?? 'the network did not accept the record'); }
}
