// Перенос строки (spec 12 §Перенос строки, ADR 0094): плательщик переносит заблокированную строку в сделку, которую
// назвал факт исходной сделки (с хешем плана и ключей), — минуя кошелёк; остаток остаётся строкой в исходной.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair, type Json } from 'accord-core';
import { ChainNode, Party, shutdownZk, type PlanPublic } from '../src/index.ts';
import { moveCommit, hex, randomField } from '../src/zk.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/move/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };

test('перенос строки: только после факта, только в названную сделку с её планом; остаток — в исходной', async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [A, B, V] = await Promise.all([open(generateKeyPair(), 'a'), open(generateKeyPair(), 'b'), open(generateKeyPair(), 'v')]);
  expect((await issuer.wallet.mintTo(A.address, 1000, 'THB')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 1000);

  // исходная сделка: строка A → V, переносить можно после факта filled площадки
  const S = hashId({ deal: crypto.randomUUID() });
  A.bind('s', S); V.bind('s', S);
  const splan: PlanPublic = { payer: 'a', payouts: [{ to: 'v', release: { fact: 'forfeit', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'filled', by: 'v' } }], refund_all: { fact: 'refund', by: 'v' } };
  expect((await A.lock(S, { plan: splan, keys: { a: A.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap: 1000, to: V.address }] })).ok).toBe(true);
  // сторона видит сделку по событию сети — дождаться
  await new Promise<void>(r => { const ok = () => !!A.deal(S)?.lines[0]?.opening; const off = A.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });

  // сделка назначения: строка A → B
  const D = hashId({ deal: crypto.randomUUID() }), X = hashId({ deal: crypto.randomUUID() });
  A.bind('d', D); B.bind('d', D); A.bind('x', X);
  const dplan: PlanPublic = { payer: 'a', payouts: [{ to: 'b', release: { fact: 'ok', by: 'a' } }], refund_all: { fact: 'no', by: 'b' } };
  const dkeys = { a: A.dealKey('d').did, b: B.dealKey('d').did };
  const to = { escrow: D, plan: dplan, keys: dkeys };
  const lines = [{ payout: 0, cap: 600, to: B.address }];
  // до факта — нельзя
  expect((await A.move({ escrow: S, line: 0 }, to, lines)).error).toContain('после факта');
  expect((await V.fact(S, 'v', 'filled', { moves: [{ escrow: D, terms: hashId({ plan: dplan, keys: dkeys } as unknown as Json) }] })).ok).toBe(true);
  // сделку, которую факт не назвал, — нельзя
  expect((await A.move({ escrow: S, line: 0 }, { escrow: X, plan: dplan, keys: { a: A.dealKey('x').did, b: dkeys.b } }, lines)).error).toContain('нет в факте');
  // подменённый план (деньги — себе) — нельзя
  const selfPlan: PlanPublic = { payer: 'a', payouts: [{ to: 'b', release: { fact: 'ok', by: 'a' } }], refund_all: { fact: 'no', by: 'a' } };
  expect((await A.move({ escrow: S, line: 0 }, { escrow: D, plan: selfPlan, keys: dkeys }, lines)).error).toContain('не те');
  // как назвал факт — да
  const r = await A.move({ escrow: S, line: 0 }, to, lines);
  expect(r.error).toBe(null);
  // в назначении — 600 получателю по факту плательщика
  await new Promise<void>(res => { const off = A.on(e => { if (e.escrow === D && e.kind === 'opened') { off(); res(); } }); if (A.deal(D)) { off(); res(); } });
  expect((await A.fact(D, 'a', 'ok')).ok).toBe(true);
  await B.wallet.waitBalance('THB', 600);
  // остаток 400 — строкой в исходной: возврат плательщику
  expect((await V.fact(S, 'v', 'back')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 400);
  expect(A.wallet.balance('THB')).toBe(400);
  expect(V.wallet.balance('THB')).toBe(0);
  // строку повторно не перенести
  expect((await A.move({ escrow: S, line: 0 }, to, lines).catch(e => ({ error: (e as Error).message }))).error).toBeTruthy();
}, 300_000);

test('общая сделка: строки разных плательщиков переносятся в одну; открывает первый перенос, остальные — залогом без роли', async () => {
  const issuer = await open(W.issuerA, 'issuer2'), verifier = await open(W.verifier, 'verifier2');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [A, B, V, C, O] = await Promise.all(['pa', 'pb', 'pv', 'pc', 'po'].map(n => open(generateKeyPair(), n))) as [Party, Party, Party, Party, Party];
  for (const p of [A, B]) { expect((await issuer.wallet.mintTo(p.address, 500, 'THB')).ok).toBe(true); await p.wallet.waitBalance('THB', 500); }
  // общая сделка: исполнителю — из залогов любого, по факту организатора; плательщика с выплатами нет
  const D = hashId({ deal: crypto.randomUUID() });
  O.bind('d', D); C.bind('d', D);
  const dplan: PlanPublic = { payer: 'o', payouts: [{ to: 'c', pool: true, release: { fact: 'accepted', by: 'o' } }], refund_all: { fact: 'failed', by: 'o' } };
  const dkeys = { o: O.dealKey('d').did, c: C.dealKey('d').did };
  const terms = hashId({ plan: dplan, keys: dkeys } as unknown as Json);
  // два взноса: у каждого своя сделка с V, перенос — после факта award
  for (const [P, cap] of [[A, 300], [B, 450]] as const) {
    const S = hashId({ deal: crypto.randomUUID() });
    P.bind('s', S); V.bind('s', S);
    const splan: PlanPublic = { payer: 'p', payouts: [{ to: 'v', release: { fact: 'take', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'award', by: 'v' } }], refund_all: { fact: 'refund', by: 'v' } };
    expect((await P.lock(S, { plan: splan, keys: { p: P.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap, to: V.address }] })).ok).toBe(true);
    expect((await V.fact(S, 'v', 'award', { moves: [{ escrow: D, terms }] })).ok).toBe(true);
    P.bind('d', D);
    expect((await P.move({ escrow: S, line: 0 }, { escrow: D, plan: dplan, keys: dkeys }, [{ payout: 0, cap, to: C.address }])).error).toBe(null);
  }
  await new Promise<void>(r => { const ok = () => (O.deal(D)?.lines.length ?? 0) === 2; const off = O.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  expect((await O.fact(D, 'o', 'accepted')).ok).toBe(true);
  await C.wallet.waitBalance('THB', 750);
  expect(C.wallet.balance('THB')).toBe(750);
}, 300_000);

test('скрытый перенос: факт называет назначение хешем, строка уходит в дерево записей; перенос не называет исходную сделку; не перенёс — назад себе после срока', async () => {
  const issuer = await open(W.issuerA, 'issuer3'), verifier = await open(W.verifier, 'verifier3');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const kx = generateKeyPair();
  const [A, B, X, V, C, O] = await Promise.all(['ha', 'hb', 'hx', 'hv', 'hc', 'ho'].map(n => open(n === 'hx' ? kx : generateKeyPair(), n))) as [Party, Party, Party, Party, Party, Party];
  for (const [p, v] of [[A, 300], [B, 450], [X, 200]] as const) { expect((await issuer.wallet.mintTo(p.address, v, 'THB')).ok).toBe(true); await p.wallet.waitBalance('THB', v); }
  const D = hashId({ deal: crypto.randomUUID() });
  O.bind('d', D); C.bind('d', D);
  const dplan: PlanPublic = { payer: 'o', payouts: [{ to: 'c', pool: true, release: { fact: 'accepted', by: 'o' } }], refund_all: { fact: 'failed', by: 'o' } };
  const dkeys = { o: O.dealKey('d').did, c: C.dealKey('d').did };
  const terms = hashId({ plan: dplan, keys: dkeys } as unknown as Json), salt = hex(randomField());
  const commit = hex(moveCommit(D, terms, BigInt(salt)));
  // X — с коротким сроком; его факт называет хеш, у которого нет известного прообраза: назад себе всё равно можно: не перенесёт, заберёт себе
  const splan = (within: number): PlanPublic => ({ payer: 'p', payouts: [{ to: 'v', release: { fact: 'take', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'award', by: 'v', hidden: { within } } }], refund_all: { fact: 'refund', by: 'v' } });
  const src = new Map<Party, string>();
  for (const [P, cap] of [[A, 300], [B, 450], [X, 200]] as const) {
    const S = hashId({ deal: crypto.randomUUID() });
    src.set(P, S);
    P.bind('s', S); V.bind('s', S);
    expect((await P.lock(S, { plan: splan(P === X ? 20_000 : 600_000), keys: { p: P.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap, to: V.address }] })).ok).toBe(true);
    // факт без commit — не принимается; явный перенос скрытой выплаты — нельзя
    expect((await V.fact(S, 'v', 'award', { moves: [{ escrow: D, terms }] })).error).toContain('commit');
    expect((await V.fact(S, 'v', 'award', { moves: [{ commit: P === X ? hex(randomField()) : commit }] })).ok).toBe(true);
    await new Promise<void>(r => { const ok = () => !!P.deal(S)?.lines[0]?.hidden; const off = P.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    expect(P.deal(S)!.lines[0]!.state).toBe('claimed');
    // до срока назад — нельзя
    if (P === X) expect((await X.moveHidden({ escrow: S, line: 0 }, null, [], { back: true })).error).toContain('после срока');
  }
  const to = { escrow: D, terms, salt, plan: dplan, keys: dkeys };
  for (const [P, cap] of [[A, 300], [B, 450]] as const) {
    P.bind('d', D);
    expect((await P.moveHidden({ escrow: src.get(P)!, line: 0 }, to, [{ payout: 0, cap, to: C.address }])).error).toBe(null);
  }
  // повторно ту же строку — нельзя (метка траты)
  expect((await A.moveHidden({ escrow: src.get(A)!, line: 0 }, to, [{ payout: 0, cap: 300, to: C.address }])).error).toContain('потрачена');
  // в общей сделке две строки; перенос не называет исходную сделку
  await new Promise<void>(r => { const ok = () => (O.deal(D)?.lines.length ?? 0) === 2; const off = O.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  for (const S of src.values()) expect(JSON.stringify(O.deal(D))).not.toContain(S);
  expect((await O.fact(D, 'o', 'accepted')).ok).toBe(true);
  await C.wallet.waitBalance('THB', 750);
  expect(C.wallet.balance('THB')).toBe(750);
  // X не перенёс и выключен до срока: после запуска сторона сама находит строку и в срок забирает взнос себе
  const until = X.deal(src.get(X)!)!.lines[0]!.hidden!.until;
  X.close();
  await new Promise(r => setTimeout(r, Math.max(0, until - Date.now()) + 1000));
  const X2 = await Party.open({ dir: dir + 'hx', keys: kx, url: node.url, chain: W.g.chain });
  parties.push(X2);
  await X2.wallet.waitBalance('THB', 200);
}, 300_000);

test('сделка закрылась, пока сторона была выключена: после запуска итог приходит событием closed в replay', async () => {
  const issuer = await open(W.issuerA, 'issuer4'), verifier = await open(W.verifier, 'verifier4');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const ka = generateKeyPair();
  const [A, V] = await Promise.all([open(ka, 'ca'), open(generateKeyPair(), 'cv')]) as [Party, Party];
  expect((await issuer.wallet.mintTo(A.address, 100, 'THB')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 100);
  const S = hashId({ deal: crypto.randomUUID() });
  A.bind('s', S); V.bind('s', S);
  const plan: PlanPublic = { payer: 'a', payouts: [{ to: 'v', release: { fact: 'done', by: 'a' } }], refund_all: { fact: 'no', by: 'v' } };
  expect((await A.lock(S, { plan, keys: { a: A.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap: 100, to: V.address }] })).ok).toBe(true);
  await new Promise<void>(r => { const ok = () => !!V.deal(S)?.lines[0]?.opening; const off = V.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  expect((await A.fact(S, 'a', 'done')).ok).toBe(true);
  A.close();
  // V забирает выплату — сделка закрывается без A
  await V.wallet.waitBalance('THB', 100);
  await new Promise<void>(r => { const ok = () => !!V.deal(S)?.closed; const off = V.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  const A2 = await Party.open({ dir: dir + 'ca', keys: ka, url: node.url, chain: W.g.chain });
  parties.push(A2);
  const seen: string[] = [];
  A2.replay(e => { if (e.escrow === S) seen.push(e.kind); });
  expect(seen).toEqual(['closed']);
  expect(A2.missedClosure(S)).toMatchObject({ agreement: S });
}, 120_000);

test('трата по доверенности: получатель строки тратит её в названную сделку; деньги и возвраты — плательщика, больше строки — нельзя', async () => {
  const issuer = await open(W.issuerA, 'issuer5'), verifier = await open(W.verifier, 'verifier5');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [P, R, S] = await Promise.all(['sp-p', 'sp-r', 'sp-s'].map(n => open(generateKeyPair(), n))) as [Party, Party, Party];
  expect((await issuer.wallet.mintTo(P.address, 1000, 'THB')).ok).toBe(true);
  await P.wallet.waitBalance('THB', 1000);
  const seen = (p: Party, escrow: string, ok: () => boolean) => new Promise<void>(r => { const off = p.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });

  // средства по доверенности: P кладёт 100 на имя R; R тратит только переносом в сделки, P закрывает — остаток назад
  const A = hashId({ deal: crypto.randomUUID() });
  P.bind('a', A); R.bind('a', A);
  const aplan: PlanPublic = { payer: 'principal', payouts: [{ to: 'representative', release: { fact: 'give', by: 'principal' }, move: { fact: 'spend', by: 'representative', delegate: true } }],
    refund_all: { fact: 'close', by: 'principal' } };
  expect((await P.lock(A, { plan: aplan, keys: { principal: P.dealKey('a').did, representative: R.dealKey('a').did }, currency: 'THB', lines: [{ cap: 100, to: R.address }] })).ok).toBe(true);
  await P.wallet.waitBalance('THB', 900);
  await seen(R, A, () => !!R.deal(A)?.lines[0]?.opening);

  // покупка: R — покупатель, S — продавец; сделку R открывает тратой из средств P
  const D = hashId({ deal: crypto.randomUUID() });
  R.bind('d', D); S.bind('d', D);
  const dplan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'ok', by: 'buyer' } }], refund_all: { fact: 'cancel', by: 'seller' } };
  const dkeys = { buyer: R.dealKey('d').did, seller: S.dealKey('d').did };
  const to = { escrow: D, plan: dplan, keys: dkeys };
  expect((await R.fact(A, 'representative', 'spend', { moves: [{ escrow: D, terms: hashId({ plan: dplan, keys: dkeys } as unknown as Json) }] })).ok).toBe(true);
  // перенос плательщика (не трата) R не сделать: строку внёс не он
  await expect(R.move({ escrow: A, line: 0 }, to, [{ payout: 0, cap: 30, to: S.address }])).rejects.toThrow('тот, кто её внёс');
  // больше строки — нельзя
  await expect(R.spend({ escrow: A, line: 0 }, to, [{ payout: 0, cap: 130, to: S.address }])).rejects.toThrow('потратить');
  expect((await R.spend({ escrow: A, line: 0 }, to, [{ payout: 0, cap: 30, to: S.address }])).error).toBe(null);
  await seen(S, D, () => !!S.deal(D)?.lines[0]?.opening);
  // строку назначения видит и плательщик P — возврат по ней его
  await seen(P, D, () => !!P.deal(D)?.lines[0]?.opening);
  expect(P.deal(D)!.lines[0]!.opening!.payer.owner).toBe(P.address.owner);
  // продавец отменил — 30 вернулись P, не R
  expect((await S.fact(D, 'seller', 'cancel')).ok).toBe(true);
  await P.wallet.waitBalance('THB', 930);
  expect(R.wallet.balance('THB')).toBe(0);

  // ещё раз: остаток 70 — строка 1 средств (снова по факту spend); выплата продавцу — его
  const D2 = hashId({ deal: crypto.randomUUID() });
  R.bind('d2', D2); S.bind('d2', D2);
  const d2keys = { buyer: R.dealKey('d2').did, seller: S.dealKey('d2').did };
  await seen(R, A, () => !!R.deal(A)?.lines[1]?.opening);
  expect(R.deal(A)!.lines[1]!.opening!.cap).toBe(70);
  expect((await R.fact(A, 'representative', 'spend', { moves: [{ escrow: D2, terms: hashId({ plan: dplan, keys: d2keys } as unknown as Json) }] })).ok).toBe(true);
  expect((await R.spend({ escrow: A, line: 1 }, { escrow: D2, plan: dplan, keys: d2keys }, [{ payout: 0, cap: 50, to: S.address }])).error).toBe(null);
  await seen(R, D2, () => !!R.deal(D2));
  expect((await R.fact(D2, 'buyer', 'ok')).ok).toBe(true);
  await S.wallet.waitBalance('THB', 50);

  // P закрыл средства — остаток 20 назад P
  await seen(P, A, () => !!P.deal(A)?.lines[2]?.opening);
  expect((await P.fact(A, 'principal', 'close')).ok).toBe(true);
  await P.wallet.waitBalance('THB', 950);
  expect([P.wallet.balance('THB'), R.wallet.balance('THB'), S.wallet.balance('THB')]).toEqual([950, 0, 50]);
}, 300_000);
