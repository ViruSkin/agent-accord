// Audit by warrant (spec 11, ADR 0023): threshold sealing and the warrant.
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, splitSecret, combineShares, sealForAudit, openAuditShare, openAudit, auditSealedErrors, signWarrant, verifyWarrant, rotateKeys } from '../src/index.ts';
import * as A from '../src/audit.ts';

describe('audit by warrant', () => {
  test('Shamir: any k shares give the secret, k-1 do not', () => {
    const s = crypto.getRandomValues(new Uint8Array(32));
    const sh = splitSecret(s, 5, 3);
    expect(combineShares([sh[0]!, sh[2]!, sh[4]!])).toEqual(s);
    expect(combineShares([sh[1]!, sh[3]!, sh[4]!])).toEqual(s);
    expect(combineShares([sh[0]!, sh[1]!])).not.toEqual(s);
  });

  test('a copy is opened only by 2 of 3 auditors together; one cannot', async () => {
    const [court, tax, bank] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const members = [court.did, tax.did, bank.did];
    const c = await sealForAudit({ from: 'Alice', amount: 150_000 }, members, 2, 'tx');
    expect(auditSealedErrors(c, members, 2)).toEqual([]);
    expect(auditSealedErrors(c, [tax.did, court.did, bank.did], 2).length).toBe(1);
    const t = await openAuditShare(c, tax, 'tx'), b = await openAuditShare(c, bank, 'tx');
    expect(await openAudit(c, [t, b], 'tx')).toEqual({ from: 'Alice', amount: 150_000 });
    await expect(openAudit(c, [t], 'tx')).rejects.toThrow(/shares required/);
    await expect(openAuditShare(c, generateKeyPair(), 'tx')).rejects.toThrow(/no share of ours/);
    // a copy moved to another transaction does not open, and a wrong share is set aside: the right ones are enough
    await expect(openAuditShare(c, tax, 'another tx')).rejects.toThrow();
    expect(await openAudit(c, [{ ...t, y: b.y }, t, b], 'tx')).toEqual({ from: 'Alice', amount: 150_000 });
    // shares of one copy do not open another
    const other = await sealForAudit({ x: 1 }, members, 2, 'tx');
    await expect(openAudit(other, [t, b], 'tx')).rejects.toThrow(/shares required/);
  });

  test('an auditor that rotated its keys opens its share in earlier copies', async () => {
    const next = crypto.getRandomValues(new Uint8Array(32));
    const tax = generateKeyPair({ next }), court = generateKeyPair();
    const c = await sealForAudit({ a: 1 }, [court.did, tax.did], 2, 'tx');
    rotateKeys(tax, next);
    expect(await openAudit(c, [await openAuditShare(c, court, 'tx'), await openAuditShare(c, tax, 'tx')], 'tx')).toEqual({ a: 1 });
  });

  test('warrant: signature, expiry, reason', () => {
    const court = generateKeyPair(), tax = generateKeyPair();
    const w = signWarrant(court, { to: tax.did, scope: { escrow: 'sha256:abc' }, reason: 'case no. 12', ttlMs: 60_000 });
    expect(verifyWarrant(w).ok).toBe(true);
    expect(verifyWarrant({ ...w, scope: { escrow: 'sha256:other' } }).ok).toBe(false);
    expect(verifyWarrant(w, { now: new Date(Date.now() + 120_000) }).ok).toBe(false);
    expect(() => signWarrant(court, { to: tax.did, scope: {}, reason: 'x', ttlMs: 1000 })).toThrow();
  });
});

describe('audit tag — search by person', () => {
  const gk = generateKeyPair;
  const orgs = [gk(), gk(), gk()], alice = gk(), bob = gk();
  const keysOf = (did: string) => orgs.map(o => ({ key: A.auditTagKey(o, did as never), set: o.gen }));
  test('tags of one person are random; k auditors together find their tags, not the tags of others; fewer than k cannot', () => {
    const t1 = A.makeAuditTag(keysOf(alice.did), 2), t2 = A.makeAuditTag(keysOf(alice.did), 2), tb = A.makeAuditTag(keysOf(bob.did), 2);
    expect(A.auditTagErrors(t1, 3, 2)).toEqual([]);
    expect(t1.t).toHaveLength(3);
    expect(t1.t.some(x => t2.t.includes(x))).toBe(false);                 // an outsider cannot link two transactions
    const find = A.tagFinder({ 0: [A.auditTagKey(orgs[0]!, alice.did)], 2: [A.auditTagKey(orgs[2]!, alice.did)] }, 3, 2)!;
    expect([t1, t2, tb].map(find)).toEqual([true, true, false]);
    expect(A.tagFinder({ 1: [A.auditTagKey(orgs[1]!, alice.did)] }, 3, 2)).toBeNull();
    expect(A.auditTagErrors({ ...t1, t: t1.t.slice(1) }, 3, 2)).not.toEqual([]);
  });
  test('a warrant to search for a person is a separate kind; two kinds at once are not allowed', () => {
    const court = gk();
    expect(A.verifyWarrant(A.signWarrant(court, { to: bob.did, scope: { person: alice.did }, reason: 'case no. 1', ttlMs: 60_000 })).ok).toBe(true);
    expect(() => A.signWarrant(court, { to: bob.did, scope: { person: alice.did, escrow: 'x' }, reason: 'case no. 1', ttlMs: 60_000 })).toThrow();
  });
});
