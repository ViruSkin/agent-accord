import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { Gateway } from '../src/index.ts';

const dir = new URL('../.test-data/gw/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const gw = await Gateway.init(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('events: whoever is waiting gets the next one immediately, without polling', async () => {
  const waiting = gw.nextEvent(gw.lastSeq());
  gw.push('demo', { n: 1 });
  expect((await waiting).data).toEqual({ n: 1 });
  expect((await gw.nextEvent(0)).kind).toBe('demo');      // what has already happened is returned immediately
});

test('confirmation: the action runs only after the person decides', async () => {
  let ran = 0;
  const c = gw.requestConfirmation('pay', { sum: 1 }, async () => { ran++; return { ok: true }; });
  expect(ran).toBe(0);
  const after = gw.lastSeq();
  await gw.decide(c.id, true);
  expect(ran).toBe(1);
  expect((await gw.nextEvent(after)).kind).toBe('confirmation.confirmed');
  await expect(gw.decide(c.id, true)).rejects.toThrow();  // not possible a second time
  const d = gw.requestConfirmation('another', {}, async () => { ran++; return null; });
  await gw.decide(d.id, false);
  expect(ran).toBe(1);
});

test('AI connection keys: only the hash is stored, revocation takes effect immediately', () => {
  const { id, token } = gw.addClient('assistant');
  expect(gw.authenticate(token)?.name).toBe('assistant');
  expect(gw.authenticate(token + 'x')).toBeNull();
  expect(JSON.stringify(gw.clients())).not.toContain(token);
  gw.revokeClient(id);
  expect(gw.authenticate(token)).toBeNull();
});
