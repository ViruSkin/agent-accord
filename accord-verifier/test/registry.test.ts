// Example examples/registry: a decision at the moment of application, without an operator.
import { expect, test, afterAll } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { generateKeyPair, HttpChannel, request, createEnvelope, unseal, type Credential, type Sealed } from 'accord-core';
import { Verifier, startServer, MT_APPLY, MT_APPLICATION } from '../src/index.ts';
import { registryPolicy } from '../examples/registry/policy.ts';

const dir = new URL('../.test-data/registry/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const v = await Verifier.init(dir, registryPolicy(new URL('../examples/registry/registry.json', import.meta.url).pathname));
// accreditation is not checked here — we assume the accreditor has already approved (see verifier.test.ts)
writeFileSync(Verifier.paths(dir).accreditation, JSON.stringify({ accreditor: generateKeyPair().did, url: '', application_id: 'x', status: 'approved', accreditation: null, checked_at: new Date().toISOString() }));
const srv = startServer(v, 0);
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);
const apply = (k: ReturnType<typeof generateKeyPair>, body: object) => request(ch, k, createEnvelope(k, { to: v.did, type: MT_APPLY, body: body as never }), MT_APPLICATION);

test('number and name match the registry — the passport comes at once in the response', async () => {
  const org = generateKeyPair();
  const r = (await apply(org, { kind: 'organization', claims: { reg_number: '7701234567', legal_name: 'Example Trade LLC' } })).body as unknown as { status: string; sealed: Sealed; credential?: unknown };
  expect(r.status).toBe('approved');
  expect(r.credential).toBeUndefined();                 // the passport travels sealed
  const p = await unseal(r.sealed, org) as unknown as { credential: Credential; disclosures: { name: string }[] };
  expect(p.credential.subject).toBe(org.did);
  expect(p.disclosures.map(d => d.name).sort()).toEqual(['legal_name', 'organization', 'reg_number']);
});

test('not in the registry or a different name — refusal with a reason; does not check people', async () => {
  const r1 = (await apply(generateKeyPair(), { kind: 'organization', claims: { reg_number: '000', legal_name: 'X' } })).body as { status: string; reason: string };
  expect(r1).toMatchObject({ status: 'rejected', reason: 'the number is not in the registry' });
  const r2 = (await apply(generateKeyPair(), { kind: 'organization', claims: { reg_number: '7701234567', legal_name: 'Other LLC' } })).body as { status: string; reason: string };
  expect(r2.reason).toContain('name');
  await expect(apply(generateKeyPair(), { kind: 'person', claims: { name: 'Anna' } })).rejects.toThrow(/only/);
});
