import { describe, expect, test } from 'bun:test';
import { RESPONSES_SCHEMA, RT_COMMENT, RT_REACTION, RT_CHECK, schemaErrors, schemaId, validateBySchema, recordKey, queryErrors, matchRecord, hitDistance, inZone,
  generateKeyPair, signRecord, type SearchQuery, type SchemaBody } from '../src/index.ts';

const about = { about: 'sha256:' + '1'.repeat(64), about_author: generateKeyPair().did };

describe('отклики', () => {
  test('стандартная схема откликов корректна', () => { expect(schemaErrors(RESPONSES_SCHEMA)).toEqual([]); });
  test('комментарий, реакция, проверка: обязательные поля', () => {
    expect(validateBySchema(RESPONSES_SCHEMA, RT_COMMENT, { ...about, text: 'да' })).toEqual([]);
    expect(validateBySchema(RESPONSES_SCHEMA, RT_COMMENT, { ...about })).not.toEqual([]);
    expect(validateBySchema(RESPONSES_SCHEMA, RT_CHECK, { ...about, verdict: 'disputed', text: 'нет', evidence: [] })).not.toEqual([]);
    expect(validateBySchema(RESPONSES_SCHEMA, RT_CHECK, { ...about, verdict: 'выдумано', text: 'нет', evidence: ['x'] })).not.toEqual([]);
  });
  test('реакция и проверка — одна от автора на запись (ключ about), комментариев — сколько угодно', () => {
    expect(recordKey(RESPONSES_SCHEMA, RT_REACTION, { ...about, value: 'useful' })).toBe(about.about);
    expect(recordKey(RESPONSES_SCHEMA, RT_CHECK, { ...about, verdict: 'confirmed', text: 'да', evidence: ['x'] })).toBe(about.about);
    expect(recordKey(RESPONSES_SCHEMA, RT_COMMENT, { ...about, text: 'да' })).toBeNull();
  });
});

describe('зона по месту самой записи', () => {
  const schema: SchemaBody = { v: 0, name: 't', version: '1', record_types: { 'x.event': { fields: { zone: { type: 'geo', filter: true } } } } };
  const k = generateKeyPair();
  const at = (lat_e6: number) => signRecord(k, { seq: 0, prev: null, type: 'x.event', schema: schemaId(schema), created_at: '2026-11-27T00:00:00Z', body: { zone: { lat_e6, lon_e6: 0 } } });
  const q = (on?: 'author' | 'record'): SearchQuery => ({ v: 0, schema: schemaId(schema), type: 'x.event', near: { lat_e6: 0, lon_e6: 0, radius_m: 2_000, ...(on ? { on } : {}) } });
  test("near.on: 'record' — только место записи, а не любые точки автора", () => {
    const near = at(9_000), far = at(900_000);
    expect(queryErrors(schema, q('record'))).toEqual([]);
    expect(queryErrors(schema, { ...q(), near: { lat_e6: 0, lon_e6: 0, radius_m: 1, on: 'где-то' } })).not.toEqual([]);
    expect(matchRecord(schema, q('record'), far)).not.toBeNull();
    expect(inZone(q('record'), hitDistance(schema, q('record'), far, [near, far]))).toBe(false);
    expect(inZone(q('author'), hitDistance(schema, q('author'), far, [near, far]))).toBe(true);   // по автору — у него есть точка рядом
    expect(inZone(q('record'), hitDistance(schema, q('record'), near, [near, far]))).toBe(true);
  });
});
