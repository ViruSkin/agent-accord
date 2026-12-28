// Auditor framework (spec 11, ADR 0023): a court, a tax authority, a central bank — each holds its own share of every copy
// of a private transaction. An auditor releases its share only under a warrant from someone it trusts to issue warrants, only to
// whoever the warrant names, and records every disclosure in its journal — how often and under whose warrants is visible to all.
// An auditor is an organisation, so it is built on the node framework (accord-node): journal, passport, server.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  replyTo, AccordError, verifyWarrant, verifyEnvelope, openAuditShare, seal, recordId, MT_AUDIT_DISCLOSE, MT_AUDIT_TAGKEY, auditTagKey, MT_AUDIT_SHARES, RT_AUDIT_DISCLOSED,
  type Did, type Json, type MessageHandler, type Warrant,
} from 'accord-core';
import { auditCopies } from '../../accord-chain/src/index.ts';
import { Node } from '../../accord-node/src/index.ts';

export interface AuditorConfig {
  /** Whom the auditor trusts to issue warrants (courts of the jurisdiction). */
  courts: Did[];
}

export class Auditor {
  private constructor(readonly node: Node, private chainUrl: string | null) {}

  static async init(dir: string, config: { name: string; courts?: Did[]; public_url?: string | null }): Promise<Auditor> {
    await Node.init(dir, { public_url: config.public_url ?? null, name: config.name });
    writeFileSync(join(dir, 'auditor.json'), JSON.stringify({ courts: config.courts ?? [] } satisfies AuditorConfig, null, 2) + '\n');
    return Auditor.open(dir);
  }
  static async open(dir: string, o: { chainUrl?: string } = {}): Promise<Auditor> { return new Auditor(await Node.open(dir), o.chainUrl ?? null); }

  get did(): Did { return this.node.did; }
  get keys() { return this.node.keys; }
  config(): AuditorConfig {
    const p = join(this.node.dir, 'auditor.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as AuditorConfig : { courts: [] };
  }
  /** Trust this court's warrants (or stop trusting them). */
  setCourts(courts: Did[]) { writeFileSync(join(this.node.dir, 'auditor.json'), JSON.stringify({ ...this.config(), courts }, null, 2) + '\n'); }
  /** The network node the auditor takes copies of transactions from. */
  useChain(url: string) { this.chainUrl = url; }

  /**
   * Disclose our share under a warrant: the warrant is valid and not expired, issued by a court we trust, requested by whoever the
   * warrant names. Shares are given for every copy in the warrant, sealed for the requester. The disclosure is a record in the auditor's journal.
   */
  async disclose(from: Did, raw: unknown): Promise<{ shares: { tx: string; share: Json }[]; record: string; tagkey?: Json }> {
    const v = verifyWarrant(raw);
    if (!v.ok) throw new AccordError('forbidden', v.errors.join('; '));
    const w: Warrant = v.warrant;
    if (!this.config().courts.includes(w.issuer)) throw new AccordError('forbidden', 'the warrant was not issued by anyone whose warrants we trust');
    if (from !== w.to) throw new AccordError('forbidden', 'shares are given only to whoever the warrant names');
    // search by person: only this person's tag key; who is being searched for is not written to the journal (everyone can see it) — only the warrant
    if (w.scope.person) {
      const tagkey = await seal({ key: auditTagKey(this.keys, w.scope.person) }, [w.to]) as unknown as Json;
      const record = await this.node.log.append({ type: RT_AUDIT_DISCLOSED, body: { warrant: v.id, issuer: w.issuer, to: w.to, txs: [], search: true, at: new Date().toISOString() } as unknown as Json });
      return { shares: [], record: recordId(record), tagkey };
    }
    if (!this.chainUrl) throw new AccordError('unavailable', 'the auditor is not connected to the network');
    const copies = await auditCopies(this.chainUrl, { ...(w.scope.escrow ? { escrow: w.scope.escrow } : {}), ...(w.scope.txs ? { txs: w.scope.txs } : {}) });
    if (!copies.length) throw new AccordError('not_found', 'no transaction matches the warrant');
    // our share is in the copy of the jurisdiction where we are an auditor; we cannot open copies of other jurisdictions
    const mine = copies.flatMap(c => { const s = Object.values(c.sealed).find(x => x.shares.some(sh => sh.to === this.did)); return s ? [{ tx: c.tx, s }] : []; });
    if (!mine.length) throw new AccordError('not_found', 'no transaction of our jurisdiction matches the warrant');
    const shares = await Promise.all(mine.map(async c => ({ tx: c.tx, share: await seal((await openAuditShare(c.s, this.keys)) as unknown as Json, [w.to]) as unknown as Json })));
    const record = await this.node.log.append({ type: RT_AUDIT_DISCLOSED, body: { warrant: v.id, issuer: w.issuer, to: w.to, txs: mine.map(c => c.tx), at: new Date().toISOString() } as unknown as Json });
    return { shares, record: recordId(record) };
  }

  /** Disclosures recorded in the auditor's journal. */
  async disclosures() { return (await this.node.log.list()).filter(r => r.type === RT_AUDIT_DISCLOSED).map(r => r.body as unknown as { warrant: string; issuer: Did; to: Did; txs: string[]; at: string }); }

  handlers(): Record<string, MessageHandler> {
    return {
      // the tag key goes only to the person themselves (did from the envelope signature), sealed for them
      [MT_AUDIT_TAGKEY]: async env => {
        if (!verifyEnvelope(env).ok) throw new AccordError('forbidden', 'the envelope failed verification');
        return replyTo(this.keys, env, { type: MT_AUDIT_TAGKEY, body: { sealed: await seal({ key: auditTagKey(this.keys, env.from) }, [env.from]) } as unknown as Json });
      },
      [MT_AUDIT_DISCLOSE]: async env => {
        // the requester's key set is needed to seal the shares for them: it is in the envelope signature
        if (!verifyEnvelope(env).ok) throw new AccordError('forbidden', 'the envelope failed verification');
        return replyTo(this.keys, env, { type: MT_AUDIT_SHARES, body: (await this.disclose(env.from, (env.body as { warrant?: unknown } | null)?.warrant)) as unknown as Json });
      },
    };
  }
}
