// Votes given to somebody else and votes by securities (spec 12 §Secret ballot, ADR 0166).
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type Json, type KeyPair } from 'accord-core';
import { ChainNode, Party, shutdownZk, signTx, type VoteProxy } from '../src/index.ts';
import { world, passport, personAnchor } from './helpers.ts';

const dir = new URL('../.test-data/proxy/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1), ISIN = 'US0378331005';
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const person = async (name: string) => { const k = generateKeyPair(), p = await open(k, name); expect((await p.wallet.enroll(passport(W.verifier, k.did, 'person', { anchor_network: personAnchor(k.did) }))).error ?? null).toBe(null); return p; };
const ballot = (id: string) => node.state.ballots![id]!;

test('a person gives their vote to another one, who chooses; the owner can still vote and only that counts', async () => {
  const org = await open(generateKeyPair(), 'org'), a = await person('ann'), b = await person('bob');
  const id = hashId({ ballot: crypto.randomUUID() });
  expect((await org.client.send('vote.open', { ballot: id, title: 'A new roof?', options: ['yes', 'no'], close_at: Date.now() + 120_000 })).error).toBe(null);
  const key = b.voteKey(id, 'ann'), given = await a.giveVote(id, key);
  expect(JSON.stringify(given)).not.toContain(a.keys.did);
  await expect(b.voteFor('carl', given, 0)).rejects.toThrow('not given to our key');
  const thief = generateKeyPair(), g = given as Extract<VoteProxy, { proof: string }>;
  expect((await org.client.sendTx(signTx(thief, { chain: W.g.chain, type: 'vote.cast', body: { ballot: id, choice: 1, proof: g.proof, inputs: g.inputs, proxy: true } as unknown as Json }))).error).toContain('not for this ballot');
  expect((await b.voteFor('ann', given, 0)).error).toBe(null);
  expect((await b.voteFor('ann', given, 1)).error).toContain('already voted');
  expect((await b.vote(id, 0)).error).toBe(null);
  expect(ballot(id).tally).toEqual([2, 0]);
  expect((await a.vote(id, 1)).error).toBe(null);
  expect(ballot(id).tally).toEqual([1, 1]);
  expect((await a.vote(id, 0)).error).toContain('already voted');
  expect((await b.voteFor('ann', given, 0)).error).toContain('already voted');
}, 180_000);

test('securities vote by units: they stand still until the end and come back; hidden votes, a part of them given away', async () => {
  const dep = await open(W.depository, 'dep'), verifier = await open(W.verifier, 'verifier');
  const a = await open(generateKeyPair(), 'a'), b = await open(generateKeyPair(), 'b');
  expect((await verifier.client.send('reserve.attest', { issuer: W.depository.did, currency: ISIN, amount: 1000, until: Date.now() + 3600_000 })).ok).toBe(true);
  for (const [p, n] of [[a, 100], [b, 40]] as const) { expect((await dep.wallet.mintTo(p.address, n, ISIN)).ok).toBe(true); await p.wallet.waitBalance(ISIN, n); }
  const id = hashId({ ballot: crypto.randomUUID() }), close_at = Date.now() + 45_000;
  const base = { title: 'Dividend', options: ['pay', 'invest'], close_at, asset: ISIN };
  expect((await a.client.send('vote.open', { ...base, ballot: hashId({ x: 1 }), voters: ['0x1'] })).error).toContain('either people or securities');
  expect((await a.client.send('vote.open', { ...base, ballot: id, hidden: { reveal_ms: 30_000 } })).error).toBe(null);
  await expect(a.vote(id, 0)).rejects.toThrow('voteShares');
  expect((await a.voteShares(id, 0, 70)).error).toBe(null);
  expect(a.wallet.balance(ISIN)).toBe(30);
  await expect(a.voteShares(id, 0, 70)).rejects.toThrow();                  // the locked ones have voted, the rest is less than 70
  const given = await a.giveShares(id, b.voteKey(id, 'a'), 30) as Extract<VoteProxy, { deal: string }>;
  expect((await b.voteFor('a', { ...given, min: 300 }, 1)).ok).toBe(false);
  expect((await b.voteFor('a', given, 1)).error).toBe(null);
  expect((await b.voteShares(id, 1, 25)).error).toBe(null);
  expect((await a.voteShares(id, 0, 30)).error).toBe(null);                  // the holder takes the vote back
  expect(ballot(id)).toMatchObject({ tally: [0, 0], hidden: { left: 3 } });
  await new Promise<void>(r => { const off = b.client.on(e => { if (e.kind === 'ballot' && e.ballot === id && e.state === 'closed') { off(); r(); } }); });
  expect(ballot(id)).toMatchObject({ tally: [100, 25], hidden: { left: 0 } });
  await a.wallet.waitBalance(ISIN, 100); await b.wallet.waitBalance(ISIN, 40);
}, 240_000);
