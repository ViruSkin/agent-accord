// Example: a clinic issues documents to patients — health card records (prescription, allergy, visit). The core does not know
// what a health card is: the clinic sets the format with its schema (card-schema.json), the core provides signatures, disclosure
// by field and document use (ADR 0014). The doctor signs a document with their key, the clinic signs over the doctor.
// The patient collects their documents themselves: an envelope from the patient, the reply is sealed for them.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, draftDocument, signDocument, schemaId, validateBySchema, seal, replyTo, selectDisclosures, hashId, MT_DOCUMENT_FETCH, MT_DOCUMENTS,
  type Did, type Json, type KeyPair, type SchemaBody, type HeldDocument, type PresentationBody, type DocumentUses, type MessageHandler } from 'accord-core';
import type { Node } from '../../src/index.ts';

/** A clinic doctor: own key and a passport from the license registry with the right to prescribe disclosed. */
export interface Doctor { keys: KeyPair; passport: PresentationBody }

/** What the clinic shows about itself in a document: only the name, the license type and the organization flag. */
const CLINIC_CLAIMS = ['legal_name', 'license_kind', 'organization'];

export class Clinic {
  readonly schemaId: string;
  private readonly dir: string;
  constructor(readonly node: Node, readonly schema: SchemaBody) {
    this.schemaId = schemaId(schema);
    this.dir = join(node.dir, 'documents');
    mkdirSync(this.dir, { recursive: true });
  }

  private file(holder: Did) { return join(this.dir, `${hashId({ holder }).slice(-24)}.json`); }
  /** The patient's documents issued by the clinic (the clinic's copy: its archive is by law, outside the protocol). */
  issued(holder: Did): HeldDocument[] { const f = this.file(holder); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as HeldDocument[] : []; }

  private clinicPassport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('the clinic has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, CLINIC_CLAIMS) };
  }

  /**
   * Issue a document to a patient: fields by the clinic's schema, the doctor's signature, then the clinic's. uses — for documents with recorded use
   * (a prescription: how many fills and how often at most).
   */
  issue(o: { doctor: Doctor; holder: Did; type: string; fields: Record<string, Json>; ttlMs: number; uses?: DocumentUses }): HeldDocument {
    const errs = validateBySchema(this.schema, o.type, o.fields);
    if (errs.length) throw new AccordError('bad_request', `the document does not follow the clinic's schema: ${errs.join('; ')}`);
    if (o.doctor.passport.credential.subject !== o.doctor.keys.did) throw new Error('the passport does not belong to this doctor');
    const { document, disclosures } = draftDocument({ type: o.type, schema: this.schemaId as never, holder: o.holder, fields: o.fields, ttlMs: o.ttlMs, uses: o.uses ?? null, decoys: 2 });
    const signed = signDocument(this.node.keys, signDocument(o.doctor.keys, document));
    const held: HeldDocument = { document: signed, disclosures, signers: [o.doctor.passport, this.clinicPassport()] };
    writeFileSync(this.file(o.holder), JSON.stringify([...this.issued(o.holder), held]));
    return held;
  }

  /** Node handlers: the patient collects their documents (the reply is sealed for them). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.issued(env.from) as unknown as Json, schema: this.schema as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}
