import { expect, test } from 'bun:test';
import { generateKeyPair, signReceipt, verifyReceipt } from '../src/index.ts';

test('квитанция подписывается и проверяется', () => {
  const ix = generateKeyPair(), shop = generateKeyPair();
  const id = ('sha256:' + 'a'.repeat(64)) as `sha256:${string}`;
  const r = signReceipt(ix, { author: shop.did, seq: 3, head: id, accepted: [id], rejected: [], accepted_at: '2026-11-23T10:00:00Z' });
  expect(verifyReceipt(r).ok).toBe(true);
  expect(verifyReceipt({ ...r, seq: 4 }).ok).toBe(false);
  expect(verifyReceipt({ ...r, accepted: [] }).ok).toBe(false);
});
