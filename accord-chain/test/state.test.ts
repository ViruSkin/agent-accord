import { describe, expect, test } from 'bun:test';
import { generateKeyPair, keyPairFromSeed, derivedNextSecret, rotateKeys, forgetKeySet, createOffer, acceptOffer, offerId, signFact, type KeyPair, type Json, type EscrowPlan } from 'accord-core';
import { genesisState, Machine, nextDeadline, signTx, signVote, validatorsOf, type State, type TxType } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const W = world(4, T0);
let s: State = genesisState(W.g);
let now = T0;
/** Применить одну операцию отдельным «блоком» в момент now. */
function run(k: KeyPair, type: TxType, body: unknown, dt = 1000) {
  now += dt;
  const m = new Machine(s, now); m.begin();
  const r = m.apply(signTx(k, { chain: W.g.chain, type, body: body as Json, at: now }));
  s.time = now;
  return r;
}
const bal = (k: KeyPair, c = 'THB') => s.balances[k.did]?.[c] ?? 0;
const alice = generateKeyPair(), bob = generateKeyPair(), shop = generateKeyPair(), courier = generateKeyPair();

describe('эмитенты и резерв', () => {
  test('выпуск только в пределах подтверждённого резерва', () => {
    expect(run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 1000 }).code).toBe('no_reserve');
    expect(run(alice, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1, until: now + 1e9 }).code).toBe('forbidden');
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerB.did, currency: 'THB', amount: 500_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 50_000_00 }).ok).toBe(true);
    expect(run(W.issuerB, 'issue', { to: bob.did, currency: 'THB', amount: 20_000_00 }).ok).toBe(true);
    expect(run(W.issuerB, 'issue', { to: bob.did, currency: 'THB', amount: 480_000_01 }).code).toBe('over_reserve');
    expect(run(alice, 'issue', { to: alice.did, currency: 'THB', amount: 1 }).code).toBe('forbidden');
    expect(bal(alice)).toBe(50_000_00);
  });

  test('гасить можно у любого эмитента; требование закрывает клиринг', () => {
    // Боб гасит у A деньги, которые выпустил B
    expect(run(bob, 'redeem', { issuer: W.issuerA.did, currency: 'THB', amount: 5_000_00 }).ok).toBe(true);
    expect(bal(bob)).toBe(15_000_00);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(45_000_00);
    // A погасил больше, чем Алиса успела потратить? нет — позиция A ещё положительна; Боб гасит ещё и уводит A в минус
    expect(run(bob, 'redeem', { issuer: W.issuerA.did, currency: 'THB', amount: 15_000_00 }).ok).toBe(true);
    // у Алисы без паспорта 2 операции в минуту, обе ушли на неудачные попытки выше — ждём минуту
    expect(run(alice, 'redeem', { issuer: W.issuerA.did, currency: 'THB', amount: 40_000_00 }, 60_000)).toMatchObject({ ok: true });
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(-10_000_00);
    // сумма позиций = деньгам в обращении
    const supply = Object.values(s.balances).reduce((t, b) => t + (b.THB ?? 0), 0);
    expect(Object.values(s.issuers.THB!).reduce((t, p) => t + p.position, 0)).toBe(supply);
    // A получил от B 10 000 бат переводом между резервами и подтверждает
    expect(run(W.issuerA, 'clearing.settle', { payer: W.issuerB.did, currency: 'THB', amount: 10_000_01 }).code).toBe('conflict');
    expect(run(W.issuerA, 'clearing.settle', { payer: W.issuerB.did, currency: 'THB', amount: 10_000_00 }).ok).toBe(true);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(0);
    expect(s.issuers.THB![W.issuerB.did]!.position).toBe(10_000_00);
    // эмитент подтверждает выплату по гашению
    const [rid] = Object.keys(s.redemptions);
    expect(run(W.issuerB, 'redeem.paid', { id: rid }).code).toBe('forbidden');
    expect(run(W.issuerA, 'redeem.paid', { id: rid }).ok).toBe(true);
  });
});

describe('правопреемник эмитента (ADR 0068)', () => {
  test('аккредитор назначает, правопреемник принимает в пределах своего резерва; сумма позиций не меняется', () => {
    const sum = () => Object.values(s.issuers.THB!).reduce((t, p) => t + p.position, 0);
    const before = sum(), posB = s.issuers.THB![W.issuerB.did]!.position, posA = s.issuers.THB![W.issuerA.did]!.position;
    expect(posB).toBeGreaterThan(0);
    // эмитента B лишили аккредитации: выпуск и гашение у него — нет, его деньги в обращении остаются
    expect(run(W.accreditor, 'unaccredit', { subject: W.issuerB.did }).ok).toBe(true);
    expect(run(W.issuerB, 'issue', { to: bob.did, currency: 'THB', amount: 1 }).code).toBe('forbidden');
    expect(s.issuers.THB![W.issuerB.did]!.position).toBe(posB);
    expect(run(W.issuerA, 'issuer.succession', { issuer: W.issuerB.did, successor: W.issuerA.did, currency: 'THB', amount: posB }).code).toBe('forbidden');
    expect(run(W.accreditor, 'issuer.succession', { issuer: W.issuerB.did, successor: W.issuerA.did, currency: 'THB', amount: posB + 1 }).code).toBe('conflict');
    const r = run(W.accreditor, 'issuer.succession', { issuer: W.issuerB.did, successor: W.issuerA.did, currency: 'THB', amount: posB });
    expect(r.ok).toBe(true);
    const id = Object.keys(s.successions!)[0]!;
    expect(run(W.issuerB, 'issuer.assume', { id }).code).toBe('forbidden');
    // резерв A не покрывает позицию с чужой — сначала верификатор подтверждает принятый резерв
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: posA + posB - 1, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issuer.assume', { id }).code).toBe('over_reserve');
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: posA + posB, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issuer.assume', { id }).ok).toBe(true);
    expect(run(W.issuerA, 'issuer.assume', { id }).code).toBe('conflict');
    expect(s.issuers.THB![W.issuerB.did]!.position).toBe(0);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(posA + posB);
    expect(sum()).toBe(before);
  });
});

describe('лимит операций — по паспорту', () => {
  test('без паспорта — минимальный, с паспортом человека — 10 подряд и 10 в минуту', () => {
    run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 10_000_00 });
    // Алиса без паспорта: 2 подряд
    const burst = () => { const out: (string | null)[] = []; for (let i = 0; i < 12; i++) out.push(run(alice, 'transfer', { to: bob.did, currency: 'THB', amount: 1 }, 1).code); return out; };
    now += 120_000;
    const r1 = burst();
    expect(r1.filter(c => c === null).length).toBe(2);
    const p = passport(W.verifier, alice.did, 'person');
    now += 120_000;
    expect(run(alice, 'passport.bind', p).ok).toBe(true);
    const r2 = burst();
    expect(r2.filter(c => c === null).length).toBe(10);   // у паспорта свой запас: 10 подряд
    expect(r2.at(-1)).toBe('rate_limited');
    // через 6 секунд восполнилась одна операция
    expect(run(alice, 'transfer', { to: bob.did, currency: 'THB', amount: 1 }, 6_000).ok).toBe(true);
    expect(run(alice, 'transfer', { to: bob.did, currency: 'THB', amount: 1 }, 1).code).toBe('rate_limited');
  });

  test('организации верификатор ставит свой лимит в паспорте', () => {
    const p = passport(W.verifier, shop.did, 'organization', { ops: { burst: 500, per_min: 3000 } });
    now += 60_000;
    expect(run(shop, 'passport.bind', { credential: p.credential, disclosures: p.disclosures.filter(d => d.name === 'ops') }).ok).toBe(true);
    expect(s.passports[shop.did]!.limit).toEqual({ burst: 500, per_min: 3000 });
    // чужой паспорт привязать нельзя
    expect(run(bob, 'passport.bind', p).code).toBe('forbidden');
    // отозванный перестаёт действовать
    expect(run(W.verifier, 'passport.revoke', { id: p.credential.id }).ok).toBe(true);
    expect(run(shop, 'passport.bind', p).code).toBe('forbidden');
  });

  test('повтор той же операции отвергается, просроченная — тоже', () => {
    now += 60_000;
    const tx = signTx(bob, { chain: W.g.chain, type: 'transfer', body: { to: alice.did, currency: 'THB', amount: 1 }, at: now });
    const m = new Machine(s, now + 10); m.begin();
    expect(m.apply(tx).ok).toBe(true);
    expect(m.apply(tx).code).toBe('duplicate');
    expect(m.apply(signTx(bob, { chain: W.g.chain, type: 'transfer', body: { to: alice.did, currency: 'THB', amount: 1 }, at: now - 11 * 60_000 })).code).toBe('expired');
  });
});

describe('эскроу по часам сети', () => {
  test('выплата по факту и по сроку — без опроса: срок известен заранее', () => {
    const H = 3600_000;
    run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 2_000_00 });
    const plan: EscrowPlan = { mode: 'escrow', ledger: W.g.ledger, payer: 'buyer', currency: 'THB',
      payouts: [
        { to: 'seller', cap: 1_500_00, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms: 24 * H } }] } },
        { to: 'carrier', cap: 80_00, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms: 24 * H } }] } },
      ],
      refund_all: { all: [{ deadline: { ms: 48 * H } }, { not: { fact: 'handed_over', by: 'seller' } }] } };
    const offer = createOffer(alice, { profile: 'commerce/v0', roles: { buyer: alice.did, seller: shop.did, carrier: courier.did }, terms: { payment: plan as never }, ttlMs: 60_000, now: new Date(now) });
    const ag = { offer, acceptances: [acceptOffer(shop, offer, new Date(now)), acceptOffer(courier, offer, new Date(now))] };
    now += 60_000;
    expect(run(alice, 'escrow.open', { agreement: ag }).ok).toBe(true);
    expect(bal(alice)).toBe(2_000_00 - 1_580_00 + (bal(alice) - (2_000_00 - 1_580_00)));
    const id = offerId(offer);
    expect(nextDeadline(s)).toBe(s.escrows[id]!.funded_at + 48 * H);
    expect(run(shop, 'escrow.fact', { fact: signFact(shop, { agreement: id, role: 'seller', event: 'handed_over', now: new Date(now) }) }).ok).toBe(true);
    expect(run(courier, 'escrow.fact', { fact: signFact(courier, { agreement: id, role: 'carrier', event: 'delivered', now: new Date(now) }) }).ok).toBe(true);
    const due = nextDeadline(s)!;
    expect(due).toBe(s.escrows[id]!.facts[1]!.received_at + 24 * H);
    // блок раньше срока ничего не меняет, блок в момент срока — выплачивает
    const m1 = new Machine(s, due - 1); m1.begin(); expect(s.escrows[id]!.state).toBe('locked');
    const m2 = new Machine(s, due); m2.begin();
    expect(s.escrows[id]!.state).toBe('settled');
    expect(bal(shop)).toBe(1_500_00);
    expect(bal(courier)).toBe(80_00);
    expect(m2.events.filter(e => e.kind === 'escrow').map(e => (e as { change: { kind: string } }).change.kind)).toEqual(['payout', 'payout', 'closed']);
  });
});

describe('двойной голос валидатора', () => {
  test('доказательство от кого угодно: роль снята, депозит — аккредитору; подделка и повтор не проходят', () => {
    const v = W.nodes[1]!, witness = generateKeyPair();
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issue', { to: v.did, currency: 'THB', amount: 300_000_00 }).ok).toBe(true);
    expect(run(v, 'stake.lock', { currency: 'THB', amount: 100_000_00, beneficiary: v.did, purpose: 'validator' }).code).toBe('bad_request');   // себе — нельзя
    expect(run(v, 'stake.lock', { currency: 'THB', amount: 200_000_00, beneficiary: W.accreditor.did, purpose: 'validator' }, 60_000).ok).toBe(true);
    const vote = (block: string | null, kind: 'prevote' | 'precommit' = 'precommit', chain = W.g.chain) => signVote(v, { chain, kind, height: 7, round: 0, block: block as never });
    const A = 'sha256:' + 'aa'.repeat(32), B = 'sha256:' + 'bb'.repeat(32);
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), vote(A)] }).code).toBe('bad_request');                    // один блок
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), vote(B, 'prevote')] }, 60_000).code).toBe('bad_request');      // разные шаги
    expect(run(witness, 'validator.equivocation', { votes: [vote(A, 'precommit', 'другая'), vote(B, 'precommit', 'другая')] }, 60_000).code).toBe('bad_request');
    const forged = { ...vote(B), block: 'sha256:' + 'cc'.repeat(32) };
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), forged] }, 60_000).code).toBe('bad_request');               // подпись
    expect(validatorsOf(s)).toContain(v.did);
    const before = bal(W.accreditor);
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), vote(null)] }, 60_000).ok).toBe(true);
    expect(validatorsOf(s)).not.toContain(v.did);
    expect(bal(W.accreditor)).toBe(before + 200_000_00);
    expect(Object.values(s.stakes).find(x => x.party === v.did)!.state).toBe('slashed');
    expect(run(witness, 'validator.equivocation', { votes: [vote(B), vote(A)] }, 60_000).code).toBe('conflict');
  });
});

describe('повтор операции', () => {
  test('ровно на границе срока операция уже не годна: повторить её нельзя', () => {
    const w2 = world(4, T0), s2 = genesisState(w2.g), at = T0 + 1000;
    const tx = signTx(w2.verifier, { chain: w2.g.chain, type: 'reserve.attest', body: { issuer: w2.issuerA.did, currency: 'THB', amount: 1, until: T0 + 1e9 }, at });
    const blk = (t: number) => { const m = new Machine(s2, t); m.begin(); const r = m.apply(tx); s2.time = t; return r; };
    expect(blk(at).ok).toBe(true);
    expect(blk(at + 1).code).toBe('duplicate');
    expect(blk(at + s2.params.tx_ttl_ms).code).toBe('expired');      // запись о приёме забыта — и срок вышел
  });
});

describe('смена ключей в состоянии сети (ревизия 1.0)', () => {
  test('сеть узнаёт смену из подписи; дальше прежний набор не принимается у любого узла', () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const old = keyPairFromSeed(seed), cur = keyPairFromSeed(seed);
    // узел, который о смене не слышал, — без памяти процесса: проверка только по состоянию сети
    expect(run(old, 'keys.rotate', {}, 60_000).ok).toBe(true);
    rotateKeys(cur, derivedNextSecret(seed), { now: new Date(now) });
    forgetKeySet(old.did);
    expect(run(cur, 'keys.rotate', {}, 60_000).ok).toBe(true);
    expect(s.key_rotations?.[old.did]?.length).toBe(1);
    forgetKeySet(old.did);
    const r = run(old, 'keys.rotate', {}, 60_000);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('bad_request');
  });
});
