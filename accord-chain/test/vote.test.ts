// Тайное голосование (spec 12 §Тайное голосование, ADR 0100): голос — от одноразового ключа с меткой паспорта из
// списка сети (схема person). Один паспорт — один голос в голосовании; кто как голосовал, не видно; итог — в момент срока.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair } from 'accord-core';
import { ChainNode, ChainClient, Wallet, shutdownZk } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const dir = new URL('../.test-data/vote/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const clients: ChainClient[] = [];
afterAll(async () => { clients.forEach(c => c.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const connect = async (k: KeyPair) => { const c = await ChainClient.connect(node.url, k, W.g.chain); clients.push(c); return c; };
const voter = async () => { const k = generateKeyPair(), c = await connect(k), w = new Wallet(k); await w.attach(c); expect((await w.enroll(passport(W.verifier, k.did, 'person'))).error ?? null).toBe(null); return { k, c, w }; };
const ballot = async (id: string) => (await fetch(new URL(`/ballot?id=${encodeURIComponent(id)}`, node.url))).json() as Promise<{ tally: number[]; closed: boolean; voted: number }>;

test('голосование: один паспорт — один голос, голос не назван, выбор не переставить, после срока — нет', async () => {
  const org = await connect(generateKeyPair());
  const id = hashId({ ballot: crypto.randomUUID() });
  const closeAt = Date.now() + 25_000;
  expect((await org.send('vote.open', { ballot: id, title: 'Где поставить детскую площадку?', options: ['у школы', 'в парке'], close_at: closeAt })).error).toBe(null);
  expect((await org.send('vote.open', { ballot: id, title: 'ещё раз', options: ['a', 'b'], close_at: closeAt })).error).toContain('уже есть');
  const [a, b, c] = await Promise.all([voter(), voter(), voter()]);
  const tx = await a.w.voteTx(id, 1);
  expect(tx.from).not.toBe(a.k.did);
  expect(JSON.stringify(tx).includes(a.k.did)).toBe(false);
  expect((await a.c.sendTx(tx)).error).toBe(null);
  // тот же паспорт ещё раз — нет, даже за другой вариант и с другим ключом
  expect((await a.c.sendTx(await a.w.voteTx(id, 0))).error).toContain('уже голосовал');
  // голос, переставленный на другой вариант, — метка не к этому выбору
  const t2 = await b.w.voteTx(id, 0);
  const moved = { ...t2, body: { ...(t2.body as object), choice: 1 } };
  expect((await b.c.sendTx(moved as never)).error).toBeTruthy();
  expect((await b.c.sendTx(t2)).error).toBe(null);
  expect((await c.c.sendTx(await c.w.voteTx(id, 1))).error).toBe(null);
  expect(await ballot(id)).toMatchObject({ tally: [1, 2], voted: 3, closed: false });
  // срок вышел — итог окончательный, новых голосов нет
  await new Promise(r => setTimeout(r, Math.max(0, closeAt - Date.now() + 3000)));
  const late = await voter();
  expect((await late.c.sendTx(await late.w.voteTx(id, 0))).error).toContain('закрыто');
  expect(await ballot(id)).toMatchObject({ tally: [1, 2], closed: true });
}, 180_000);
