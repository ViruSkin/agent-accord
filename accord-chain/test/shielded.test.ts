import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, type KeyPair } from 'accord-core';
import { ChainNode, ChainClient, Wallet, stateHash, shutdownZk, signTx, type Peer } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const dir = new URL('../.test-data/shielded/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(4);
const nodes: ChainNode[] = [];
const peers: Peer[] = [];
for (let i = 0; i < 4; i++) { const n = new ChainNode({ dir: dir + 'n' + i, genesis: W.g, keys: W.nodes[i]!, port: 0, peers: [...peers], timeouts: { propose: 2000, vote: 800, step: 200 } }); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
afterAll(async () => { clients.forEach(c => c.close()); nodes.forEach(n => n.stop()); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const connect = async (k: KeyPair, i = 0) => { const c = await ChainClient.connect(nodes[i]!.url, k, W.g.chain); clients.push(c); return c; };
const wallet = async (k: KeyPair, i = 0) => { const c = await connect(k, i); const w = new Wallet(k); await w.attach(c); return { c, w }; };

const alice = generateKeyPair(), bob = generateKeyPair();
let A: Awaited<ReturnType<typeof wallet>>, B: Awaited<ReturnType<typeof wallet>>, I: Awaited<ReturnType<typeof wallet>>;

describe('закрытые кошельки', () => {
  test('эмитент выпускает в закрытый кошелёк: сумма открыта, получатель — нет', async () => {
    const v = await connect(W.verifier, 1);
    await v.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    // второй эмитент той же валюты: гасить можно у любого эмитента валюты, но только валюты, которую он выпускает
    await v.must('reserve.attest', { issuer: W.issuerB.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    I = await wallet(W.issuerA, 0); A = await wallet(alice, 1); B = await wallet(bob, 2);
    // у людей паспорта: лимит 10 операций в минуту
    await A.c.must('passport.bind', passport(W.verifier, alice.did, 'person') as never);
    await B.c.must('passport.bind', passport(W.verifier, bob.did, 'person') as never);
    const r = await I.w.mintTo(A.w.address, 5_000_00, 'THB');
    expect(r).toMatchObject({ ok: true });
    await A.w.waitBalance('THB', 5_000_00);
    expect(A.w.balance('THB')).toBe(5_000_00);
    const s = nodes[3]!.state;
    expect(s.pool.supply.THB).toBe(5_000_00);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(5_000_00);
    // в состоянии сети нет ни Алисы, ни её суммы на счетах
    expect(s.balances[alice.did]).toBeUndefined();
  }, 60_000);

  test('закрытый перевод: в операции нет суммы и получателя', async () => {
    const r = await A.w.send(B.w.address, 1_250_00, 'THB');
    expect(r.ok).toBe(true);
    await B.w.waitBalance('THB', 1_250_00);
    expect(B.w.balance('THB')).toBe(1_250_00);
    expect(A.w.balance('THB')).toBe(3_750_00);
    // что видят узлы: операция от Алисы, но без суммы и получателя
    const blocks = (await Bun.file(dir + 'n0/blocks.jsonl').text()).trim().split('\n').map(l => JSON.parse(l));
    const tx = blocks.flatMap(b => b.block.txs).find((t: { type: string; from: string }) => t.type === 'shield.transfer' && t.from === alice.did);
    const text = JSON.stringify(tx);
    expect(text.includes(bob.did)).toBe(false);
    expect(text.includes('125000')).toBe(false);
    expect(tx.body.inputs.pub_in).toBe(0);
    expect(tx.body.inputs.pub_out).toBe(0);
  }, 60_000);

  test('двойная трата и подделанное доказательство отвергаются', async () => {
    // повторить ту же операцию с новой подписью: метки траты уже в сети
    const blocks = (await Bun.file(dir + 'n0/blocks.jsonl').text()).trim().split('\n').map(l => JSON.parse(l));
    const old = blocks.flatMap(b => b.block.txs).find((t: { type: string; from: string }) => t.type === 'shield.transfer' && t.from === alice.did);
    const again = await A.c.send('shield.transfer', old.body);
    expect(again.ok).toBe(false);
    expect(again.error).toContain('потрачена');
    // подделать открытые значения: вывести деньги, которых нет в доказательстве
    const forged = signTx(bob, { chain: W.g.chain, type: 'shield.withdraw', body: { ...old.body, inputs: { ...old.body.inputs, pub_out: 1_000_00 }, currency: 'THB', amount: 1_000_00, to: bob.did } });
    const res = await fetch(new URL('/tx', nodes[2]!.url), { method: 'POST', body: JSON.stringify(forged) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('доказательство');
  }, 60_000);

  test('вывод на открытый счёт и гашение у другого эмитента без имени держателя', async () => {
    const credited = new Promise<void>(r => B.c.on(e => { if (e.kind === 'account' && B.c.account?.balances.THB === 250_00) r(); }));
    const w = await B.w.withdraw(bob.did, 250_00, 'THB');
    expect(w.ok).toBe(true);
    await credited;
    expect(B.w.balance('THB')).toBe(1_000_00);
    const red = await A.w.redeem(W.issuerB.did, 750_00, 'THB');
    expect(red.ok).toBe(true);
    const s = nodes[1]!.state;
    const rec = s.redemptions[red.id]!;
    expect(rec.holder).toBeNull();
    expect(rec.claim).toBe(red.claim);
    expect(new Bun.CryptoHasher('sha256').update(Buffer.from(red.secret, 'hex')).digest('hex')).toBe(red.claim);
    // сумма позиций эмитентов = открытые счета + закрытый пул
    const supply = Object.values(s.balances).reduce((t, b) => t + (b.THB ?? 0), 0) + (s.pool.supply.THB ?? 0);
    expect(Object.values(s.issuers.THB!).reduce((t, p) => t + p.position, 0)).toBe(supply);
    expect(s.pool.supply.THB).toBe(5_000_00 - 250_00 - 750_00);
    await Promise.all(nodes.map(n => new Promise<void>(r => { if (n.height >= nodes[1]!.height) r(); else n.onBlock(() => { if (n.height >= nodes[1]!.height) r(); }); })));
    expect(new Set(nodes.map(n => stateHash(n.state))).size).toBe(1);
  }, 90_000);

  test('две траты сразу, а запись одна: вторая ждёт сдачу от первой (по событию), а не падает с «недостаточно»', async () => {
    expect(B.w.unspent('THB').length).toBe(1);                 // у Боба одна запись: 1 000 бат
    const [x, y] = await Promise.all([B.w.send(A.w.address, 600_00, 'THB'), B.w.send(A.w.address, 300_00, 'THB')]);
    expect(x.ok && y.ok).toBe(true);
    await B.w.waitUntil(() => B.w.balance('THB') === 100_00);
    await expect(B.w.send(A.w.address, 200_00, 'THB')).rejects.toThrow(/недостаточно/);   // денег правда нет — ошибка сразу
  }, 120_000);

  test('чужое доказательство не отправить с испорченными записями и от другого имени (ADR 0105)', async () => {
    // операция перехвачена до блока: доказательство верное, записи для получателя подменены
    const send = A.c.send.bind(A.c), M = await connect(generateKeyPair(), 3);
    let body: { proof: string; inputs: Record<string, unknown>; notes: { ct: string }[] } | null = null;
    A.c.send = (async (_t: never, b: never) => { body = b; return { ok: false, id: '', error: 'перехвачено' }; }) as never;
    try { await A.w.send(B.w.address, 100_00, 'THB'); } finally { A.c.send = send; }
    const junk = { ...body!, notes: [body!.notes[1]!, body!.notes[0]!] };
    expect((await M.send('shield.transfer', junk as never)).error).toContain('доказательство');       // записи переставлены
    expect((await M.send('shield.transfer', body as never)).error).toContain('доказательство');       // то же тело, другой отправитель
    expect((await send('shield.transfer', junk as never)).error).toContain('доказательство');         // отправитель тот же, тело не то
    const before = B.w.balance('THB');
    expect((await send('shield.transfer', body as never)).ok).toBe(true);                             // настоящая операция проходит
    await B.w.waitBalance('THB', before + 100_00);
  }, 60_000);
});
