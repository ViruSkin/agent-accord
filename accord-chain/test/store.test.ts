// A wallet reads every note once in its life (ADR 0179): a restart reads only what is new, a damaged or lost file is made good from the network
import { afterAll, expect, test } from 'bun:test';
import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPair, type KeyPair } from 'accord-core';
import { ChainClient, ChainNode, Party, shutdownZk } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/store/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1), node = new ChainNode({ dir: dir + 'node', genesis: W.g, keys: W.nodes[0]!, port: 0, peers: [] });
const open = (keys: KeyPair, name: string) => Party.open({ dir: dir + name, keys, url: node.url, chain: W.g.chain });
const parties: Party[] = [];
afterAll(async () => { for (const p of parties) p.close(); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });

// which notes are read from the history
const read: [number, number][] = [], notes = ChainClient.prototype.notes;
ChainClient.prototype.notes = function (from, to) { read.push([from, to]); return notes.call(this, from, to); };
const reads = async (f: () => Promise<Party>) => { read.length = 0; const p = await f(); return { p, read: read.filter(([a, b]) => b > a) }; };

test('a restart, a torn file, a lost file, another history, a long disconnection', async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier'), ka = generateKeyPair(), kb = generateKeyPair(), pool = dir + 'a/pool.jsonl';
  parties.push(issuer, verifier);
  await verifier.client.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  let a = await open(ka, 'a'), b = await open(kb, 'b');
  parties.push(b);
  await issuer.wallet.mintTo(a.address, 100, 'THB'); await issuer.wallet.mintTo(b.address, 7, 'THB');
  await a.wallet.waitBalance('THB', 100); await b.wallet.waitBalance('THB', 7);
  a.close();
  const size = a.client.pool.outputs.length;
  expect(readFileSync(pool, 'utf8')).not.toContain('"note"');

  // while it was away
  await issuer.wallet.mintTo(a.address, 20, 'THB');
  let r = await reads(() => open(ka, 'a')); a = r.p;
  expect(a.wallet.balance('THB')).toBe(120);
  expect(r.read.length).toBe(1);
  expect(r.read[0]![0]).toBeGreaterThan(0);                                     // the first note is not read again
  expect(r.read[0]![1]).toBe(a.client.pool.outputs.length);
  expect(a.client.pool.outputs.length).toBeGreaterThan(size);
  a.close();
  r = await reads(() => open(ka, 'a')); r.p.close();
  expect(r.read).toEqual([]);
  expect(r.p.wallet.balance('THB')).toBe(120);

  // the power went off in the middle of a line
  appendFileSync(pool, '{"o":[{"index":');
  r = await reads(() => open(ka, 'a')); r.p.close();
  expect(r.p.wallet.balance('THB')).toBe(120);
  expect(readFileSync(pool, 'utf8').endsWith('\n')).toBe(true);

  // the files are lost: everything from the keys and the network
  for (const f of readdirSync(dir + 'a')) if (/^(pool|wallet)/.test(f)) rmSync(dir + 'a/' + f);
  r = await reads(() => open(ka, 'a')); r.p.close();
  expect(r.read[0]![0]).toBe(0);
  expect(r.p.wallet.balance('THB')).toBe(120);

  // what is kept is not the network's history
  const lines = readFileSync(pool, 'utf8').trim().split('\n'), last = JSON.parse(lines.at(-1)!) as { o: { cm: string }[] };
  last.o.at(-1)!.cm = '0x' + '1'.repeat(64);
  writeFileSync(pool, [...lines.slice(0, -1), JSON.stringify(last)].join('\n') + '\n');
  r = await reads(() => open(ka, 'a')); a = r.p; parties.push(a);
  expect(a.wallet.balance('THB')).toBe(120);

  // a disconnection longer than the node remembers events for
  const c = a.client as unknown as { ws: WebSocket; reconnect(n: number): void }, back = c.reconnect.bind(a.client);
  let resume = () => {};
  const gone = new Promise<void>(ok => { c.reconnect = n => { resume = () => back(n); ok(); }; });
  c.ws.close(); await gone;
  await issuer.wallet.mintTo(a.address, 30, 'THB');
  (node as unknown as { recent: unknown[] }).recent.length = 0;
  resume();
  await a.wallet.waitBalance('THB', 150);
  // the tree is whole: the money can be spent
  expect((await a.wallet.send(b.address, 150, 'THB')).ok).toBe(true);
  await b.wallet.waitBalance('THB', 157);
}, 110_000);
