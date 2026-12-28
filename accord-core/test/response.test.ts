import { describe, expect, test } from 'bun:test';
import { RESPONSES_SCHEMA, RT_COMMENT, RT_REACTION, RT_CHECK, schemaErrors, schemaId, validateBySchema, recordKey, queryErrors, matchRecord, hitDistance, inZone,
  generateKeyPair, signRecord, type SearchQuery, type SchemaBody } from '../src/index.ts';

const about = { about: 'sha256:' + '1'.repeat(64), about_author: generateKeyPair().did };

describe('responses', () => {
  test('the standard schema of responses is valid', () => { expect(schemaErrors(RESPONSES_SCHEMA)).toEqual([]); });
  test('comment, reaction, check: required fields', () => {
    expect(validateBySchema(RESPONSES_SCHEMA, RT_COMMENT, { ...about, text: 'yes' })).toEqual([]);
    expect(validateBySchema(RESPONSES_SCHEMA, RT_COMMENT, { ...about })).not.toEqual([]);
    expect(validateBySchema(RESPONSES_SCHEMA, RT_CHECK, { ...about, verdict: 'disputed', text: 'no', evidence: [] })).not.toEqual([]);
    expect(validateBySchema(RESPONSES_SCHEMA, RT_CHECK, { ...about, verdict: 'made_up', text: 'no', evidence: ['x'] })).not.toEqual([]);
  });
  test('a reaction and a check — one per record from an author (the key is about), comments — any number', () => {
    expect(recordKey(RESPONSES_SCHEMA, RT_REACTION, { ...about, value: 'useful' })).toBe(about.about);
    expect(recordKey(RESPONSES_SCHEMA, RT_CHECK, { ...about, verdict: 'confirmed', text: 'yes', evidence: ['x'] })).toBe(about.about);
    expect(recordKey(RESPONSES_SCHEMA, RT_COMMENT, { ...about, text: 'yes' })).toBeNull();
  });
});

describe('area by the place of the record itself', () => {
  const schema: SchemaBody = { v: 0, name: 't', version: '1', record_types: { 'x.event': { fields: { zone: { type: 'geo', filter: true } } } } };
  const k = generateKeyPair();
  const at = (lat_e6: number) => signRecord(k, { seq: 0, prev: null, type: 'x.event', schema: schemaId(schema), created_at: '2026-11-27T00:00:00Z', body: { zone: { lat_e6, lon_e6: 0 } } });
  const q = (on?: 'author' | 'record'): SearchQuery => ({ v: 0, schema: schemaId(schema), type: 'x.event', near: { lat_e6: 0, lon_e6: 0, radius_m: 2_000, ...(on ? { on } : {}) } });
  test("near.on: 'record' — only the place of the record, not any location of the author", () => {
    const near = at(9_000), far = at(900_000);
    expect(queryErrors(schema, q('record'))).toEqual([]);
    expect(queryErrors(schema, { ...q(), near: { lat_e6: 0, lon_e6: 0, radius_m: 1, on: 'somewhere' } })).not.toEqual([]);
    expect(matchRecord(schema, q('record'), far)).not.toBeNull();
    expect(inZone(q('record'), hitDistance(schema, q('record'), far, [near, far]))).toBe(false);
    expect(inZone(q('author'), hitDistance(schema, q('author'), far, [near, far]))).toBe(true);   // by author — it has a location nearby
    expect(inZone(q('record'), hitDistance(schema, q('record'), near, [near, far]))).toBe(true);
  });
});
