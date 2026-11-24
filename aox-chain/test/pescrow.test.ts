import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, signFact, hashId, type KeyPair } from 'aox-core';
import { ChainNode, ChainClient, Wallet, commitAmount, stateHash, shutdownZk, type Peer, type PlanPublic, type LineOpening } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const dir = new URL('../.test-data/pescrow/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(4);
const nodes: ChainNode[] = [];
const peers: Peer[] = [];
for (let i = 0; i < 4; i++) { const n = new ChainNode({ dir: dir + 'n' + i, genesis: W.g, keys: W.nodes[i]!, port: 0, peers: [...peers], timeouts: { propose: 2000, vote: 800, step: 200 } }); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
afterAll(async () => { clients.forEach(c => c.close()); nodes.forEach(n => n.stop()); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const connect = async (k: KeyPair, i = 0) => { const c = await ChainClient.connect(nodes[i]!.url, k, W.g.chain); clients.push(c); return c; };
const wallet = async (k: KeyPair, i = 0) => { const c = await connect(k, i); const w = new Wallet(k); await w.attach(c); return { c, w }; };
/** Дождаться события закрытого эскроу у клиента (по подписке). */
const when = (c: ChainClient, kind: string, index?: number) => new Promise<void>(r => c.on(e => { const ch = e.change as { kind: string; index?: number } | undefined; if (e.kind === 'pescrow' && ch?.kind === kind && (index === undefined || ch.index === index)) r(); }));

const alice = generateKeyPair(), shop = generateKeyPair(), courier = generateKeyPair();
let A: Awaited<ReturnType<typeof wallet>>, S: Awaited<ReturnType<typeof wallet>>, C: Awaited<ReturnType<typeof wallet>>;

const plan = (ms: number): PlanPublic => ({ payer: 'buyer',
  payouts: [
    { to: 'seller', amount_from: { fact: 'picked', by: 'seller', field: 'amount' }, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms } }] } },
    { to: 'carrier', release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms } }] } },
  ],
  refund_all: { all: [{ deadline: { ms: 1500 } }, { not: { fact: 'handed_over', by: 'seller' } }] } });

/** Одноразовые ключи ролей сделки: в сети нет did участников. */
async function deal() {
  const kb = generateKeyPair(), ks = generateKeyPair(), kc = generateKeyPair();
  const [cb, cs, cc] = await Promise.all([connect(kb, 1), connect(ks, 2), connect(kc, 3)]);
  return { kb, ks, kc, cb, cs, cc, keys: { buyer: kb.did, seller: ks.did, carrier: kc.did }, id: hashId({ deal: crypto.randomUUID() }) };
}
const lineCm = (id: string, i: number) => nodes[0]!.state.pescrows[id]!.lines[i]!.cm;

describe('закрытое эскроу: забирает тот, кому положено', () => {
  test('покупка весового товара: блокировка, факты, выплата по сроку; узлы не видят сумм и людей', async () => {
    const v = await connect(W.verifier, 1);
    await v.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const I = await wallet(W.issuerA, 0);
    A = await wallet(alice, 1); S = await wallet(shop, 2); C = await wallet(courier, 3);
    await A.c.must('passport.bind', passport(W.verifier, alice.did, 'person') as never);
    expect((await I.w.mintTo(A.w.address, 2_000_00, 'THB')).ok).toBe(true);
    await A.w.waitBalance('THB', 2_000_00);

    const d = await deal();
    const lock = await A.w.lockEscrow(d.cb, { escrow: d.id, plan: plan(1500), keys: d.keys, currency: 'THB', lines: [{ cap: 1_500_00, to: S.w.address }, { cap: 80_00, to: C.w.address }] });
    expect(lock.ok).toBe(true);
    expect(A.w.balance('THB')).toBe(420_00);
    // получатели проверяют, что деньги для них действительно заблокированы
    const [os, oc] = lock.openings as [LineOpening, LineOpening];
    expect(Wallet.checkOpening(os, lineCm(d.id, 0))).toBe(true);
    expect(Wallet.checkOpening(oc, lineCm(d.id, 1))).toBe(true);
    expect(Wallet.checkOpening({ ...os, cap: 1_600_00 }, lineCm(d.id, 0))).toBe(false);
    // в сети: ни сумм, ни did людей
    const e = nodes[2]!.state.pescrows[d.id]!;
    const text = JSON.stringify(e);
    for (const x of [alice.did, shop.did, courier.did, '150000', '8000']) expect(text.includes(x)).toBe(false);

    // магазин собрал на ฿1 420 (сумма скрыта в факте), передал; курьер довёз; покупатель молчит
    const amt = commitAmount(1_420_00);
    await d.cs.must('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'picked', data: { amount: amt.cm } }) as never });
    await d.cs.must('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'handed_over' }) as never });
    const released0 = when(d.cs, 'released', 0), released1 = when(d.cc, 'released', 1);
    await d.cc.must('shield.escrow.fact', { fact: signFact(d.kc, { agreement: d.id as never, role: 'carrier', event: 'delivered' }) as never });
    await Promise.all([released0, released1]);       // срок наступил сам — блок без операций

    // забрать раньше времени или чужим способом нельзя; правильно — можно
    const wrong = await Wallet.claimLine(d.cs, { opening: os, lineCm: lineCm(d.id, 0), mode: 0 });   // без суммы из факта
    expect(wrong.ok).toBe(false);
    expect(await Wallet.claimLine(d.cs, { opening: os, lineCm: lineCm(d.id, 0), mode: 0, src: amt })).toMatchObject({ ok: true });
    expect((await Wallet.claimLine(d.cc, { opening: oc, lineCm: lineCm(d.id, 1), mode: 0 })).ok).toBe(true);
    const again = await Wallet.claimLine(d.cc, { opening: oc, lineCm: lineCm(d.id, 1), mode: 0 });
    expect(again.error).toContain('уже забрали');

    await S.w.waitBalance('THB', 1_420_00); await C.w.waitBalance('THB', 80_00); await A.w.waitBalance('THB', 500_00);
    expect(S.w.balance('THB')).toBe(1_420_00);
    expect(C.w.balance('THB')).toBe(80_00);
    expect(A.w.balance('THB')).toBe(500_00);       // 420 сдачи + 80 разницы за вес
    expect(nodes[1]!.state.pescrows[d.id]!.state).toBe('closed');
  }, 120_000);

  test('магазин не отдал товар — по сроку всё возвращается покупателю', async () => {
    const d = await deal();
    const lock = await A.w.lockEscrow(d.cb, { escrow: d.id, plan: plan(3600_000), keys: d.keys, currency: 'THB', lines: [{ cap: 300_00, to: S.w.address }, { cap: 50_00, to: C.w.address }] });
    expect(lock.ok).toBe(true);
    expect(A.w.balance('THB')).toBe(150_00);
    const r0 = when(d.cb, 'refundable', 0), r1 = when(d.cb, 'refundable', 1);
    await Promise.all([r0, r1]);
    // получатель не может забрать возвратную строку как выплату
    expect((await Wallet.claimLine(d.cs, { opening: lock.openings[0]!, lineCm: lineCm(d.id, 0), mode: 0 })).ok).toBe(false);
    for (const op of lock.openings) expect((await Wallet.claimLine(d.cb, { opening: op, lineCm: lineCm(d.id, op.index), mode: 1 })).ok).toBe(true);
    await A.w.waitBalance('THB', 500_00);
    expect(A.w.balance('THB')).toBe(500_00);
    await Promise.all(nodes.map(n => new Promise<void>(r => { if (n.height >= nodes[0]!.height) r(); else n.onBlock(() => { if (n.height >= nodes[0]!.height) r(); }); })));
    expect(new Set(nodes.map(n => stateHash(n.state))).size).toBe(1);
  }, 120_000);
});
