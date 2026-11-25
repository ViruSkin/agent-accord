import { describe, expect, test } from 'bun:test';
import { generateKeyPair, draftDocument, signDocument, verifyDocument, presentDocument, useTag, documentDigest } from '../src/index.ts';

describe('документы у владельца (ADR 0014)', () => {
  const [doctor, clinic, holder] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const draft = () => draftDocument({ type: 'x.rx', holder: holder.did, fields: { a: 1, secret: 'да' }, ttlMs: 60_000, uses: { count: 2, interval_ms: 1000 } });

  test('подписи по порядку: вторая — поверх первой', () => {
    const { document } = draft();
    const d = signDocument(clinic, signDocument(doctor, document));
    const v = verifyDocument(d);
    expect(v.ok && v.signers).toEqual([doctor.did, clinic.did]);
    expect(verifyDocument({ ...d, sigs: [d.sigs[1]!, d.sigs[0]!] }).ok).toBe(false);
    expect(verifyDocument({ ...d, type: 'y' }).ok).toBe(false);
    expect(() => signDocument(doctor, d)).toThrow();
    expect(verifyDocument(document).ok).toBe(false);                  // без подписей
  });

  test('раскрытие по полям; метки погашения разные и не содержат id', () => {
    const { document, disclosures } = draft();
    const d = signDocument(doctor, document);
    expect(presentDocument({ document: d, disclosures, signers: [] }, ['a']).disclosures.map(x => x.name)).toEqual(['a']);
    expect(useTag(d, 0)).not.toBe(useTag(d, 1));
    expect(useTag(d, 0)).toBe(useTag(document, 0));                   // метка — от документа без подписей
    expect(useTag(d, 0)).not.toContain(d.id);
    expect(documentDigest(d)).toBe(documentDigest(document));
  });

  test('срок', () => {
    const { document } = draftDocument({ type: 'x', holder: holder.did, fields: {}, ttlMs: 1000, now: new Date(Date.now() - 5000) });
    expect(verifyDocument(signDocument(doctor, document)).ok).toBe(false);
  });
});
