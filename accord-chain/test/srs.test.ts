// The parameters of the proofs are ours and checked (ADR 0178)
import { expect, test } from 'bun:test';
import { checkedSrs, srsFiles } from '../src/srs.ts';
test('a damaged or replaced file of parameters is refused', () => {
  const { g1, g2 } = srsFiles();
  expect(g1.length).toBe(2 ** 17 * 32);
  const other = g2.slice(); other[5]! ^= 1;
  expect(() => checkedSrs('bn254_g2.dat', other)).toThrow('not the file');
  expect(() => checkedSrs('bn254_g1.dat', g1.subarray(0, g1.length - 32))).toThrow('not the file');
});
