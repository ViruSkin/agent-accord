// Аудит по ордеру (spec 11, ADR 0023): пороговое запечатывание и ордер.
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, splitSecret, combineShares, sealForAudit, openAuditShare, openAudit, auditSealedErrors, signWarrant, verifyWarrant, rotateKeys } from '../src/index.ts';
import * as A from '../src/audit.ts';

describe('аудит по ордеру', () => {
  test('Шамир: любые k долей дают секрет, k-1 — нет', () => {
    const s = crypto.getRandomValues(new Uint8Array(32));
    const sh = splitSecret(s, 5, 3);
    expect(combineShares([sh[0]!, sh[2]!, sh[4]!])).toEqual(s);
    expect(combineShares([sh[1]!, sh[3]!, sh[4]!])).toEqual(s);
    expect(combineShares([sh[0]!, sh[1]!])).not.toEqual(s);
  });

  test('копию открывают только 2 из 3 органов вместе; один — нет', async () => {
    const [court, tax, bank] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const members = [court.did, tax.did, bank.did];
    const c = await sealForAudit({ from: 'Алиса', amount: 150_000 }, members, 2);
    expect(auditSealedErrors(c, members, 2)).toEqual([]);
    expect(auditSealedErrors(c, [tax.did, court.did, bank.did], 2).length).toBe(1);
    const t = await openAuditShare(c, tax), b = await openAuditShare(c, bank);
    expect(await openAudit(c, [t, b])).toEqual({ from: 'Алиса', amount: 150_000 });
    await expect(openAudit(c, [t])).rejects.toThrow(/нужно 2/);
    await expect(openAuditShare(c, generateKeyPair())).rejects.toThrow(/нет нашей доли/);
    // доли одной копии не открывают другую
    const other = await sealForAudit({ x: 1 }, members, 2);
    await expect(openAudit(other, [t, b])).rejects.toThrow(/не сходятся/);
  });

  test('орган сменил ключи — свою долю в прежних копиях открывает', async () => {
    const next = crypto.getRandomValues(new Uint8Array(32));
    const tax = generateKeyPair({ next }), court = generateKeyPair();
    const c = await sealForAudit({ a: 1 }, [court.did, tax.did], 2);
    rotateKeys(tax, next);
    expect(await openAudit(c, [await openAuditShare(c, court), await openAuditShare(c, tax)])).toEqual({ a: 1 });
  });

  test('ордер: подпись, срок, основание', () => {
    const court = generateKeyPair(), tax = generateKeyPair();
    const w = signWarrant(court, { to: tax.did, scope: { escrow: 'sha256:abc' }, reason: 'дело № 12', ttlMs: 60_000 });
    expect(verifyWarrant(w).ok).toBe(true);
    expect(verifyWarrant({ ...w, scope: { escrow: 'sha256:другое' } }).ok).toBe(false);
    expect(verifyWarrant(w, { now: new Date(Date.now() + 120_000) }).ok).toBe(false);
    expect(() => signWarrant(court, { to: tax.did, scope: {}, reason: 'x', ttlMs: 1000 })).toThrow();
  });
});

describe('метка операции — поиск по человеку', () => {
  const gk = generateKeyPair;
  const orgs = [gk(), gk(), gk()], alice = gk(), bob = gk();
  const keysOf = (did: string) => orgs.map(o => A.auditTagKey(o, did as never));
  test('метки одного человека случайны; k органов вместе находят его метки, чужие — нет; меньше k — не могут', () => {
    const t1 = A.makeAuditTag(keysOf(alice.did), 2), t2 = A.makeAuditTag(keysOf(alice.did), 2), tb = A.makeAuditTag(keysOf(bob.did), 2);
    expect(A.auditTagErrors(t1, 3, 2)).toEqual([]);
    expect(t1.t).toHaveLength(3);
    expect(t1.t.some(x => t2.t.includes(x))).toBe(false);                 // посторонний не свяжет две операции
    const find = A.tagFinder({ 0: A.auditTagKey(orgs[0]!, alice.did), 2: A.auditTagKey(orgs[2]!, alice.did) }, 3, 2)!;
    expect([t1, t2, tb].map(find)).toEqual([true, true, false]);
    expect(A.tagFinder({ 1: A.auditTagKey(orgs[1]!, alice.did) }, 3, 2)).toBeNull();
    expect(A.auditTagErrors({ r: t1.r, t: t1.t.slice(1) }, 3, 2)).not.toEqual([]);
  });
  test('ордер на поиск человека — отдельный вид; два вида сразу нельзя', () => {
    const court = gk();
    expect(A.verifyWarrant(A.signWarrant(court, { to: bob.did, scope: { person: alice.did }, reason: 'дело № 1', ttlMs: 60_000 })).ok).toBe(true);
    expect(() => A.signWarrant(court, { to: bob.did, scope: { person: alice.did, escrow: 'x' }, reason: 'дело № 1', ttlMs: 60_000 })).toThrow();
  });
});
