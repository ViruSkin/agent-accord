// The members' assembly of a joint purse (spec 12 §Assembly, ADR 0130): votes by weight, adopted rules in force at once, a right for once.
import { describe, expect, test, afterAll, beforeAll, setDefaultTimeout } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId } from 'accord-core';
import { ChainNode, Party, purseErrors, purseLimitCm, shutdownZk, type PurseTerms } from '../src/index.ts';
import { passport, world } from './helpers.ts';
setDefaultTimeout(30_000);
const dir = new URL('../.test-data/assembly/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1), node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } }), parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (name: string, keys = generateKeyPair()) => { const p = await Party.open({ dir: dir + name, keys, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const note = hashId({ text: 'x' }), soon = () => Date.now() + 60_000, limit = { max: 500_00, currency: 'THB', salt: '0x00' + '22'.repeat(31) };
let A: Party, B: Party, C: Party, terms: PurseTerms, id: string;
const k = (p: Party) => p.purseKey('house');

beforeAll(async () => {
  const issuer = await open('issuer', W.issuerA), verifier = await open('verifier', W.verifier);
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  [A, B, C] = [await open('a'), await open('b'), await open('c')];
  terms = { members: [A, B, C].map(k), change: { weights: [40, 35, 25], bp: 5000 }, rules: [{ of: [k(A)], min: 1, limit: purseLimitCm({ ...limit, max: 10_00 }), per: null }] };
  const r = await A.openPurse(terms); expect(r.error ?? '').toBe(''); id = r.purse;
  for (const p of [A, B, C]) { const r = await p.wallet.enroll(passport(W.verifier, p.client.keys.did, 'person')); expect(r.error ?? '').toBe(''); }
  for (const p of [A, B, C]) await p.joinPurse(id, new Uint8Array(32).fill(7), 'house');
  expect((await issuer.wallet.mintTo(A.purseWallet(id).address, 2_000_00, 'THB')).ok).toBe(true);
  await A.purseWallet(id).waitBalance('THB', 2_000_00);
});

describe('assembly', () => {
  test('weights fit the members', () => {
    expect(purseErrors({ ...terms, change: { weights: [1, 2], bp: 5000 } }).length).toBe(1);
    expect(purseErrors({ ...terms, change: { weights: [0, 0, 0], bp: 5000 } }).length).toBe(1);
    expect(purseErrors({ ...terms, change: { weights: [1, 0, 0], bp: 10_000 } }).length).toBe(1);
  });
  test('nobody changes the rules around the assembly; more than half of the weight adopts them; a right for once is used once, also after another change', async () => {
    const once: PurseTerms = { ...terms, rules: [...terms.rules, { of: [k(A)], min: 1, limit: purseLimitCm(limit), per: { count: 1, ms: 1e12 } }] };
    expect((await A.changePurse(id, once, [A, B, C].map(p => p.purseVote(id, 0, Party.changeAct(once))))).error).toContain('by a motion');
    const m = await A.openMotion(id, { terms: once, note, close_at: soon() }); expect(m.error ?? '').toBe('');
    const other = await B.openMotion(id, { terms: null, note, close_at: soon() });
    expect((await A.voteMotion(m.motion, true)).error).toContain('already voted');
    expect((await A.motion(m.motion))).toMatchObject({ yes: 40, state: 'open' });
    expect((await C.voteMotion(m.motion, true)).error ?? '').toBe('');
    expect(await A.motion(m.motion)).toMatchObject({ yes: 65, state: 'adopted' });
    expect((await A.purseState(id))!.rules.length).toBe(2);
    expect((await A.motion(other.motion))!.state).toBe('void');              // proposed under the former rules
    const pay = async () => { const st = (await A.purseState(id))!; return A.purseWallet(id).send(A.address, 400_00, 'THB', { rule: 1, limit, ask: async act => [A.purseVote(id, st.n, act)] }); };
    expect((await pay()).error ?? '').toBe('');
    await A.purseWallet(id).waitBalance('THB', 1_600_00);
    const m2 = await B.openMotion(id, { terms: { ...once, rules: [once.rules[0]!, once.rules[1]!, { of: [k(B)], min: 1, limit: null, per: { count: 1, ms: 1000 } }] }, note, close_at: soon() });
    expect((await A.voteMotion(m2.motion, true)).error ?? '').toBe('');
    expect((await pay()).error).toContain('as many times');
  });
  test('rejected as soon as it cannot be adopted, or at the deadline; exactly half is not enough', async () => {
    const m = await C.openMotion(id, { terms: null, note, close_at: soon() });
    expect((await A.voteMotion(m.motion, false)).ok).toBe(true);
    expect((await A.motion(m.motion))!.state).toBe('open');
    await B.voteMotion(m.motion, false);
    expect((await A.motion(m.motion))!.state).toBe('rejected');
    let mine = '';
    const done = new Promise<string>(r => A.client.on(e => { if (e.kind === 'motion' && e.motion === mine && e.state !== 'open') r(e.state as string); }));
    const m2 = await B.openMotion(id, { terms: null, note, close_at: Date.now() + 3_000 });
    mine = m2.motion;
    expect(await done).toBe('rejected');                                     // nobody else voted: a one-shot trigger of the network
    expect((await A.voteMotion(m2.motion, true)).error).toContain('rejected');
  });
  test('C goes, D comes: the money moves to a new purse and nowhere else, whatever the mover writes in the note; a right used stays used', async () => {
    const st = (await A.purseState(id))!, secret = new Uint8Array(32).fill(9), base = Party.purseBase(secret), D = generateKeyPair().did;
    const next: PurseTerms = { members: [k(A), k(B), D], change: { weights: [40, 35, 25], bp: 5000 }, rules: st.rules.map(r => ({ ...r, of: [k(A), k(B)] })) };
    const heir = (await A.openPurse(next)).purse;
    for (const p of [A, B]) await p.joinPurse(heir, secret, 'house');
    const m = await A.openMotion(id, { terms: null, note, close_at: soon(), move: { purse: heir, base } }); expect(m.error ?? '').toBe('');
    expect((await B.voteMotion(m.motion, true)).error ?? '').toBe('');
    const old = (await A.purseState(id))!;
    expect(old).toMatchObject({ members: [k(A), k(B)], rules: [], moved: { purse: heir, to: A.purseWallet(heir).address.owner } });
    expect(Object.keys((await A.purseState(heir))!.used)).toEqual(['1']);     // the right for once came along with its use
    expect((await C.purseWallet(id).send(C.address, 1_00, 'THB', { rule: 0, limit: null, ask: async act => [C.purseVote(id, old.n, act)] })).error).toContain('replaced');
    // C still knows the common secret of the former purse, but has no vote there
    await C.purseState(id); await C.purseWallet(id).inherit(A.purseWallet(heir));
    await expect(C.purseWallet(id).moveAll()).rejects.toThrow('not from a member');
    // A sends the money right, but writes an address of nobody into the encrypted part: B does not lose it
    const W1 = A.purseWallet(id) as any, build = W1.build.bind(W1);
    W1.build = (type: string, o: { outs: { to: { did: string } }[] }, ...x: unknown[]) => build(type, { ...o, outs: o.outs.map(y => ({ ...y, to: { ...y.to, did: generateKeyPair().did } })) }, ...x);
    await B.replacePurse(id, heir, false);
    await A.replacePurse(id, heir, true);
    await Promise.all([A, B].map(p => p.purseWallet(heir).waitBalance('THB', 1_600_00)));
    expect(A.purseWallet(id).balance('THB')).toBe(0);
    id = heir;
  });
});
