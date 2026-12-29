// Auditor framework (spec 11, ADR 0023): a court, a tax authority, a central bank — each holds its own share of every copy
// of a private transaction. An auditor releases its share only under a warrant from someone it trusts to issue warrants, only to
// whoever the warrant names, and records every disclosure in its journal — how often and under whose warrants is visible to all.
// An auditor is an organisation, so it is built on the node framework (accord-node): journal, passport, server.
import { join } from 'node:path';
import {
  replyTo, AccordError, verifyWarrant, verifyEnvelope, openAuditShare, seal, recordId, MT_AUDIT_DISCLOSE, MT_AUDIT_TAGKEY, auditTagKey, networkSetOf, MT_AUDIT_SHARES, RT_AUDIT_DISCLOSED, RT_COURT_ANNULLED, statusTag, verifyDocument, type Document, type HashId, readJson, writeJson,
  type Did, type Json, type MessageHandler, type Warrant,
} from 'accord-core';
import { auditCopies, auditConfig, auditContext, documentRevokeBody, ChainClient } from '../../accord-chain/src/index.ts';
import { Node } from '../../accord-node/src/index.ts';
import { inScope } from './disclose.ts';

export interface AuditorConfig {
  /** Whom the auditor trusts to issue warrants (courts of the jurisdiction). */
  courts: Did[];
}

export class Auditor {
  private constructor(readonly node: Node, private chainUrl: string | null) {}

  static async init(dir: string, config: { name: string; courts?: Did[]; public_url?: string | null }): Promise<Auditor> {
    await Node.init(dir, { public_url: config.public_url ?? null, name: config.name });
    writeJson(join(dir, 'auditor.json'), { courts: config.courts ?? [] } satisfies AuditorConfig);
    return Auditor.open(dir);
  }
  static async open(dir: string, o: { chainUrl?: string } = {}): Promise<Auditor> { return new Auditor(await Node.open(dir), o.chainUrl ?? null); }

  get did(): Did { return this.node.did; }
  get keys() { return this.node.keys; }
  config(): AuditorConfig { return readJson<AuditorConfig>(join(this.node.dir, 'auditor.json'), { courts: [] }); }
  /** Trust this court's warrants (or stop trusting them). */
  setCourts(courts: Did[]) { writeJson(join(this.node.dir, 'auditor.json'), { ...this.config(), courts }); }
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
    // warrants to remove or to order something are not for auditors
    if (w.scope.escrow === undefined && !w.scope.txs && !w.scope.person) throw new AccordError('forbidden', 'the warrant is not for a disclosure: scope escrow, txs or person is required');
    // search by person: only this person's tag keys, of all our key sets — earlier operations stay findable; who is being searched for is not written to the journal (everyone can see it) — only the warrant
    if (w.scope.person) {
      const tagkey = await seal({ keys: this.tagKeysOf(w.scope.person) }, [w.to]) as unknown as Json;
      const record = await this.node.log.append({ type: RT_AUDIT_DISCLOSED, body: { warrant: v.id, issuer: w.issuer, to: w.to, txs: [], search: true, at: new Date().toISOString() } as unknown as Json });
      return { shares: [], record: recordId(record), tagkey };
    }
    if (!this.chainUrl) throw new AccordError('unavailable', 'the auditor is not connected to the network');
    const copies = (await auditCopies(this.chainUrl, { ...(w.scope.escrow ? { escrow: w.scope.escrow } : {}), ...(w.scope.txs ? { txs: w.scope.txs } : {}) })).filter(c => inScope(c, w.scope));
    if (!copies.length) throw new AccordError('not_found', 'no transaction matches the warrant');
    // our share is in the copy of the jurisdiction where we are an auditor; we cannot open copies of other jurisdictions
    const mine = copies.flatMap(c => { const s = Object.values(c.sealed).find(x => x.shares.some(sh => sh.to === this.did)); return s ? [{ tx: c.tx, s, context: auditContext(c.cms) }] : []; });
    if (!mine.length) throw new AccordError('not_found', 'no transaction of our jurisdiction matches the warrant');
    const shares = await Promise.all(mine.map(async c => ({ tx: c.tx, share: await seal((await openAuditShare(c.s, this.keys, c.context)) as unknown as Json, [w.to]) as unknown as Json })));
    const record = await this.node.log.append({ type: RT_AUDIT_DISCLOSED, body: { warrant: v.id, issuer: w.issuer, to: w.to, txs: mine.map(c => c.tx), at: new Date().toISOString() } as unknown as Json });
    return { shares, record: recordId(record) };
  }

  private tagKeysOf(person: Did): string[] { return Array.from({ length: this.keys.gen + 1 }, (_, set) => auditTagKey(this.keys, person, set)); }

  /**
   * Rotate the keys (same did) and tell the network. From then on wallets seal copies for the new set and take new tag keys; copies and tags made
   * earlier still open under a warrant: the former secrets stay with the auditor.
   */
  async rotateKeys(o: { nextPath?: string; afterPath?: string; leaked?: boolean } = {}) {
    const r = await this.node.rotateKeys(o);
    if (this.chainUrl) await this.announceKeys();
    return r;
  }
  /** Tell the network about our rotations it has not recorded yet. A server does it on starting: the keys may have been rotated while it was off. */
  async announceKeys(): Promise<void> {
    if (!this.chainUrl || !this.keys.gen) return;
    const c = await this.client();
    try { if (networkSetOf(this.did) < this.keys.gen) await c.must('keys.rotate', {}); } finally { c.close(); }
  }

  private async client(): Promise<ChainClient> {
    if (!this.chainUrl) throw new AccordError('unavailable', 'the auditor is not connected to the network');
    const { chain } = await (await fetch(new URL('/status', this.chainUrl))).json() as { chain: string };
    return ChainClient.connect(this.chainUrl, this.keys, chain);
  }

  /**
   * A court annuls a document (spec 09 §Revocation, ADR 0160): the ruling has come into force, the issuer does not revoke it or no longer exists. Only a document that
   * is under our jurisdiction by the will of its signers, and only if the network has us as a court there. In our journal — the case and the mark, not the document.
   */
  async annul(doc: Document, caseNo: string): Promise<HashId> {
    const v = verifyDocument(doc, { now: new Date(doc?.issued_at) });   // an expired document can be annulled too
    if (!v.ok) throw new AccordError('bad_request', `document: ${v.errors.join('; ')}`);
    if (!caseNo.trim()) throw new AccordError('bad_request', 'the number of the case is required');
    const c = await this.client();
    try {
      const j = (await auditConfig(this.chainUrl!))?.jurisdictions.find(x => x.code === doc.jurisdiction);
      if (!j?.members.some(m => m.did === this.did && m.court === true)) throw new AccordError('forbidden', 'we are not a court of the jurisdiction of this document');
      await c.must('document.revoke', documentRevokeBody(doc));
    } finally { c.close(); }
    return recordId(await this.node.log.append({ type: RT_COURT_ANNULLED, body: { tag: statusTag(doc), case: caseNo, at: new Date().toISOString() } }));
  }

  /** Disclosures recorded in the auditor's journal. */
  async disclosures() { return (await this.node.log.list()).filter(r => r.type === RT_AUDIT_DISCLOSED).map(r => r.body as unknown as { warrant: string; issuer: Did; to: Did; txs: string[]; at: string }); }

  handlers(): Record<string, MessageHandler> {
    return {
      // the tag key goes only to the person themselves (did from the envelope signature), sealed for them
      [MT_AUDIT_TAGKEY]: async env => {
        if (!verifyEnvelope(env).ok) throw new AccordError('forbidden', 'the envelope failed verification');
        // which of our key sets the network has recorded is known to the wallet
        const set = (env.body as { set?: unknown } | null)?.set;
        if (!Number.isSafeInteger(set) || (set as number) < 0 || (set as number) > this.keys.gen) throw new AccordError('bad_request', '{ set } — the number of our key set');
        return replyTo(this.keys, env, { type: MT_AUDIT_TAGKEY, body: { sealed: await seal({ key: auditTagKey(this.keys, env.from, set as number) }, [env.from]) } as unknown as Json });
      },
      [MT_AUDIT_DISCLOSE]: async env => {
        // the requester's key set is needed to seal the shares for them: it is in the envelope signature
        if (!verifyEnvelope(env).ok) throw new AccordError('forbidden', 'the envelope failed verification');
        return replyTo(this.keys, env, { type: MT_AUDIT_SHARES, body: (await this.disclose(env.from, (env.body as { warrant?: unknown } | null)?.warrant)) as unknown as Json });
      },
    };
  }
}
