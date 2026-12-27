import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, signFact, signMeeting, hashId, type KeyPair, type Json } from 'accord-core';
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

const alice = generateKeyPair(), shop = generateKeyPair(), courier = generateKeyPair(), arbiter = generateKeyPair(), insurer = generateKeyPair();
let A: Awaited<ReturnType<typeof wallet>>, S: Awaited<ReturnType<typeof wallet>>, C: Awaited<ReturnType<typeof wallet>>, I: Awaited<ReturnType<typeof wallet>>;

const plan = (ms: number): PlanPublic => ({ payer: 'buyer',
  payouts: [
    { to: 'seller', amount_from: { fact: 'picked', by: 'seller', field: 'amount' }, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms } }] } },
    { to: 'carrier', release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms } }] } },
  ],
  refund_all: { all: [{ deadline: { ms: 6000 } }, { not: { fact: 'handed_over', by: 'seller' } }] } });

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
    I = await wallet(W.issuerA, 0);
    A = await wallet(alice, 1); S = await wallet(shop, 2); C = await wallet(courier, 3);
    await A.c.must('passport.bind', passport(W.verifier, alice.did, 'person') as never);
    expect((await I.w.mintTo(A.w.address, 2_000_00, 'THB')).ok).toBe(true);
    await A.w.waitBalance('THB', 2_000_00);

    const d = await deal();
    const lock = await A.w.lockEscrow(d.kb, { escrow: d.id, plan: plan(1500), keys: d.keys, currency: 'THB', lines: [{ cap: 1_500_00, to: S.w.address }, { cap: 80_00, to: C.w.address }] });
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
    // сумму называют один раз: сменить её под конец срока возражения сеть не даст (ADR 0106)
    expect((await d.cs.send('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'picked', data: { amount: commitAmount(1_500_00).cm } }) as never })).error).toMatch(/уже названа/);
    await d.cs.must('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'handed_over' }) as never });
    const released0 = when(d.cs, 'released', 0), released1 = when(d.cc, 'released', 1);
    await d.cc.must('shield.escrow.fact', { fact: signFact(d.kc, { agreement: d.id as never, role: 'carrier', event: 'delivered' }) as never });
    await Promise.all([released0, released1]);       // срок наступил сам — блок без операций

    // забрать раньше времени или чужим способом нельзя; правильно — можно
    const wrong = await S.w.claimLine(d.ks, { opening: os, line: 0, mode: 0 });   // без суммы из факта
    expect(wrong.ok).toBe(false);
    expect(await S.w.claimLine(d.ks, { opening: os, line: 0, mode: 0, src: amt })).toMatchObject({ ok: true });
    expect((await C.w.claimLine(d.kc, { opening: oc, line: 1, mode: 0 })).ok).toBe(true);
    const again = await C.w.claimLine(d.kc, { opening: oc, line: 1, mode: 0 });
    expect(again.error).toContain('уже забрали');

    await S.w.waitBalance('THB', 1_420_00); await C.w.waitBalance('THB', 80_00); await A.w.waitBalance('THB', 500_00);
    expect(S.w.balance('THB')).toBe(1_420_00);
    expect(C.w.balance('THB')).toBe(80_00);
    expect(A.w.balance('THB')).toBe(500_00);       // 420 сдачи + 80 разницы за вес
    expect(nodes[1]!.state.pescrows[d.id]!.state).toBe('closed');
  }, 120_000);

  test('магазин не отдал товар — по сроку всё возвращается покупателю', async () => {
    const d = await deal();
    const lock = await A.w.lockEscrow(d.kb, { escrow: d.id, plan: plan(3600_000), keys: d.keys, currency: 'THB', lines: [{ cap: 300_00, to: S.w.address }, { cap: 50_00, to: C.w.address }] });
    expect(lock.ok).toBe(true);
    expect(A.w.balance('THB')).toBe(150_00);
    const r0 = when(d.cb, 'refundable', 0), r1 = when(d.cb, 'refundable', 1);
    await Promise.all([r0, r1]);
    // получатель не может забрать возвратную строку как выплату
    expect((await S.w.claimLine(d.ks, { opening: lock.openings[0]!, line: 0, mode: 0 })).ok).toBe(false);
    for (const op of lock.openings) expect((await A.w.claimLine(d.kb, { opening: op, line: op.index, mode: 1 })).ok).toBe(true);
    await A.w.waitBalance('THB', 500_00);
    expect(A.w.balance('THB')).toBe(500_00);
    await Promise.all(nodes.map(n => new Promise<void>(r => { if (n.height >= nodes[0]!.height) r(); else n.onBlock(() => { if (n.height >= nodes[0]!.height) r(); }); })));
    expect(new Set(nodes.map(n => stateHash(n.state))).size).toBe(1);
  }, 120_000);

  test('спор с арбитром и страховкой: залоги сторон, решение со скрытыми суммами, платит проигравший', async () => {
    const R = await wallet(arbiter, 0), N = await wallet(insurer, 1);
    for (const [w, sum] of [[S, 200_00], [N, 2_000_00], [A, 2_000_00]] as const) expect((await I.w.mintTo(w.w.address, sum, 'THB')).ok).toBe(true);
    await S.w.waitBalance('THB', 1_420_00 + 200_00); await N.w.waitBalance('THB', 2_000_00); await A.w.waitBalance('THB', 2_500_00);
    const kb = generateKeyPair(), ks = generateKeyPair(), kc = generateKeyPair(), ka = generateKeyPair(), ki = generateKeyPair();
    const [cb, cs, cc, ca, ci] = await Promise.all([kb, ks, kc, ka, ki].map((k, i) => connect(k, i % 4))) as [ChainClient, ChainClient, ChainClient, ChainClient, ChainClient];
    const keys = { buyer: kb.did, seller: ks.did, carrier: kc.did, arbiter: ka.did, insurer: ki.did };
    const id = hashId({ deal: crypto.randomUUID() });
    const ruling = { fact: 'ruling', by: 'arbiter' };
    const ok = { any: [{ fact: 'received', by: 'buyer' }, ruling] };
    const p: PlanPublic = { payer: 'buyer',
      payouts: [
        { to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'seller' }, release: ok },
        { to: 'carrier', amount_from: { fact: 'ruling', by: 'arbiter', field: 'carrier' }, release: ok },
        { to: 'arbiter', from_deposits: true, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
        { to: 'insurer', from_deposit: 'seller', release: ok },
        { to: 'seller', from_deposit: 'insurer', amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
      ],
      refund_all: { all: [{ deadline: { ms: 3600_000 } }, { not: { fact: 'handed_over', by: 'seller' } }] },
      forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' }, dispute_event: 'dispute' };
    const before = { a: A.w.balance('THB'), s: S.w.balance('THB'), c: C.w.balance('THB'), r: R.w.balance('THB'), n: N.w.balance('THB') };

    const lk = await A.w.lockEscrow(kb, { escrow: id, plan: p, keys, currency: 'THB', lines: [{ cap: 1_500_00, to: S.w.address }, { cap: 80_00, to: C.w.address }] });
    expect(lk.ok).toBe(true);
    // магазин вносит плату арбитру и страховой взнос; страховщик — покрытие
    const ds = await S.w.depositEscrow(ks, { escrow: id, role: 'seller', currency: 'THB', lines: [{ payout: 2, cap: 100_00, to: R.w.address }, { payout: 3, cap: 30_00, to: N.w.address }] });
    expect(ds.ok).toBe(true);
    const di = await N.w.depositEscrow(ki, { escrow: id, role: 'insurer', currency: 'THB', lines: [{ payout: 4, cap: 1_500_00, to: S.w.address }] });
    expect(di.ok).toBe(true);
    // чужую выплату обеспечить нельзя
    expect((await N.w.depositEscrow(ki, { escrow: id, role: 'insurer', currency: 'THB', lines: [{ payout: 3, cap: 30_00, to: N.w.address }] })).ok).toBe(false);
    await cs.must('shield.escrow.fact', { fact: signFact(ks, { agreement: id as never, role: 'seller', event: 'handed_over' }) as never });
    // пришло не то: покупатель открывает спор и вносит плату арбитру
    const db = await A.w.depositEscrow(kb, { escrow: id, role: 'buyer', currency: 'THB', lines: [{ payout: 2, cap: 100_00, to: R.w.address }] });
    expect(db.ok).toBe(true);
    await cb.must('shield.escrow.fact', { fact: signFact(kb, { agreement: id as never, role: 'buyer', event: 'dispute' }) as never });
    // решение: магазину 0, курьеру всё, возмещения нет, платит арбитру проигравший магазин; суммы — хеши
    const zero = commitAmount(0), full = commitAmount(80_00), none = commitAmount(0);
    const released = new Promise<void>(r => { let n = 0; cb.on(e => { if (e.kind === 'pescrow' && ['released', 'refundable'].includes((e.change as { kind: string }).kind) && ++n === 6) r(); }); });
    await ca.must('shield.escrow.fact', { fact: signFact(ka, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: zero.cm, carrier: full.cm, indemnity: none.cm, forfeit: ['seller'] } }) as never });
    await released;
    const e = nodes[0]!.state.pescrows[id]!;
    expect(e.lines.map(l => l.state)).toEqual(['released', 'released', 'released', 'released', 'released', 'refundable']);
    expect(JSON.stringify(e).includes('8000')).toBe(false);
    // решение окончательно: второе сеть не принимает
    await expect(ca.must('shield.escrow.fact', { fact: signFact(ka, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: full.cm, carrier: zero.cm, indemnity: none.cm, forfeit: ['carrier'] } }) as never })).rejects.toThrow(/второе/);

    // каждый забирает своё
    const [o0, o1] = lk.openings as [LineOpening, LineOpening];
    const [ofee, oprem] = ds.openings as [LineOpening, LineOpening];
    const claims = await Promise.all([
      A.w.claimLine(kb, { opening: o0, line: 0, mode: 0, src: zero }),             // магазину 0 — остаток покупателю
      C.w.claimLine(kc, { opening: o1, line: 1, mode: 0, src: full }),
      R.w.claimLine(ka, { opening: ofee, line: 2, mode: 0 }),                       // арбитру — из залога магазина
      N.w.claimLine(ki, { opening: oprem, line: 3, mode: 0 }),
      N.w.claimLine(ki, { opening: di.openings[0]!, line: 4, mode: 0, src: none }), // возмещения нет — покрытие страховщику
      A.w.claimLine(kb, { opening: db.openings[0]!, line: 5, mode: 1 }),            // залог покупателя возвращается
    ]);
    expect(claims.map(c => c.error)).toEqual([null, null, null, null, null, null]);
    await A.w.waitBalance('THB', before.a - 80_00);
    await R.w.waitBalance('THB', 100_00); await N.w.waitBalance('THB', before.n + 30_00); await C.w.waitBalance('THB', before.c + 80_00);
    expect(A.w.balance('THB') - before.a).toBe(-80_00);
    expect(S.w.balance('THB') - before.s).toBe(-130_00);
    expect(C.w.balance('THB') - before.c).toBe(80_00);
    expect(R.w.balance('THB') - before.r).toBe(100_00);
    expect(N.w.balance('THB') - before.n).toBe(30_00);
    expect(nodes[3]!.state.pescrows[id]!.state).toBe('closed');
  }, 240_000);
});

describe('подтверждение встречи (ADR 0012)', () => {
  test('посадка с подписью пассажира: с чужой подписью факт не принимается, с подписью ключом пассажира — выплата', async () => {
    expect((await I.w.mintTo(A.w.address, 500_00, 'THB')).ok).toBe(true);
    await A.w.waitBalance('THB', 500_00);
    const kp = generateKeyPair(), kcar = generateKeyPair();
    const ccar = await connect(kcar, 2);
    const id = hashId({ deal: crypto.randomUUID() });
    const met = { cosigned: { fact: 'met', by: 'car', with: 'passenger' } };
    const p: PlanPublic = { payer: 'passenger', payouts: [{ to: 'car', release: met }], refund_all: { all: [{ deadline: { ms: 60_000 } }, { not: met }] } };
    expect((await A.w.lockEscrow(kp, { escrow: id, plan: p, keys: { passenger: kp.did, car: kcar.did }, currency: 'THB', lines: [{ cap: 300_00, to: S.w.address }] })).ok).toBe(true);
    const fact = (data: Json) => signFact(kcar, { agreement: id as never, role: 'car', event: 'met', data }) as never;
    // машина подписала «встречу» сама за пассажира — не принимается
    expect((await ccar.send('shield.escrow.fact', { fact: fact({ cosign: signMeeting(kcar, { role: 'passenger', escrow: id }) as unknown as Json }) })).ok).toBe(false);
    // токен от другой сделки — тоже
    expect((await ccar.send('shield.escrow.fact', { fact: fact({ cosign: signMeeting(kp, { role: 'passenger', escrow: hashId({ other: 1 }) }) as unknown as Json }) })).ok).toBe(false);
    expect(nodes[0]!.state.pescrows[id]!.done[0]).toBeUndefined();
    const released = when(ccar, 'released');
    expect((await ccar.send('shield.escrow.fact', { fact: fact({ cosign: signMeeting(kp, { role: 'passenger', escrow: id }) as unknown as Json }) })).ok).toBe(true);
    await released;
    expect(nodes[0]!.state.pescrows[id]!.done[0]).toBe('released');
  }, 60_000);
});
