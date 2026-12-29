// The time for an answer to a claim (spec 06 §Claim, ADR 0145).
import { expect, test } from 'bun:test';
import { answerUntil, reachUntil } from '../src/arbiter.ts';

test('the time for the answer runs from the delivery, and nobody can put the ruling off for ever', () => {
  const limit = reachUntil(0, 60, 3, 14);
  expect(limit).toBe(14);
  expect([0, 10, 14, 40].map(told => answerUntil(told, limit, 3))).toEqual([3, 13, 17, 17]);
  // a short claim: at least half of its term is left for the ruling
  expect(answerUntil(99, reachUntil(0, 20, 3, 14), 3)).toBe(10);
  expect(reachUntil(0, 6, 3, 14)).toBe(0);
});
