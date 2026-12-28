import { expect, test } from 'bun:test';
import { answerTokens, openTokens, requestTokens, tokenKey, tokenValid } from '../src/index.ts';

test('tokens: the issuer recognizes its own without having seen them; another key for one person is noticed', () => {
  const seed = crypto.getRandomValues(new Uint8Array(32)), key = tokenKey(seed, 'day-1'), other = tokenKey(seed, 'day-2');
  const req = requestTokens(5), a = answerTokens(key, req.blinded), tokens = openTokens(req, key.public, a);
  expect(tokens.every(t => tokenValid(key, t))).toBe(true);
  // nothing the issuer has seen is in the tokens
  const seen = new Set([...req.blinded, ...a.evaluated]);
  expect(tokens.some(t => seen.has(t.t) || seen.has(t.w))).toBe(false);
  expect(tokenValid(other, tokens[0])).toBe(false);
  expect(tokenValid(key, { t: tokens[0]!.t, w: tokens[1]!.w })).toBe(false);
  expect(tokenValid(key, { t: 1 })).toBe(false);
  expect(() => openTokens(req, key.public, answerTokens(other, req.blinded))).toThrow();
  expect(() => openTokens(req, key.public, { ...a, evaluated: [a.evaluated[1]!, a.evaluated[0]!, ...a.evaluated.slice(2)] })).toThrow();
});
