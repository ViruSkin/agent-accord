// A light wallet (spec 12 §Light wallet, ADR 0180): notes from whoever made them, paths by whole chunks, deals by groups; the node does not see which ones are ours
import { afterAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair } from 'accord-core';
import { ChainNode, CHUNK, LeafAbsent, LightTrees, NoteTree, Party, groupHash, groupOf, groupBits, hex, leafBytes, shutdownZk, treePart, type DealEvent, type NoteSlip, type PlanPublic } from '../src/index.ts';
import { passport, personAnchor, world } from './helpers.ts';

const dir = new URL('../.test-data/light/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1), node = new ChainNode({ dir: dir + 'node', genesis: W.g, keys: W.nodes[0]!, port: 0, peers: [] });
const parties: Party[] = [];
const open = async (keys: KeyPair, name: string, light = false) => { const p = await Party.open({ dir: dir + name, keys, url: node.url, chain: W.g.chain, ...(light ? { light: { bits: 10 } } : {}) }); parties.push(p); return p; };
afterAll(async () => { for (const p of parties) p.close(); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
/** What is asked of the node. */
const asked: string[] = [], plain = globalThis.fetch;
globalThis.fetch = ((u: string | URL | Request, o?: RequestInit) => { asked.push(decodeURIComponent(String(u))); return plain(u, o); }) as typeof fetch;

test('a chunk of a tree: the same paths as over all the leaves, a wrong leaf and a wrong node are noticed', async () => {
  const tree = new NoteTree(), n = CHUNK + 300, leaf = (i: number) => BigInt(i) * 1_000_003n + 7n;
  for (let i = 0; i < n; i++) tree.set(i, leaf(i));
  let lie = false, served = 0;
  const s = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url), q = u.searchParams;
    if (u.pathname === '/tree') { const p = treePart((l, i) => tree.at(l, i), tree.leaves.length, tree.root, q.get('chunks')!.split(',').map(Number)); if (lie) p.chunks['0']!.up[3] = hex(5n); return Response.json(p); }
    served++;
    const c = Number(q.get('chunk')) * CHUNK;
    return new Response(leafBytes(tree.leaves.slice(c + Number(q.get('from')), c + CHUNK).map(x => hex(x))) as Uint8Array<ArrayBuffer>);
  } });
  const t = new LightTrees(s.url.href, async key => key[1] === hex(tree.root));
  const at = [0, 777, CHUNK - 1, CHUNK, n - 1], r = await t.paths('notes', at.map(i => ({ index: i, leaf: leaf(i) })));
  expect(r.root).toBe(tree.root);
  at.forEach((i, k) => expect(r.paths[k]).toEqual(tree.path(i).path));
  expect(r.low.map(x => !!x)).toEqual([true, true, true, false, false]);       // a whole chunk does not change any more
  for (let i = n; i < n + 260; i++) tree.set(i, leaf(i));
  served = 0;
  const later = await t.paths('notes', [{ index: 777, leaf: leaf(777), low: r.low[1] }, { index: n - 1, leaf: leaf(n - 1) }]);
  expect(later.paths).toEqual([tree.path(777).path, tree.path(n - 1).path]);
  expect(served).toBe(1);                                                        // only the chunk that has grown
  await expect(t.paths('notes', [{ index: 5, leaf: leaf(6) }])).rejects.toThrow(LeafAbsent);
  await expect(t.paths('notes', [{ index: n + 260, leaf: 1n }])).rejects.toThrow(LeafAbsent);
  lie = true;
  await expect(t.paths('notes', [{ index: 5, leaf: leaf(5) }])).rejects.toThrow('does not match its root');
  s.stop(true);
  expect([groupBits(0), groupBits(1_000_000), groupBits(8 * 2 ** 20), groupBits(3e11)]).toEqual([0, 0, 1, 16]);
}, 60_000);

test('a payment, a deal, an absence, the keys alone; the node is never asked about one note or one deal', async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier'), S = await open(generateKeyPair(), 'shop');
  await verifier.client.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  const ka = generateKeyPair(), kb = generateKeyPair();
  let A = await open(ka, 'a', true), B = await open(kb, 'b', true);
  asked.length = 0;

  // it learns of a payment from whoever has paid, and finds the note itself
  const m = await issuer.wallet.mintTo(A.address, 500, 'THB'), slip = m.slip!;
  expect(A.wallet.balance('THB')).toBe(0);
  for (const bad of [{ ...slip, value: 5000 }, { ...slip, index: slip.index + 1 }, { ...slip, rho: slip.cm }] as NoteSlip[]) expect(await A.receive(bad)).toBe(false);
  expect(await B.receive(slip)).toBe(false);
  expect(await A.receive(slip)).toBe(true); expect(await A.receive(slip)).toBe(true);
  expect(A.wallet.balance('THB')).toBe(500);

  // the limit by passport, a payment without a name; the change is known at once
  expect((await A.wallet.enroll(passport(W.verifier, ka.did, 'person', { anchor_network: personAnchor('a') }))).error ?? null).toBe(null);
  expect(A.wallet.anonymous).toBe(true);
  const paid = await A.wallet.send(B.address, 120, 'THB');
  expect(paid.error).toBe(null);
  expect(A.wallet.balance('THB')).toBe(380);
  expect(await B.receive(paid.slip!)).toBe(true);
  expect(B.wallet.balance('THB')).toBe(120);

  // a deal: a light buyer, a light carrier, a shop that follows everything; many others in the network
  const deal = async (name: string, lines: [number, Party][]) => {
    const id = hashId({ deal: crypto.randomUUID() }), roles = ['seller', 'carrier'].slice(0, lines.length), kb = A.dealKey(`o-${name}`), keys: Record<string, string> = { buyer: kb.did };
    A.bind(`o-${name}`, id);
    lines.forEach(([, p], i) => { keys[roles[i]!] = p.dealKey(`q-${name}`).did; p.bind(`q-${name}`, id); });
    const plan: PlanPublic = { payer: 'buyer', payouts: roles.map(to => ({ to, ...(to === 'seller' ? { amount_from: { fact: 'picked', by: 'seller', field: 'amount' } } : {}), release: { fact: 'received', by: 'buyer' } })), refund_all: { deadline: { ms: 3600_000 } } } as PlanPublic;
    const r = await A.lock(id, { plan, keys: keys as never, currency: 'THB', lines: lines.map(([cap, p]) => ({ cap, to: p.address })) });
    expect(r.error).toBe(null);
    return id;
  };
  const line = when(B, e => e.kind === 'line'), id = await deal('one', [[100, S], [30, B]]);
  expect((await line).line!.opening!.cap).toBe(30);
  expect(A.wallet.balance('THB')).toBe(250);
  const over = when(A, e => e.escrow === id && e.kind === 'closed');
  expect((await S.fact(id, 'seller', 'picked', {}, { amount: { value: 90, to: [S.did, A.did] } })).error).toBe(null);
  expect((await A.fact(id, 'buyer', 'received')).error).toBe(null);
  await over;
  await B.wallet.waitBalance('THB', 150); await S.wallet.waitBalance('THB', 90); await A.wallet.waitBalance('THB', 260);      // the rest was given back by the shop's claim

  // a deal nobody of ours takes part in is not told
  const heard: unknown[] = [], off = B.client.on(e => { if (e.kind === 'pescrow') heard.push(e.id); });
  let other = ''; do other = hashId({ deal: crypto.randomUUID() }); while (groupOf(groupHash(other), 10) === groupOf(groupHash(id), 10));
  await issuer.receive(slip);
  expect(heard).toEqual([]); off();

  // away while the deal goes on to its end
  const second = await deal('two', [[50, S]]);
  expect((await S.fact(second, 'seller', 'picked', {}, { amount: { value: 20, to: [S.did, A.did] } })).error).toBe(null);
  const done = when(S, e => e.escrow === second && e.kind === 'closed'), fact = A.fact(second, 'buyer', 'received');
  await fact; const used = (A.wallet as unknown as { used: unknown }).used; A.close(); await done; await S.idle();
  A = await open(ka, 'a', true);
  await A.wallet.waitBalance('THB', 240);
  expect(A.wallet.balance('THB')).toBe(240);
  await A.wallet.enroll(passport(W.verifier, ka.did, 'person', { anchor_network: personAnchor('a') }));
  (A.wallet as unknown as { used: unknown }).used = used;                      // the same minute: these places are taken

  // a connection that broke for longer than the node remembers
  const third = await deal('three', [[40, B]]), c = B.client as unknown as { ws: WebSocket; reconnect(n: number): void }, back = c.reconnect.bind(B.client);
  let resume = () => {};
  const gone = new Promise<void>(ok => { c.reconnect = n => { resume = () => back(n); ok(); }; });
  await B.caughtUp(); c.ws.close(); await gone;
  expect((await A.fact(third, 'buyer', 'received')).error).toBe(null);
  (node as unknown as { recent: unknown[] }).recent.length = 0;
  resume();
  await B.wallet.waitBalance('THB', 190);

  // a vote by the roll of people
  const ballot = hashId({ ballot: crypto.randomUUID() });
  expect((await S.client.send('vote.open', { ballot, title: 'A new bench?', options: ['yes', 'no'], close_at: Date.now() + 60_000 })).error).toBe(null);
  expect((await A.vote(ballot, 0)).error).toBe(null);

  // nothing but whole chunks and groups has been asked for
  expect(asked.filter(u => /\/pool|\/roll|cm=|ids=/.test(u) && !u.includes('/tree'))).toEqual([]);
  expect(asked.some(u => u.includes('/tree/leaves?of=notes')) && asked.some(u => u.includes('of=members')) && asked.some(u => u.includes('of=people'))).toBe(true);

  // neither files nor a copy: everything from the keys
  A.close();
  rmSync(dir + 'a', { recursive: true });
  A = await open(ka, 'a', true);
  expect(A.wallet.balance('THB')).toBe(0);
  await A.restore();
  expect(A.wallet.balance('THB')).toBe(200);
  const all = await A.wallet.send(S.address, 200, 'THB');
  expect(all.error).toBe(null);
  await S.wallet.waitBalance('THB', 310);
}, 400_000);
