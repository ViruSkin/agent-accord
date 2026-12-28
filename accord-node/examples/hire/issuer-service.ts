// Example of an issuer node (ADR 0040, profile hire/v0): a university, a licensing board, an employer with a work reference. Issues
// a document as a batch of copies to the holder's one-time keys, sends more copies at the holder's own request, revokes all copies
// at once (the license was suspended — everyone holding any copy learns it).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { draftDocumentBatch, signDocument, selectDisclosures, seal, replyTo, hashId, isDid, AccordError, MT_DOCUMENT_FETCH, MT_DOCUMENTS,
  type Did, type Json, type HeldDocument, type MessageHandler } from 'accord-core';
import { documentRevokeBody } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';

/** Request for copies: the holder (with their did) sends new one-time keys for a document issued to them. */
export const MT_COPIES = 'hire.copies';
interface Record_ { holder: Did; type: string; fields: Record<string, Json>; ttl_ms: number; copies: HeldDocument[]; revoked?: string }

export class Issuer {
  constructor(readonly node: Node, readonly o: { claims: string[]; log?: (s: string) => void }) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'issued'); }
  private file(holder: Did) { return join(this.dir, `${hashId({ holder }).slice(-24)}.json`); }
  records(holder: Did): Record_[] { return existsSync(this.file(holder)) ? JSON.parse(readFileSync(this.file(holder), 'utf8')) as Record_[] : []; }
  private save(holder: Did, r: Record_[]) { writeFileSync(this.file(holder), JSON.stringify(r)); }
  private passport() {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the issuer has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', ...this.o.claims]) };
  }
  private batch(type: string, fields: Record<string, Json>, ttl_ms: number, holders: Did[]): HeldDocument[] {
    const p = this.passport();
    return draftDocumentBatch({ type, fields, ttlMs: ttl_ms, holders }).map(c => ({ document: signDocument(this.node.keys, c.document), disclosures: c.disclosures, signers: [p] }));
  }
  /** Issue a document to a person (holder — their did, used later to collect copies and ask for new ones) as a batch of copies to their keys. */
  issue(holder: Did, type: string, fields: Record<string, Json>, ttl_ms: number, keys: Did[]) {
    const copies = this.batch(type, fields, ttl_ms, keys);
    this.save(holder, [...this.records(holder).filter(r => r.type !== type), { holder, type, fields, ttl_ms, copies }]);
    this.o.log?.(`issued ${type}: ${copies.length} copies`);
    return copies;
  }
  /** Revoke a person's document — all copies, each by its own tag. */
  async revoke(holder: Did, type: string, reason: string) {
    const all = this.records(holder), r = all.find(x => x.type === type && !x.revoked);
    if (!r) return { ok: false, error: 'no such document' };
    r.revoked = reason; this.save(holder, all);
    for (const c of r.copies) {
      const x = await this.node.party!.client.send('document.revoke', documentRevokeBody(c.document));
      if (!x.ok) return x;
    }
    this.o.log?.(`revoked ${type}: ${reason}`);
    return { ok: true, error: null };
  }
  handlers(): Record<string, MessageHandler> {
    return {
      // only the holder collects their copies — with their did
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.records(env.from).filter(r => !r.revoked).flatMap(r => r.copies) as unknown as Json }, [env.from]) } as unknown as Json }),
      // new copies to new one-time keys; nothing more is sent for a revoked document
      [MT_COPIES]: async env => {
        const b = (env.body ?? {}) as { type?: unknown; keys?: unknown };
        const all = this.records(env.from), r = all.find(x => x.type === b.type && !x.revoked);
        if (!r) throw new AccordError('not_found', 'this document was not issued to you or is revoked');
        if (!Array.isArray(b.keys) || !b.keys.length || b.keys.length > 10 || !b.keys.every(isDid)) throw new AccordError('bad_request', '{ type, keys: did[] ≤ 10 }');
        const copies = this.batch(r.type, r.fields, r.ttl_ms, b.keys as Did[]);
        r.copies.push(...copies); this.save(env.from, all);
        return replyTo(this.node.keys, env, { type: MT_COPIES, body: { sealed: await seal({ documents: copies as unknown as Json }, [env.from]) } as unknown as Json });
      },
    };
  }
}
