import { describe, expect, test } from 'bun:test';
import { generateKeyPair, draftDocument, signDocument, verifyDocument, presentDocument, useTag, documentDigest } from '../src/index.ts';

describe('holder documents (ADR 0014)', () => {
  const [doctor, clinic, holder] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const draft = () => draftDocument({ type: 'x.rx', holder: holder.did, fields: { a: 1, secret: 'yes' }, ttlMs: 60_000, uses: { count: 2, interval_ms: 1000 } });

  test('signatures in order: the second on top of the first', () => {
    const { document } = draft();
    const d = signDocument(clinic, signDocument(doctor, document));
    const v = verifyDocument(d);
    expect(v.ok && v.signers).toEqual([doctor.did, clinic.did]);
    expect(verifyDocument({ ...d, sigs: [d.sigs[1]!, d.sigs[0]!] }).ok).toBe(false);
    expect(verifyDocument({ ...d, type: 'y' }).ok).toBe(false);
    expect(() => signDocument(doctor, d)).toThrow();
    expect(verifyDocument(document).ok).toBe(false);                  // no signatures
  });

  test('disclosure by fields; use marks are different and do not contain the id', () => {
    const { document, disclosures } = draft();
    const d = signDocument(doctor, document);
    expect(presentDocument({ document: d, disclosures, signers: [] }, ['a']).disclosures.map(x => x.name)).toEqual(['a']);
    expect(useTag(d, 0)).not.toBe(useTag(d, 1));
    expect(useTag(d, 0)).toBe(useTag(document, 0));                   // the mark is from the document without signatures
    expect(useTag(d, 0)).not.toContain(d.id);
    expect(documentDigest(d)).toBe(documentDigest(document));
  });

  test('expiry', () => {
    const { document } = draftDocument({ type: 'x', holder: holder.did, fields: {}, ttlMs: 1000, now: new Date(Date.now() - 5000) });
    expect(verifyDocument(signDocument(doctor, document)).ok).toBe(false);
  });
});

test('copy batch: two copies share only the disclosed fields — no id, salts, holder or signature', async () => {
  const { draftDocumentBatch, signDocument: sign, presentDocument: present, verifyDocumentPresentation: vp, generateKeyPair: gen } = await import('../src/index.ts');
  const issuer = gen(), [h1, h2] = [gen(), gen()];
  const copies = draftDocumentBatch({ type: 'diploma', fields: { degree: 'BSc', field: 'nursing', grade: 'A' }, ttlMs: 10 * 86_400_000 + 5, holders: [h1.did, h2.did], now: new Date('2026-06-15T13:45:12Z') })
    .map(c => ({ document: sign(issuer, c.document), disclosures: c.disclosures, signers: [] }));
  expect(copies[0]!.document.issued_at).toBe('2026-06-15T00:00:00.000Z');
  expect(copies[0]!.document.expires_at).toBe(copies[1]!.document.expires_at);
  expect(Date.parse(copies[0]!.document.expires_at) - Date.parse(copies[0]!.document.issued_at)).toBe(11 * 86_400_000);
  const shown = copies.map(c => present(c, ['field']));
  const tokens = (x: unknown) => new Set(JSON.stringify(x).match(/"[^"]{8,}"/g) ?? []);
  const [a, b] = shown.map(tokens);
  // only the field names, the disclosed value, the kind and the issuer (which is public) may be common
  const common = [...a!].filter(t => b!.has(t) && !/issued_at|expires_at|^"\d{4}-|nursing|diploma|digests|disclosures|document|signers|transfers/.test(t) && t !== JSON.stringify(issuer.did));
  expect(common).toEqual([]);
  expect(() => draftDocumentBatch({ type: 'x', fields: {}, ttlMs: 1, holders: [h1.did, h1.did] })).toThrow('different');
  void vp;
});
