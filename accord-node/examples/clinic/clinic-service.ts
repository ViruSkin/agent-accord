// Пример: клиника выдаёт пациентам документы — записи медкарты (рецепт, аллергия, приём). Ядро не знает,
// что такое медкарта: формат задаёт клиника своей схемой (card-schema.json), ядро даёт подписи, раскрытие
// по полям и погашение (ADR 0014). Документ подписывает врач своим ключом, клиника — поверх врача.
// Пациент забирает свои документы сам: конверт от пациента, ответ запечатан для него.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, draftDocument, signDocument, schemaId, validateBySchema, seal, replyTo, selectDisclosures, hashId, MT_DOCUMENT_FETCH, MT_DOCUMENTS,
  type Did, type Json, type KeyPair, type SchemaBody, type HeldDocument, type PresentationBody, type DocumentUses, type MessageHandler } from 'accord-core';
import type { Node } from '../../src/index.ts';

/** Врач клиники: свой ключ и паспорт из реестра лицензий с раскрытым правом назначать. */
export interface Doctor { keys: KeyPair; passport: PresentationBody }

/** Что клиника показывает о себе в документе: только название, вид лицензии и признак организации. */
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
  /** Документы пациента, которые клиника выдала (копия клиники: её архив — по закону, вне протокола). */
  issued(holder: Did): HeldDocument[] { const f = this.file(holder); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as HeldDocument[] : []; }

  private clinicPassport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('у клиники нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, CLINIC_CLAIMS) };
  }

  /**
   * Выдать документ пациенту: поля по схеме клиники, подпись врача, затем клиники. uses — для погашаемых
   * (рецепт: сколько выдач и не чаще чем раз в сколько).
   */
  issue(o: { doctor: Doctor; holder: Did; type: string; fields: Record<string, Json>; ttlMs: number; uses?: DocumentUses }): HeldDocument {
    const errs = validateBySchema(this.schema, o.type, o.fields);
    if (errs.length) throw new AccordError('bad_request', `документ не по схеме клиники: ${errs.join('; ')}`);
    if (o.doctor.passport.credential.subject !== o.doctor.keys.did) throw new Error('паспорт не этого врача');
    const { document, disclosures } = draftDocument({ type: o.type, schema: this.schemaId as never, holder: o.holder, fields: o.fields, ttlMs: o.ttlMs, uses: o.uses ?? null, decoys: 2 });
    const signed = signDocument(this.node.keys, signDocument(o.doctor.keys, document));
    const held: HeldDocument = { document: signed, disclosures, signers: [o.doctor.passport, this.clinicPassport()] };
    writeFileSync(this.file(o.holder), JSON.stringify([...this.issued(o.holder), held]));
    return held;
  }

  /** Обработчики узла: пациент забирает свои документы (ответ запечатан для него). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.issued(env.from) as unknown as Json, schema: this.schema as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}
