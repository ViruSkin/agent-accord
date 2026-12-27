// Пример examples/registry: решение в момент заявки, без оператора.
import { expect, test, afterAll } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { generateKeyPair, HttpChannel, request, createEnvelope, type Credential } from 'accord-core';
import { Verifier, startServer, MT_APPLY, MT_APPLICATION } from '../src/index.ts';
import { registryPolicy } from '../examples/registry/policy.ts';

const dir = new URL('../.test-data/registry/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const v = await Verifier.init(dir, registryPolicy(new URL('../examples/registry/registry.json', import.meta.url).pathname));
// аккредитацию здесь не проверяем — считаем, что аккредитор уже одобрил (см. verifier.test.ts)
writeFileSync(Verifier.paths(dir).accreditation, JSON.stringify({ accreditor: generateKeyPair().did, url: '', application_id: 'x', status: 'approved', accreditation: null, checked_at: new Date().toISOString() }));
const srv = startServer(v, 0);
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);
const apply = (k: ReturnType<typeof generateKeyPair>, body: object) => request(ch, k, createEnvelope(k, { to: v.did, type: MT_APPLY, body: body as never }), MT_APPLICATION);

test('номер и название совпали с реестром — паспорт сразу в ответе', async () => {
  const org = generateKeyPair();
  const r = (await apply(org, { kind: 'organization', claims: { reg_number: '7701234567', legal_name: 'ООО «Пример-Торг»' } })).body as unknown as { status: string; credential: Credential; disclosures: { name: string }[] };
  expect(r.status).toBe('approved');
  expect(r.credential.subject).toBe(org.did);
  expect(r.disclosures.map(d => d.name).sort()).toEqual(['legal_name', 'organization', 'reg_number']);
});

test('нет в реестре или название другое — отказ с причиной; людей не проверяет', async () => {
  const r1 = (await apply(generateKeyPair(), { kind: 'organization', claims: { reg_number: '000', legal_name: 'X' } })).body as { status: string; reason: string };
  expect(r1).toMatchObject({ status: 'rejected', reason: 'номера нет в реестре' });
  const r2 = (await apply(generateKeyPair(), { kind: 'organization', claims: { reg_number: '7701234567', legal_name: 'ООО «Другое»' } })).body as { status: string; reason: string };
  expect(r2.reason).toContain('название');
  await expect(apply(generateKeyPair(), { kind: 'person', claims: { name: 'Анна' } })).rejects.toThrow(/только/);
});
