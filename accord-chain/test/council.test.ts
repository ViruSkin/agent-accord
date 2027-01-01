// The council of accreditors (spec 12 §Council, ADR 0177): one stolen or lost key decides nothing, and the council can be changed
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, keyPairFromSeed, rotateKeys, type Json, type KeyPair } from 'accord-core';
import { bindGenesis, councilError, genesisState, Machine, nextDeadline, signTx, stateHash, stateLeaves, txId, type State, type TxType } from '../src/index.ts';
import { world, YEAR } from './helpers.ts';

const DAY = 86_400_000, T0 = Date.parse('2027-01-01T10:00:00Z');
function net(n: number, council?: { k: number; wait_ms: number }, first = generateKeyPair()) {
  const W = world(4, T0), acc = Array.from({ length: n }, (_, i) => (i ? generateKeyPair() : first)), { chain: _, ...rest } = W.g;
  const g = bindGenesis({ ...rest, chain: 'accord-council', accreditors: acc.map(a => a.did), ...(council ? { council } : {}) });
  const s: State = genesisState(g);
  let now = T0;
  const run = (k: KeyPair, type: TxType, body: unknown, dt = 1000) => {
    now += dt;
    const m = new Machine(s, now); m.begin();
    const tx = signTx(k, { chain: g.chain, type, body: body as Json, at: now }), r = m.apply(tx);
    s.time = now;
    return { ...r, id: txId(tx), events: m.events.filter(e => e.kind === 'council') };
  };
  const wait = (ms: number) => { now += ms; const m = new Machine(s, now); m.begin(); s.time = now; return m.events.filter(e => e.kind === 'council'); };
  return { W, g, s, acc, run, wait, now: () => now };
}
const roles = (s: State, k: KeyPair) => s.accreditations[k.did]?.roles ?? null;

describe('the council of accreditors', () => {
  test('one vote decides nothing; the k-th one decides at once, by id or by the same words', () => {
    const { s, acc: [a, b, c], run, W } = net(3), bank = generateKeyPair(), body = { subject: bank.did, roles: ['issuer'], until: T0 + YEAR };
    expect(s.council).toEqual({ k: 2, wait_ms: 7 * DAY });
    const r = run(a!, 'accredit', body);
    expect(r).toMatchObject({ ok: true, events: [{ state: 'open', votes: [a!.did] }] });
    expect(roles(s, bank)).toBe(null);
    expect(run(a!, 'accredit', body).code).toBe('conflict');                                    // the same voice twice
    expect(run(bank, 'council.vote', { decision: r.id }).code).toBe('forbidden');
    expect(run(b!, 'accredit', { ...body, roles: ['issuer', 'validator'] }).ok).toBe(true);     // other words — another decision
    expect(roles(s, bank)).toBe(null);
    expect(run(c!, 'council.vote', { decision: r.id })).toMatchObject({ ok: true, events: [{ state: 'done' }] });
    expect(s.accreditations[bank.did]).toEqual({ roles: ['issuer'], until: T0 + YEAR, by: [a!.did, c!.did].sort() });
    // removal needs the same number: one stolen key does not stop the nodes
    expect(run(a!, 'unaccredit', { subject: W.nodes[0]!.did }).ok).toBe(true);
    expect(roles(s, W.nodes[0]!)).toEqual(['validator']);
    expect(run(b!, 'unaccredit', { subject: W.nodes[0]!.did }).ok).toBe(true);
    expect(roles(s, W.nodes[0]!)).toBe(null);
  });

  test('a lost key: the others replace its owner, after the wait', () => {
    const { s, acc: [a, b, lost], run, wait } = net(3), d = generateKeyPair(), to = { accreditors: [a!.did, b!.did, d.did], k: 2, wait_ms: 7 * DAY };
    const r = run(a!, 'council.change', to);
    expect(run(b!, 'council.vote', { decision: r.id })).toMatchObject({ ok: true, events: [{ state: 'waiting' }] });
    expect(nextDeadline(s)).toBe(s.decisions![r.id]!.at);
    expect(run(d, 'council.change', to).code).toBe('forbidden');
    expect(wait(7 * DAY - 5000)).toEqual([]);
    expect(s.accreditors).toContain(lost!.did);
    expect(wait(5000)).toMatchObject([{ state: 'done' }]);
    expect(s.accreditors).toEqual([a!.did, b!.did, d.did]);
    expect(s.decisions).toEqual({});
    expect(run(lost!, 'accredit', { subject: d.did, roles: ['issuer'], until: T0 + YEAR }).code).toBe('forbidden');
  });

  test('stolen keys: the owner rotates the key, takes the vote back, and the seizure of the council does not happen', () => {
    // the secret of the next set is kept apart from the working keys: whoever has stolen those does not have it
    const seed = new Uint8Array(32).fill(7), next = new Uint8Array(32).fill(8), a = keyPairFromSeed(seed, { next }), stolen = keyPairFromSeed(seed, { next });
    const { s, acc: [, b, c], run, wait, now } = net(3, undefined, a), thief = generateKeyPair(), seize = { accreditors: [thief.did], k: 1, wait_ms: 0 };
    const r = run(stolen, 'council.change', seize);
    expect(run(b!, 'council.vote', { decision: r.id }).ok).toBe(true);
    rotateKeys(a, next, { now: new Date(now()), leaked: true });
    expect(run(a, 'council.withdraw', { decision: r.id })).toMatchObject({ ok: true, events: [{ state: 'rejected' }] });
    expect(run(stolen, 'council.change', seize).refused).toBe(true);                                // the stolen set is no longer accepted
    expect(wait(8 * DAY)).toEqual([]);
    expect(s.accreditors).toEqual([a.did, b!.did, c!.did]);
  });

  test('the vote of whoever has left does not count; what has not gathered votes is dropped', () => {
    const { s, acc: [a, b, c, d], run, wait } = net(4), e = generateKeyPair(), body = { subject: e.did, roles: ['verifier'], until: T0 + YEAR };
    expect(s.council.k).toBe(3);
    const open = run(d!, 'accredit', body), out = run(a!, 'council.change', { accreditors: [a!.did, b!.did, c!.did], k: 2, wait_ms: 0 });
    run(b!, 'council.vote', { decision: out.id }); run(c!, 'council.vote', { decision: out.id });
    wait(7 * DAY);
    expect(s.accreditors.length).toBe(3);
    run(a!, 'council.vote', { decision: open.id });
    expect(roles(s, e)).toBe(null);                                                             // two votes, but one of them is no longer a vote
    expect(wait(8 * DAY)).toMatchObject([{ state: 'rejected' }]);
    expect(s.decisions).toEqual({});
    // no wait now
    const r = run(a!, 'council.change', { accreditors: [a!.did], k: 1, wait_ms: DAY });
    expect(run(b!, 'council.vote', { decision: r.id })).toMatchObject({ events: [{ state: 'done' }] });
    expect(s.accreditors).toEqual([a!.did]);
  });

  test('an impossible council is refused, and so is a decision that cannot be carried out', () => {
    const ds = Array.from({ length: 4 }, () => generateKeyPair().did);
    expect(councilError({ accreditors: ds, k: 2, wait_ms: 0 })).toContain('more than half');
    expect(councilError({ accreditors: ds, k: 4, wait_ms: 0 })).toContain('fewer than all');
    expect(councilError({ accreditors: [ds[0]!, ds[0]!], k: 2, wait_ms: 0 })).toContain('different');
    expect(councilError({ accreditors: ds.slice(0, 2), k: 2, wait_ms: 0 })).toBe(null);
    expect(() => net(3, { k: 1, wait_ms: 0 })).toThrow('genesis');
    const { acc: [a], run, s } = net(1);
    expect(run(a!, 'unaccredit', { subject: ds[0]! }).code).toBe('not_found');
    expect(run(a!, 'council.change', { accreditors: [a!.did], k: 1, wait_ms: 0, x: 1 }).code).toBe('bad_request');
    expect(s.decisions ?? {}).toEqual({});
    expect(stateLeaves(s).find(l => l.k[0] === 'council')!.v).toEqual({ accreditors: [a!.did], k: 1, wait_ms: 7 * DAY });
    expect(stateHash(s)).toMatch(/^sha256:/);
  });
});
