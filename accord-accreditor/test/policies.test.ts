// Example accreditor rules: decisions at the moment of application.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, HttpChannel, request, createEnvelope } from 'accord-core';
import { Accreditor, startServer, MT_APPLY, MT_APPLICATION, type Application } from '../src/index.ts';
import { statePolicy } from '../examples/state/policy.ts';
import { stakeOnlyPolicy } from '../examples/stake-only/policy.ts';

const base = new URL('../.test-data/policies/', import.meta.url).pathname;
rmSync(base, { recursive: true, force: true });
const state = await Accreditor.init(base + 'state', statePolicy);
const stakeOnly = await Accreditor.init(base + 'stake-only', stakeOnlyPolicy);
const s1 = startServer(state, 0), s2 = startServer(stakeOnly, 0);
afterAll(() => { s1.stop(true); s2.stop(true); rmSync(base, { recursive: true, force: true }); });
const apply = (port: number | undefined, to: string, body: object) => {
  const k = generateKeyPair();
  return request(new HttpChannel(`http://127.0.0.1:${port}`), k, createEnvelope(k, { to: to as never, type: MT_APPLY, body: body as never }), MT_APPLICATION);
};

test('"state": a verifier without a contact is refused at once; with a contact it waits for the operator', async () => {
  const r1 = (await apply(s1.port, state.did, { name: 'Center', kinds: ['person'] })).body as { status: string; reason: string };
  expect(r1).toMatchObject({ status: 'rejected' });
  expect(r1.reason).toContain('contact');
  const r2 = (await apply(s1.port, state.did, { name: 'Center', kinds: ['person'], contact: 'claims@example.org' })).body as { status: string };
  expect(r2.status).toBe('pending');
});

test('"by stake": does not accept verifiers; an arbiter with a verified stake — at once for 90 days', async () => {
  await expect(apply(s2.port, stakeOnly.did, { name: 'Center', kinds: ['person'], contact: 'x' })).rejects.toThrow(/only: arbiter/);
  // the framework verifies the stake when it accepts an application; here only the rule itself is tested
  expect(stakeOnlyPolicy.check!({ role: 'arbiter', stake: { id: 's' } } as unknown as Application)).toEqual({ approve: true, days: 90 });
  expect(stakeOnlyPolicy.check!({ role: 'arbiter', stake: null } as unknown as Application)).toEqual({ reject: 'no stake' });
});
