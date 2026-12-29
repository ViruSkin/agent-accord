// Secret ballot (spec 12 §Secret ballot, ADR 0100): a vote comes from a one-time key with the tag of a passport from
// the network's list (the person circuit). One passport — one vote in a ballot; who voted how is not visible; the result comes at the deadline.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair } from 'accord-core';
import { ChainNode, ChainClient, Wallet, passportLeaf, hex, randomField, shutdownZk } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const dir = new URL('../.test-data/vote/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const clients: ChainClient[] = [];
afterAll(async () => { clients.forEach(c => c.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const connect = async (k: KeyPair) => { const c = await ChainClient.connect(node.url, k, W.g.chain); clients.push(c); return c; };
const voter = async () => { const k = generateKeyPair(), c = await connect(k), w = new Wallet(k); await w.attach(c); expect((await w.enroll(passport(W.verifier, k.did, 'person'))).error ?? null).toBe(null); return { k, c, w }; };
const ballot = async (id: string) => (await fetch(new URL(`/ballot?id=${encodeURIComponent(id)}`, node.url))).json() as Promise<{ tally: number[]; closed: boolean; voted: number; hidden?: { reveal_until: number | null; unrevealed: number }; circle?: { root: string; size: number } }>;

test('ballot: one passport — one vote, the vote is not named, the choice cannot be switched, not after the deadline', async () => {
  const org = await connect(generateKeyPair());
  const id = hashId({ ballot: crypto.randomUUID() });
  const closeAt = Date.now() + 25_000;
  expect((await org.send('vote.open', { ballot: id, title: 'Where should the playground be built?', options: ['by the school', 'in the park'], close_at: closeAt })).error).toBe(null);
  expect((await org.send('vote.open', { ballot: id, title: 'once more', options: ['a', 'b'], close_at: closeAt })).error).toContain('already exists');
  const [a, b, c] = await Promise.all([voter(), voter(), voter()]);
  const tx = await a.w.voteTx(id, 1);
  expect(tx.from).not.toBe(a.k.did);
  expect(JSON.stringify(tx).includes(a.k.did)).toBe(false);
  expect((await a.c.sendTx(tx)).error).toBe(null);
  // the same passport once more — no, not even for another option and with another key
  expect((await a.c.sendTx(await a.w.voteTx(id, 0))).error).toContain('already voted');
  // a vote switched to another option — the tag is not for this choice
  const t2 = await b.w.voteTx(id, 0);
  const moved = { ...t2, body: { ...(t2.body as object), choice: 1 } };
  expect((await b.c.sendTx(moved as never)).error).toBeTruthy();
  expect((await b.c.sendTx(t2)).error).toBe(null);
  expect((await c.c.sendTx(await c.w.voteTx(id, 1))).error).toBe(null);
  expect(await ballot(id)).toMatchObject({ tally: [1, 2], voted: 3, closed: false });
  // the deadline has passed — the result is final, no new votes
  await new Promise(r => setTimeout(r, Math.max(0, closeAt - Date.now() + 3000)));
  const late = await voter();
  expect((await late.c.sendTx(await late.w.voteTx(id, 0))).error).toContain('closed');
  expect(await ballot(id)).toMatchObject({ tally: [1, 2], closed: true });
}, 180_000);

test('hidden votes for a circle: nothing is seen until the deadline, only the right opening counts, an outsider has no vote, an unrevealed vote is not counted', async () => {
  const org = await connect(generateKeyPair());
  const people = await Promise.all([1, 2, 3, 4].map(async () => { const k = generateKeyPair(), c = await connect(k), w = new Wallet(k), p = passport(W.verifier, k.did, 'person'); await w.attach(c); expect((await w.enroll(p)).ok).toBe(true); return { c, w, leaf: (await passportLeaf(c, p.credential))! }; }));
  const [a, b, c, outsider] = people as [typeof people[0], typeof people[0], typeof people[0], typeof people[0]];
  const circle = [a.leaf, b.leaf, c.leaf], id = hashId({ ballot: crypto.randomUUID() }), closeAt = Date.now() + 25_000;
  // each attempt by a new key: one without a passport has few operations a minute
  const open = async (voters: string[], ballot = id) => (await connect(generateKeyPair())).send('vote.open', { ballot, title: 'Repair the lift this year?', options: ['yes', 'no'], close_at: closeAt, hidden: { reveal_ms: 6000 }, voters });
  expect((await open([a.leaf, b.leaf, hex(randomField())])).error).toContain('not in the network');       // a leaf nobody has a passport for
  expect((await open(circle.slice(0, 2))).error).toContain('voters');
  expect((await open(circle)).error).toBe(null);
  const [sa, sb, sc] = [hex(randomField()), hex(randomField()), hex(randomField())];
  const ta = await a.w.voteTx(id, 0, { salt: sa, circle }), tb = await b.w.voteTx(id, 1, { salt: sb, circle }), tc = await c.w.voteTx(id, 1, { salt: sc, circle });
  expect((await a.c.sendTx(await a.w.voteTx(id, 0, { circle }))).error).toContain('hidden');               // an open vote does not fit
  for (const [p, t] of [[a, ta], [b, tb], [c, tc]] as const) expect((await p.c.sendTx(t)).error).toBe(null);
  await expect(outsider.w.voteTx(id, 0, { salt: sa, circle })).rejects.toThrow('not in the circle');
  expect((await outsider.c.sendTx(await outsider.w.voteTx(id, 0, { salt: sa }))).error).toContain('only the circle');
  const nf = (t: typeof ta) => (t.body as unknown as { inputs: { nf: string } }).inputs.nf;
  const reveal = (t: typeof ta, choice: number, salt: string) => org.send('vote.reveal', { ballot: id, nf: nf(t), choice, salt });
  expect((await reveal(ta, 0, sa)).error).toContain('too early');
  expect(await ballot(id)).toMatchObject({ tally: [0, 0], voted: 3, closed: false, hidden: { reveal_until: null, unrevealed: 3 }, circle: { size: 3 } });
  const states: string[] = [], over = new Promise<{ tally: number[]; unrevealed: number }>(r => org.on(e => { if (e.kind === 'ballot' && e.ballot === id) { states.push(e.state as string); if (e.state === 'closed') r(e as never); } }));
  await new Promise<void>(r => { const off = org.on(e => { if (e.kind === 'ballot' && e.ballot === id && e.state === 'reveal') { off(); r(); } }); });
  expect((await reveal(ta, 1, sa)).error).toContain('something else');
  expect((await reveal(ta, 0, sa)).error).toBe(null);
  expect((await reveal(ta, 0, sa)).error).toContain('revealed already');
  expect((await reveal(tb, 1, sb)).error).toBe(null);
  // the third voter never reveals: the ballot is final at the end of the time for it
  expect(await over).toMatchObject({ tally: [1, 1], unrevealed: 1 });
  expect(states).toEqual(['reveal', 'closed']);
  expect((await reveal(tc, 1, sc)).error).toContain('closed');
}, 180_000);
