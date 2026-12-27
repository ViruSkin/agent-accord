// Эталонные примеры сети Accord (spec 12), часть 2: живая сеть из четырёх узлов в одном процессе.
// Закрытые кошельки и доказательства, анонимный отправитель, закрытое эскроу со спором, билет скрытого отзыва, копии для
// аудита, документы, правопреемник эмитента, смена ключей, двойной голос валидатора. Пишет accord-protocol/test-vectors/v0/chain-run.json. Запуск: bun run gen-vectors:run
// Доказательства случайны: перезапуск даёт другой файл с теми же проверками. Выпущенный файл не перегенерируют.
import { rmSync, readFileSync } from 'node:fs';
import { keyPairFromSeed, fromHex, toHex, hashId, signFact, rotateKeys, derivedNextSecret, signQuote, dealKeyBinding, type KeyPair, type Json, type HashId } from 'accord-core';
import { newTicketSecret } from '../src/review-hidden.ts';
import { ChainNode, ChainClient, Wallet, DEFAULT_PARAMS, genesisState, verifyBlock, blockId, txId, stateLeaves, leafHash, keyPath, stateProof, signVote,
  commitAmount, shutdownZk, txProofOk, needsProof, type Genesis, type Peer, type PlanPublic, type LineOpening, type Block, type State } from '../src/index.ts';
import { issueCredential, auditTagKey } from 'accord-core';

const out = new URL('../../accord-protocol/test-vectors/v0/chain-run.json', import.meta.url);
const dir = new URL('../.test-data/vectors-run/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const seed = (n: number) => fromHex(n.toString(16).padStart(2, '0').repeat(32));
const K = (n: number) => keyPairFromSeed(seed(n));
const row = (name: string, n: number, k: KeyPair) => ({ name, seed_hex: toHex(seed(n)), did: k.did });
const YEAR = 365 * 86_400_000, T0 = Date.now();
const names = ['accreditor', 'ledger', 'validator_1', 'validator_2', 'validator_3', 'validator_4', 'issuer', 'verifier', 'alice', 'bob', 'stranger',
  'auditor_1', 'auditor_2', 'auditor_3', 'buyer_key', 'seller_key', 'arbiter_key', 'issuer_2', 'seller'];
const ks = names.map((_, i) => K(0xe0 + i));
const [accreditor, ledger, v1, v2, v3, v4, issuer, verifier, alice, bob, stranger, au1, au2, au3, kb, kSel, ka, issuer2, seller] = ks as KeyPair[];
const g: Genesis = { v: 0, chain: 'accord-vectors-run', ledger: ledger!.did, time: T0, accreditors: [accreditor!.did],
  accreditations: [...[v1, v2, v3, v4].map(k => ({ subject: k!.did, roles: ['validator'], until: T0 + YEAR })),
    { subject: issuer!.did, roles: ['issuer'], until: T0 + YEAR }, { subject: verifier!.did, roles: ['verifier'], until: T0 + YEAR }],
  audit: { jurisdictions: [{ code: 'XX', members: [au1, au2, au3].map((k, i) => ({ did: k!.did, name: 'орган ' + (i + 1), keyset: k!.keyset })), k: 2, currencies: ['THB'] }] },
  params: DEFAULT_PARAMS };

const nodes: ChainNode[] = [], peers: Peer[] = [];
for (let i = 0; i < 4; i++) { const n = new ChainNode({ dir: dir + 'n' + i, genesis: g, keys: [v1, v2, v3, v4][i]!, port: 0, peers: [...peers], timeouts: { propose: 1500, vote: 800, step: 200 } }); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
const connect = async (k: KeyPair, i = 0) => { const c = await ChainClient.connect(nodes[i % 4]!.url, k, g.chain); clients.push(c); return c; };
// ключи метки операций (spec 11 §Поиск по человеку) — прямо от органов примера, без их серверов
const wallet = async (k: KeyPair, i = 0) => { const c = await connect(k, i); const w = new Wallet(k); w.tagKeySource = async () => [au1, au2, au3].map(a => auditTagKey(a!, k.did)); await w.attach(c); return { c, w }; };
const ok = <T extends { ok: boolean; error?: string | null }>(what: string, r: T): T => { if (!r.ok) throw new Error(what + ': ' + r.error); console.log('✓', what); return r; };
const passport = (subject: string, kind: 'person' | 'organization', claims: Record<string, unknown> = {}) =>
  issueCredential(verifier!, { subject: subject as never, kind, claims: { human: true, ...claims } as never, ttlMs: YEAR });

const story: string[] = [];
const step = async <T extends { ok: boolean; error?: string | null }>(what: string, p: Promise<T>) => { const r = ok(what, await p); story.push(what); return r; };

const V = await connect(verifier!, 1), Acc = await connect(accreditor!, 2), St = await connect(stranger!, 3);
await step('резерв эмитента', V.send('reserve.attest', { issuer: issuer!.did, currency: 'THB', amount: 10_000_000, until: T0 + YEAR }));
await step('аккредитация второго эмитента', Acc.send('accredit', { subject: issuer2!.did, roles: ['issuer'], until: T0 + YEAR }));
const I = await wallet(issuer!, 0), A = await wallet(alice!, 1), B = await wallet(bob!, 2), S = await wallet(kSel, 3), R = await wallet(ka!, 0);
await step('паспорт Боба привязан', B.c.send('passport.bind', passport(bob!.did, 'person') as never));
await step('паспорт Алисы привязан', A.c.send('passport.bind', passport(alice!.did, 'person') as never));
await step('паспорт Алисы — в списке анонимного лимита', A.w.enroll(passport(alice!.did, 'person', { ops: { burst: 5, per_min: 5 } })));
await step('выпуск в закрытый кошелёк Алисы', I.w.mintTo(A.w.address, 2_000_00, 'THB'));
await A.w.waitBalance('THB', 2_000_00);
await step('закрытый перевод Бобу без имени отправителя', A.w.send(B.w.address, 300_00, 'THB'));
await B.w.waitBalance('THB', 300_00);
await step('Боб выводит на открытый счёт', B.w.withdraw(bob!.did, 100_00, 'THB'));
await step('Боб вносит обратно в закрытый кошелёк', B.w.deposit(40_00, 'THB'));
const red = await step('Боб гасит закрыто у эмитента', B.w.redeem(issuer!.did, 20_00, 'THB'));
await step('эмитент подтвердил выплату по гашению', I.c.send('redeem.paid', { id: (red as unknown as { id: string }).id }));

// закрытое эскроу со спором: суммы и люди скрыты, решение арбитра — скрытыми суммами
const keys = { buyer: kb!.did, seller: kSel!.did, arbiter: ka!.did };
const [cb, cs, ca] = await Promise.all([connect(kb!, 1), connect(kSel!, 2), connect(ka!, 3)]);
const id = hashId({ deal: 'vectors-run' });
const ruling = { fact: 'ruling', by: 'arbiter' };
const plan: PlanPublic = { payer: 'buyer',
  payouts: [
    { to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'seller' }, release: { any: [{ fact: 'received', by: 'buyer' }, ruling] } },
    { to: 'arbiter', from_deposits: true, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
  ],
  refund_all: { all: [{ deadline: { ms: 3_600_000 } }, { not: { fact: 'handed_over', by: 'seller' } }] },
  forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' }, dispute_event: 'dispute' };
await step('выпуск продавцу на залог', I.w.mintTo(S.w.address, 100_00, 'THB'));
await S.w.waitBalance('THB', 100_00);
const lk = await step('покупатель блокирует оплату в закрытом эскроу', A.w.lockEscrow(kb!, { escrow: id, plan, keys, currency: 'THB', lines: [{ cap: 500_00, to: S.w.address }] }));
const ds = await step('продавец вносит залог — плату арбитру', S.w.depositEscrow(kSel!, { escrow: id, role: 'seller', currency: 'THB', lines: [{ payout: 1, cap: 50_00, to: R.w.address }] }));
await step('факт продавца «передал»', cs.send('shield.escrow.fact', { fact: signFact(kSel!, { agreement: id as never, role: 'seller', event: 'handed_over' }) as never }));
const db = await step('покупатель вносит залог и открывает спор', A.w.depositEscrow(kb!, { escrow: id, role: 'buyer', currency: 'THB', lines: [{ payout: 1, cap: 50_00, to: R.w.address }] }));
await step('факт покупателя «спор»', cb.send('shield.escrow.fact', { fact: signFact(kb!, { agreement: id as never, role: 'buyer', event: 'dispute' }) as never }));
const part = commitAmount(300_00);
await step('решение арбитра: продавцу 300, платит проигравший продавец', ca.send('shield.escrow.fact', { fact: signFact(ka!, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: part.cm, forfeit: ['seller'] } }) as never }));
const second = await ca.send('shield.escrow.fact', { fact: signFact(ka!, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: commitAmount(0).cm, forfeit: ['buyer'] } }) as never });
if (second.ok) throw new Error('второе решение принято'); story.push('второе решение арбитра — отказ (conflict)');
const [o0] = lk.openings as [LineOpening];
await step('выплата продавцу по решению, остаток — покупателю', A.w.claimLine(kb!, { opening: o0, line: 0, mode: 0, src: part }));
await step('арбитру — из залога продавца', R.w.claimLine(ka!, { opening: (ds.openings as LineOpening[])[0]!, line: 1, mode: 0 }));
await step('залог покупателя возвращается', A.w.claimLine(kb!, { opening: (db.openings as LineOpening[])[0]!, line: 2, mode: 1 }));

// билет скрытого отзыва (ADR 0064): сделка закрыта, покупатель вносит лист в дерево продавца; продавец связан со своим
// ключом сделки привязкой из котировки (deal_key_proof) — кто покупатель, сеть не знает
const sq = signQuote(seller!, { to: alice!.did, profile: 'vectors/v0', request: {}, terms: { deal_key: kSel!.did }, ttlMs: 3_600_000 });
const ticket = newTicketSecret();
await step('билет скрытого отзыва о продавце', cb.send('review.ticket', { escrow: id, role: 'buyer', subject_role: 'seller', subject: seller!.did, link: dealKeyBinding(sq) as unknown as Json, secret_hash: ticket.secret_hash }));
const again = await cb.send('review.ticket', { escrow: id, role: 'buyer', subject_role: 'seller', subject: seller!.did, link: dealKeyBinding(sq) as unknown as Json, secret_hash: newTicketSecret().secret_hash });
if (again.ok) throw new Error('второй билет принят'); story.push('второй билет той же роли — отказ (conflict)');

// документы: выдача, передача, погашение
const tag = hashId({ doc: 'vectors-run' }), use = hashId({ use: 'vectors-run' });
await step('документ зарегистрирован при выдаче', I.c.send('document.register', { tag, holder: alice!.did, transfers: 1 }));
await step('документ передан Бобу', A.c.send('document.transfer', { tag, issuer: issuer!.did, to: bob!.did }));
await step('документ погашен', B.c.send('document.use', { tag: use }));
// правопреемник эмитента (ADR 0068): аккредитор передаёт часть обязательств, правопреемник принимает в пределах резерва
await step('резерв второго эмитента', V.send('reserve.attest', { issuer: issuer2!.did, currency: 'THB', amount: 1_000_000, until: T0 + YEAR }));
const succ = await step('аккредитор назначил правопреемника эмитента', Acc.send('issuer.succession', { issuer: issuer!.did, successor: issuer2!.did, currency: 'THB', amount: 500_00 }));
const I2 = await connect(issuer2!, 1);
await step('правопреемник принял обязательства', I2.send('issuer.assume', { id: (succ as unknown as { id: string }).id }));
await step('выдавший отозвал документ по метке статуса', I.c.send('document.revoke', { tag: hashId({ status: 'vectors-run' }) }));

await step('верификатор отозвал паспорт', V.send('passport.revoke', { id: passport(stranger!.did, 'person').credential.id }));

// двойной голос: депозит валидатора, два голоса за разные блоки на одном шаге
const W4 = await connect(v4!, 3);
await step('открытый выпуск валидатору 4', I.c.send('issue', { currency: 'THB', amount: 1_000_00, to: v4!.did }));
await step('депозит валидатора 4 в пользу аккредитора', W4.send('stake.lock', { currency: 'THB', amount: 500_00, beneficiary: accreditor!.did, purpose: 'validator' }));
const vote = (b: string) => signVote(v4!, { chain: g.chain, kind: 'precommit', height: 1_000_000, round: 0, block: hashId({ b }) });
await step('двойной голос валидатора 4: роль снята, депозит изъят', St.send('validator.equivocation', { votes: [vote('a'), vote('b')] } as unknown as Json));

// смена ключей: сеть узнаёт о ней из подписи новым набором и записывает в состояние (лист key_rotation)
rotateKeys(stranger!, derivedNextSecret(seed(0xe0 + names.indexOf('stranger'))), { now: new Date() });
await step('посторонний сменил ключи и объявил сети', St.send('keys.rotate', {}));

// дождаться, пока узел 0 исполнит всё, и остановить сеть
await new Promise(r => setTimeout(r, 4000));
const height = nodes[0]!.state.height;
clients.forEach(c => c.close()); nodes.forEach(n => n.stop());
const lines = readFileSync(dir + 'n0/blocks.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l).block as Block).filter(b => b.height <= height);

// исполнить от генезиса, как это сделает независимая реализация: сначала доказательства, потом блок
let s: State = genesisState(g);
const blocks: unknown[] = [];
for (const b of lines) {
  const proven = new Set<HashId>();
  for (const t of b.txs) if (needsProof(t) && await txProofOk(t)) proven.add(txId(t));
  const r = verifyBlock(s, b, b.time, x => proven.has(x));
  if (!r.ok) throw new Error('блок ' + b.height + ': ' + r.error);
  blocks.push({ height: b.height, block_id: blockId(b), block: b, results: r.exec.results.map(x => ({ id: x.id, type: b.txs.find(t => txId(t) === x.id)!.type, ok: x.ok, code: x.code })), state_root: b.state });
  s = r.exec.state;
}
const leaves = stateLeaves(s);
const kinds = [...new Set(leaves.map(l => String((l.k as unknown[])[0])))].sort();
const sample = kinds.map(kd => leaves.find(l => String((l.k as unknown[])[0]) === kd)!).map(l => ({ ...l, path_hex: toHex(keyPath(l.k)), hash_hex: toHex(leafHash(l)) }));
const pick = (kd: string) => leaves.find(l => String((l.k as unknown[])[0]) === kd)!.k as unknown[];
await Bun.write(out, JSON.stringify({
  description: 'Accord: сеть Accord, живая сеть из 4 узлов — закрытые кошельки, анонимный отправитель, закрытое эскроу со спором, билет скрытого отзыва, копии для аудита, документы, правопреемник эмитента, смена ключей, двойной голос. См. spec/12-network.md',
  keys: names.map((n, i) => row(n, 0xe0 + i, ks[i]!)),
  genesis: g,
  story,
  checks: ['исполнить все блоки по порядку от генезиса; перед блоком проверить доказательства закрытых и анонимных операций (UltraHonk, схемы transfer / lock / claim / ratelimit); итоги и state_root каждого блока совпадают',
    'в операциях нет did Алисы, Боба, продавца и арбитра там, где они скрыты (закрытые операции, анонимный отправитель)',
    'корень после последнего блока — root; листья — по одному каждого вида; доказательства присутствия и отсутствия сходятся с root'],
  blocks,
  state_root: {
    root: lines.at(-1)!.state,
    leaf_count: leaves.length,
    kinds,
    leaves: sample,
    proofs: [...['pescrow', 'nullifier', 'member', 'equivocation', 'audit_copy', 'holding', 'use', 'doc_revoked', 'key_rotation', 'succession', 'ticket_tree', 'ticket', 'ticket_root', 'ticketed', 'redemption', 'stake', 'pool'].filter(k => kinds.includes(k)).map(k => ({ name: k, proof: stateProof(s, pick(k) as never) })),
      { name: 'нет такой метки траты (отсутствие)', proof: stateProof(s, ['nullifier', '0x' + '0'.repeat(63) + '1'] as never) }],
  },
}, null, 1) + '\n');
console.log('записано:', out.pathname, 'блоков:', lines.length, 'с операциями:', blocks.length, 'листьев:', leaves.length, 'видов:', kinds.join(' '));
await shutdownZk();
rmSync(dir, { recursive: true, force: true });
process.exit(0);
