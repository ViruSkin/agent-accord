// Группа с порогом (spec 12 §Группы, ADR 0088): организатор открывает группу одноразовым ключом и допускает в неё
// сделки, чей план на неё ссылается; в момент решения сеть считает допущенные и не возвращённые сделки.
import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair } from 'accord-core';
import { ChainNode, Party, shutdownZk, hex, randomField, type PlanPublic, type DealEvent } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/group/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
/** Эмитент с подтверждённым резервом — один на все тесты (каждый тест можно гонять отдельно). */
let issuerP: Promise<Party> | null = null;
const issuerOf = () => issuerP ??= (async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  return issuer;
})();
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });

describe('группа с порогом', () => {
  test('допускает только организатор; полная — не допускает; отказ до решения не в счёт; итог — в момент решения', async () => {
    const issuer = await issuerOf();
    const G = await open(generateKeyPair(), 'guide');
    const names = ['a', 'b', 'c', 'd', 'e'];
    const T = await Promise.all(names.map(n => open(generateKeyPair(), n)));
    for (const t of T) expect((await issuer.wallet.mintTo(t.address, 1_000_00, 'THB')).ok).toBe(true);
    for (const t of T) await t.wallet.waitBalance('THB', 1_000_00);
    const decide_at = Date.now() + 40_000;
    const g = await G.openGroup('tour-1', { min: 2, max: 3, decide_at });
    expect(g.ok).toBe(true);
    const reached = { group: { id: g.group, outcome: 'reached' as const } }, failed = { group: { id: g.group, outcome: 'failed' as const } };
    const plan: PlanPublic = { payer: 'tourist', payouts: [{ to: 'guide', release: reached }],
      refund_all: { any: [failed, { all: [{ fact: 'cancel', by: 'tourist' }, { not: reached }, { not: failed }] }] } };
    const ids: string[] = [];
    for (const [i, t] of T.entries()) {
      const kt = t.dealKey('t'), kg = G.dealKey(`d-${i}`), id = hashId({ deal: crypto.randomUUID() });
      t.bind('t', id); G.bind(`d-${i}`, id); ids.push(id);
      expect((await t.lock(id, { plan, keys: { tourist: kt.did, guide: kg.did }, currency: 'THB', lines: [{ cap: 300_00, to: G.address }] })).ok).toBe(true);
    }
    // допускает только организатор
    expect((await T[4]!.client.sendTx((await import('../src/tx.ts')).signTx(T[4]!.dealKey('t'), { chain: W.g.chain, type: 'group.join', body: { group: g.group, escrow: ids[4]! } }))).error).toContain('организатор');
    for (const i of [0, 1, 2]) expect((await G.joinGroup(g.group, ids[i]!)).error).toBe(null);
    expect((await G.joinGroup(g.group, ids[3]!)).error).toContain('полная');
    expect((await G.joinGroup(g.group, ids[0]!)).error).toContain('уже в группе');
    // a отказался до решения: ему всё назад, место освободилось — d допущен
    const aBack = when(T[0]!, e => e.escrow === ids[0] && e.kind === 'closed');
    expect((await T[0]!.fact(ids[0]!, 'tourist', 'cancel')).ok).toBe(true);
    await aBack;
    expect((await G.joinGroup(g.group, ids[3]!)).ok).toBe(true);
    // решение: b, c, d — в счёт (3 ≥ 2), их оплата организатору; e не допущен — ему назад
    const decided = when(T[1]!, e => e.escrow === ids[1] && e.kind === 'group');
    const eBack = when(T[4]!, e => e.escrow === ids[4] && e.kind === 'closed');
    expect((await decided).change).toMatchObject({ outcome: 'reached', count: 3 });
    await eBack;
    await G.wallet.waitBalance('THB', 900_00);
    for (const t of T) await t.idle();
    expect(T.map(t => t.wallet.balance('THB'))).toEqual([1_000_00, 700_00, 700_00, 700_00, 1_000_00]);
    // после решения в группу не допустить и на неё не открыть
    expect((await G.joinGroup(g.group, ids[4]!)).error).toContain('решена');
  }, 180_000);

  test('порог не набран к сроку — всем всё назад', async () => {
    const issuer = await issuerOf();
    const G = await open(generateKeyPair(), 'guide2'), t = await open(generateKeyPair(), 'solo');
    expect((await issuer.wallet.mintTo(t.address, 500_00, 'THB')).ok).toBe(true);
    await t.wallet.waitBalance('THB', 500_00);
    const g = await G.openGroup('tour-2', { min: 2, max: 10, decide_at: Date.now() + 15_000 });
    const reached = { group: { id: g.group, outcome: 'reached' as const } }, failed = { group: { id: g.group, outcome: 'failed' as const } };
    const id = hashId({ deal: crypto.randomUUID() }), kt = t.dealKey('t'), kg = G.dealKey('d');
    t.bind('t', id); G.bind('d', id);
    expect((await t.lock(id, { plan: { payer: 'tourist', payouts: [{ to: 'guide', release: reached }], refund_all: failed }, keys: { tourist: kt.did, guide: kg.did }, currency: 'THB', lines: [{ cap: 300_00, to: G.address }] })).ok).toBe(true);
    expect((await G.joinGroup(g.group, id)).ok).toBe(true);
    const ev = await when(t, e => e.escrow === id && e.kind === 'group');
    expect(ev.change).toMatchObject({ outcome: 'failed', count: 1 });
    await when(t, e => e.escrow === id && e.kind === 'closed');
    await t.wallet.waitBalance('THB', 500_00);
    expect(t.wallet.balance('THB')).toBe(500_00);
  }, 120_000);

  test('группа по сумме: доказательство без сумм, пачками; меньше порога не доказать; отказ из пачки — нужна новая', async () => {
    const issuer = await issuerOf();
    const G = await open(generateKeyPair(), 'fund-owner');
    const T = await Promise.all(['x', 'y', 'z'].map(n => open(generateKeyPair(), 'fund-' + n)));
    for (const t of T) expect((await issuer.wallet.mintTo(t.address, 1_000_00, 'THB')).ok).toBe(true);
    for (const t of T) await t.wallet.waitBalance('THB', 1_000_00);
    const g = await G.openGroup('fund-1', { min: 1, max: 100, decide_at: Date.now() + 45_000, target: 500_00, currency: 'THB' });
    expect(g.error).toBe(null);
    const reached = { group: { id: g.group, outcome: 'reached' as const } }, failed = { group: { id: g.group, outcome: 'failed' as const } };
    const plan: PlanPublic = { payer: 'backer', payouts: [{ to: 'owner', release: reached }],
      refund_all: { any: [failed, { all: [{ fact: 'cancel', by: 'backer' }, { not: reached }, { not: failed }] }] } };
    const amounts = [300_00, 250_00, 100_00], items: { escrow: string; min: number; salt: string }[] = [];
    for (const [i, t] of T.entries()) {
      const kb = t.dealKey('b'), ko = G.dealKey(`f-${i}`), id = hashId({ deal: crypto.randomUUID() }), salt = hex(randomField());
      t.bind('b', id); G.bind(`f-${i}`, id); items.push({ escrow: id, min: amounts[i]!, salt });
      expect((await t.lock(id, { plan, keys: { backer: kb.did, owner: ko.did }, currency: 'THB', lines: [{ cap: amounts[i]!, to: G.address }], cond: { min: amounts[i]!, salt } })).ok).toBe(true);
      expect((await G.joinGroup(g.group, id)).error).toBe(null);
    }
    const [x, y, z] = items as [typeof items[0], typeof items[0], typeof items[0]];
    // 300 + 100 < 500 — такое доказательство не построить
    await expect(G.proveGroupSum(g.group, [x, z], 'THB', 500_00)).rejects.toThrow();
    // приписать взносу больше: доказательство строится, но хеш условия — не тот, что у блокировки
    expect((await G.proveGroupSum(g.group, [x, { ...z, min: 300_00 }], 'THB', 500_00)).error).toContain('inputs.cond');
    expect((await G.proveGroupSum(g.group, [x, y, z], 'THB', 500_00)).error).toBe(null);
    // z отказался до решения: доказательство с ним не в счёт — новое без него (300 + 250)
    const zBack = when(T[2]!, e => e.escrow === z.escrow && e.kind === 'closed');
    expect((await T[2]!.fact(z.escrow, 'backer', 'cancel')).ok).toBe(true);
    await zBack;
    expect((await G.proveGroupSum(g.group, [x, z], 'THB', 100_00)).error).toContain('не в счёт');
    // порог пачки — от 1 до цели
    expect((await G.proveGroupSum(g.group, [x], 'THB', 0)).error).toContain('floor');
    // пачками: [x, y] ≥ 500; потом пачка 1 [y] ≥ 200 снимает пачку 0 (общая сделка) — в силе 200; пачка 0 [x] ≥ 300 — 500
    expect((await G.proveGroupSum(g.group, [x, y], 'THB', 500_00, 0)).error).toBe(null);
    expect((await G.proveGroupSum(g.group, [y], 'THB', 200_00, 1)).error).toBe(null);
    expect((await G.proveGroupSum(g.group, [x], 'THB', 300_00, 0)).error).toBe(null);
    const decided = await when(T[0]!, e => e.escrow === x.escrow && e.kind === 'group');
    expect(decided.change).toMatchObject({ outcome: 'reached', count: 2 });
    expect(decided.change.sum).toBeUndefined();
    await G.wallet.waitBalance('THB', 550_00);
    for (const t of T) await t.idle();
    expect(T.map(t => t.wallet.balance('THB'))).toEqual([700_00, 750_00, 1_000_00]);
  }, 240_000);
});
