import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, HttpChannel, lockStake, resolveStake, verifyStake } from 'accord-core';
import { Ledger, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/stake/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const ledger = await Ledger.init(dir);
const srv = startServer(ledger, 0);
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);

test('депозит-гарантия: расписка, распоряжается только получатель, изъятие и возврат', async () => {
  const arb = generateKeyPair(), acc = generateKeyPair(), other = generateKeyPair();
  ledger.mint(arb.did, 1000, 'XTS');
  const r = await lockStake(ch, arb, ledger.did, { beneficiary: acc.did, amount: 600, currency: 'XTS', purpose: 'arbiter' });
  expect(verifyStake(r, [ledger.did]).ok).toBe(true);
  expect(verifyStake({ ...r, amount: 1 }).ok).toBe(false);
  expect(ledger.balance(arb.did, 'XTS')).toBe(400);
  await expect(resolveStake(ch, other, ledger.did, r.id, 'slash')).rejects.toThrow(/получатель/);
  const s = await resolveStake(ch, acc, ledger.did, r.id, 'slash');
  expect(s.state).toBe('slashed');
  expect(ledger.balance(acc.did, 'XTS')).toBe(600);
  await expect(resolveStake(ch, acc, ledger.did, r.id, 'release')).rejects.toThrow(/уже/);
  const r2 = await lockStake(ch, arb, ledger.did, { beneficiary: acc.did, amount: 400, currency: 'XTS', purpose: 'arbiter' });
  await resolveStake(ch, acc, ledger.did, r2.id, 'release');
  expect(ledger.balance(arb.did, 'XTS')).toBe(400);
});
