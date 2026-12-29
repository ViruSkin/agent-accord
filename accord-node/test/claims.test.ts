// The shop must not lose a claim because it has not noticed it (ADR 0140): news at once and after a restart, one reminder before the deadline.
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJson } from 'accord-core';
import { Claims, type ClaimAgainstUs } from '../src/claims.ts';

test('an unanswered claim comes at once and is reminded of before the deadline; an answered one is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'accord-claims-')), closed: Record<string, object> = {};
  try {
    const now = Date.now(), claim = (id: string, x: object = {}) => ({ id, ask: { amount: 1, currency: 'X', statement: '' }, received: new Date(now).toISOString(), answer_until: new Date(now + 400).toISOString(), ...x }) as unknown as ClaimAgainstUs;
    writeJson(join(dir, 'claims-received.json'), { a: claim('a'), b: claim('b', { answered: new Date(now).toISOString() }), c: claim('c'), d: claim('d') });
    closed.c = { ruled: true, forfeit: ['respondent'], unpaid: ['respondent'] };
    const claims = new Claims({ dir, closure: (id: string) => closed[id] ?? null } as never), news: string[] = [];
    await new Promise<void>(r => { claims.on((c, n) => { news.push(`${c.id} ${n}`); if (n === 'new' && String(c.id) === 'd') closed.d = { ruled: false }; if (n === 'reminder') r(); }); });
    expect(Date.now()).toBeLessThan(now + 400);
    expect(news).toEqual(['a new', 'd new', 'a reminder']);
    expect(claims.list().map(c => claims.state(c))).toEqual(['to_answer', 'answered', 'unpaid', 'expired']);
    expect(claims.state(claim('e', { answer_until: new Date(now - 1).toISOString() }))).toBe('late');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
