// Мир симуляции в одном процессе: вся инфраструктура, магазины и перевозчики из описания (spec.ts),
// покупатели с паспортами и деньгами. Участники — настоящий код соседних репозиториев, общение — по HTTP.
import { rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, tapTo, tap, toB64u, type Did, type Json, type KeyPair, type Envelope } from 'accord-core';
import { Accreditor, startServer as accServe } from '../../accord-accreditor/src/index.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier, startServer as verServe } from '../../accord-verifier/src/index.ts';
import { notaryPolicy } from '../../accord-verifier/examples/notary/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { ChainNode, ChainClient, Party, DEFAULT_PARAMS, type Genesis, type ShieldedAddress, type DealEvent } from '../../accord-chain/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { publishCatalog, type ShopFile } from '../../accord-node/examples/shop/publish-catalog.ts';
import { shopBehavior } from '../../accord-node/examples/shop/shop-service.ts';
import { carrierBehavior, publishCard, type CarrierFile } from '../../accord-node/examples/carrier/carrier-service.ts';
import { followAccreditedArbiters, type PlanPolicy, type InsuranceChoice } from '../../accord-node/examples/commerce.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/commerce/buy.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import { Insurer, startServer as insurerServe } from '../../accord-insurer/src/index.ts';
import { Issuer, MemoryAccounts, issuerServe, payFromAccount, type IssuerRef } from '../../accord-issuer/src/index.ts';
import type { WorldSpec, ShopSpec, CarrierSpec, BuyerSpec } from './spec.ts';

const REPO = (name: string) => new URL(`../../${name}/`, import.meta.url).pathname;
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

type Geo = { lat_e6: number; lon_e6: number };
/** Что о себе показывает участник на экране наблюдателя (витрина, адрес, карточка доставки). */
export type Profile = Record<string, Json>;
export interface Participant { id: string; role: string; name: string; did: Did; url: string; places?: { name: string; geo: Geo; kind: string }[]; zone?: { center: Geo; radius_m: number }; profile?: Profile }
export interface SimOrg extends Participant { node: Node }
export interface SimBuyer { id: string; spec: BuyerSpec; agent: Agent; arbiters: ArbiterChoice;
  /** События сделок покупателя — сразу по подписке на сеть Accord. */
  onDeals(fn: (e: DealEvent) => void): () => void }
export interface SimWorld {
  spec: WorldSpec;
  accreditor: Accreditor;
  /** Сеть Accord мира: did сети (в соглашениях), адрес, имя; сам узел-валидатор. */
  chain: { did: Did; url: string; chain: string }; chainNode: ChainNode;
  /** Выпустить деньги мира в закрытый кошелёк. */
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** Банк-эмитент мира: у каждого участника счёт в батах; с него — оплата в момент сделки (ADR 0102). */
  bank: { issuer: Issuer; accounts: MemoryAccounts; ref: IssuerRef };
  indexers: { goods: { ix: Indexer; url: string }; food: { ix: Indexer; url: string } };
  shops: (SimOrg & { spec: ShopSpec })[];
  carriers: (SimOrg & { spec: CarrierSpec })[];
  buyers: SimBuyer[];
  arbiters: { a: Arbiter; url: string }[];
  insurer: { i: Insurer; url: string };
  /** Все участники: кто, в какой роли, did и адрес — для наблюдателя и сценариев. */
  participants: Participant[];
  policy: PlanPolicy;
  /** Деньги участника в валюте мира (центы): закрытый кошелёк и счёт в банке. */
  balance(did: Did): number;
  /** Пополнить счёт участника в банке. */
  topUp(did: Did, amount: number): Promise<void>;
  stop(): void;
}

export async function startSimWorld(spec: WorldSpec, o: {
  dir: string; policy?: PlanPolicy; insurance?: boolean; log?: (s: string) => void;
  /** Хаб наблюдателя (ws://…/tap): копии всех сообщений и записей — туда. Только для демонстрации. */
  observer?: string;
  /** Передать наблюдателю ключи участников, чтобы режим «бога» мог открыть запечатанное. По умолчанию — да. */
  reveal?: boolean;
}): Promise<SimWorld> {
  // отвод включается до запуска участников: наблюдатель увидит и выдачу паспортов, и аккредитации
  const tapConn = o.observer ? tapTo(o.observer, 'accord-sim') : null;
  const secrets = new Map<Did, KeyPair>();
  const log = o.log ?? (() => {});
  rmSync(o.dir, { recursive: true, force: true }); mkdirSync(o.dir, { recursive: true });
  const d = (n: string) => join(o.dir, n);
  const stops: Stoppable[] = [];
  const feeds: TrustFeed[] = [];
  const participants: Participant[] = [];
  const policy = o.policy ?? { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
  const add = (p: Participant, keys?: KeyPair) => { participants.push(p); if (keys) secrets.set(p.did, keys); return p; };
  const cur = spec.currency;

  // доверие: аккредитор «в роли государства», верификатор-«нотариус»
  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  add({ id: 'accreditor', role: 'accreditor', name: 'National Accreditation Registry', did: accreditor.did, url: url(as) }, accreditor.keys);
  const verifier = await Verifier.init(d('verifier'), notaryPolicy);
  const vs = verServe(verifier, 0); stops.push(vs);
  add({ id: 'verifier', role: 'verifier', name: 'Trust Notary Services', did: verifier.did, url: url(vs) }, verifier.keys);
  await verifier.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Trust Notary Services', kinds: ['person', 'organization'], url: url(vs), contact: 'claims@notary.example' });
  const accDecision = verifier.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accDecision;
  log('доверие: аккредитор и верификатор');

  // деньги: сеть Accord — свой валидатор, эмитент валюты мира с подтверждённым резервом
  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis: Genesis = { v: 0, chain: 'accord-sim', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS };
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: cur, amount: 1_000_000_000_000, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  const parties = new Map<Did, Party>();
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, cur); if (!r.ok) throw new Error(`выпуск: ${r.error}`); };
  // банк мира: эмитент со счетами клиентов; деньги участников — на счетах, в кошелёк выпускаются в момент оплаты
  const accounts = new MemoryAccounts();
  const bankIssuer = new Issuer(issuer, accounts, { currencies: [cur] });
  const bankS = issuerServe(bankIssuer, 0, '127.0.0.1', 'Andaman Bank'); stops.push(bankS);
  const bankRef: IssuerRef = { did: issuer.did, url: url(bankS) };
  /** Открыть участнику счёт в банке и платить с него. */
  const fund = (p: Party, amount: number) => { accounts.open(p.keys.did, cur, amount); payFromAccount(p, bankRef); };
  /** Участник в сети: его кошелёк — для баланса и пополнения; наблюдателю — события его сделок и баланс. */
  const joined = (did: Did, p: Party) => { parties.set(did, p); if (tapConn) bridge(did, p); return p; };
  add({ id: 'chain', role: 'ledger', name: 'Accord network', did: chain.did, url: chain.url });
  add({ id: 'bank', role: 'issuer', name: 'Andaman Bank', did: issuer.did, url: bankRef.url });

  // отвод наблюдателю: сеть идёт по своему соединению, мимо конвертов — мир сам пересказывает, что видит каждый
  // участник: события его сделок и баланс (только для экрана демонстрации, вне протокола)
  const bridgeStops: (() => void)[] = [];
  const envId = () => toB64u(crypto.getRandomValues(new Uint8Array(16)));
  const say = (did: Did, type: string, body: Json) => tap({ seen_by: did, dir: 'in', channel: 'ws',
    envelope: { v: 0, id: envId(), from: chain.did, to: did, type, created_at: new Date().toISOString(), body } as unknown as Envelope });
  // счёт в банке — учёт банка вне сети; экрану — остаток в момент изменения
  if (tapConn) bridgeStops.push(accounts.listen((holder, c, balance) => { if (parties.has(holder)) say(holder, 'chain.bank', { did: holder, balances: { [c]: balance } }); }));
  function bridge(did: Did, p: Party) {
    bridgeStops.push(p.on(e => say(did, 'chain.deal', { escrow: e.escrow, kind: e.kind, change: e.change, ...(e.line ? { line: e.line as unknown as Json } : {}) } as Json)));
    let last = -1, on = true;
    const arm = () => { if (on) void p.wallet.waitUntil(() => p.wallet.balance(cur) !== last).then(() => { last = p.wallet.balance(cur); say(did, 'chain.balance', { did, balances: { [cur]: last } }); arm(); }); };
    arm();
    bridgeStops.push(() => { on = false; });
  }

  // арбитры (аккредитованы с депозитом) и страховщик
  const arbiters: SimWorld['arbiters'] = [];
  const stake = 5_000_000;   // 50 000 ฿
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: stake, currency: cur } });
  // тарифы — корзины по сумме сделки (плата одна на корзину и не выдаёт сумму)
  const tariffs = [
    [{ upto: 500_000, fee: 10_000 }, { upto: 5_000_000, fee: 60_000 }, { upto: null, fee: 400_000 }],
    [{ upto: 500_000, fee: 15_000 }, { upto: 5_000_000, fee: 90_000 }, { upto: null, fee: 600_000 }],
  ];
  for (const [i, brackets] of [[1, tariffs[0]!], [2, tariffs[1]!]] as const) {
    const name = `${['Andaman', 'Siam Trade'][i - 1]} Arbitration`;
    const a = await Arbiter.init(d(`arbiter${i}`), { name, tariff: { currency: cur, brackets } });
    const s = arbiterServe(a, 0); stops.push(s);
    a.node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
    joined(a.did, await a.node.connectChain(chain));
    await issuer.client.must('issue', { to: a.did, currency: cur, amount: stake });   // депозит-гарантия — открытая операция
    await a.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake, currency: cur, name });
    const dec = a.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(p => p.verifier === a.did)!.id);
    await dec;
    arbiters.push({ a, url: url(s) });
    add({ id: `arbiter${i}`, role: 'arbiter', name, did: a.did, url: url(s) }, a.node.keys);
  }
  const insurer = await Insurer.init(d('insurer'), { name: 'Andaman Cargo Insurance', tariff: { bp: 100, min: 2_000, max: 300_000, currency: cur }, max_coverage: 100_000_000 });
  // доверенные арбитры страховщика — по журналу аккредитора (заполняется по подписке, ниже)
  const insurerArbiters: Did[] = [];
  const insS = insurerServe(insurer, 0, '127.0.0.1', { arbiters: insurerArbiters }); stops.push(insS);
  insurer.node.setConfig({ public_url: url(insS), chain: { url: chain.url, chain: chain.chain } });
  await fund(joined(insurer.did, await insurer.node.connectChain(chain)), 500_000_000);
  add({ id: 'insurer', role: 'insurer', name: 'Andaman Cargo Insurance', did: insurer.did, url: url(insS) }, insurer.node.keys);
  log('арбитры и страховщик');

  // индексаторы: общий и продуктовый — со своими схемами
  const schema = async (p: string) => (await Bun.file(join(REPO('accord-indexer'), p)).json()) as Json;
  const ixCfg = { accreditors: { [accreditor.did]: url(as) }, required_claims: ['organization', 'legal_name'], chains: trustedChains };
  const mkIx = async (id: string, name: string, sch: Json) => {
    const ix = await Indexer.init(d(id), [sch as never], ixCfg);
    const s = await ixServe(ix, 0); stops.push(s);
    add({ id, role: 'indexer', name, did: ix.did, url: url(s) });
    return { ix, url: url(s) };
  };
  const indexers = { goods: await mkIx('indexer-goods', 'Goods Index', await schema('examples/goods-indexer/schema.json')),
    food: await mkIx('indexer-food', 'Food Index', await schema('examples/food-indexer/schema.json')) };

  // организации: паспорт у верификатора, служба, деньги на залоги
  const arbiterFeed = async (keys: KeyPair) => { const f = new TrustFeed(keys, { [accreditor.did]: url(as) }); await f.start(); feeds.push(f); return f; };
  const sharedFeed = await arbiterFeed(generateKeyPair());
  followAccreditedArbiters(sharedFeed, insurerArbiters);
  async function org(id: string, role: string, name: string, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3], where: Pick<Participant, 'places' | 'zone' | 'profile'> = {}): Promise<SimOrg> {
    const node = await Node.init(d(id), { name });
    const server = nodeServe(node, 0, '127.0.0.1', behaviorOf(node)); stops.push(server);
    node.setConfig({ public_url: url(server), chain: { url: chain.url, chain: chain.chain } });
    await node.applyCredential(verifier.did, url(vs), claims);
    const dec = node.awaitCredential();
    await verifier.approve(verifier.applications().at(-1)!.id);
    await dec;
    await fund(joined(node.did, await node.connectChain(chain)), 50_000_000);    // 500 000 ฿ на залоги; сделки — сразу по подписке
    const p = { id, role, name, did: node.did, url: url(server), node };
    add({ id, role, name, did: node.did, url: url(server), ...where }, node.keys);
    return p;
  }
  const insurance: InsuranceChoice | null = o.insurance === false ? null : { insurer: insurer.did, url: url(insS), premium_cap: { bp: 300, max: 500_000 }, min_goods: 500_000 };   // страхуем заказы от 5 000 ฿

  const shops: SimWorld['shops'] = [];
  for (const s of spec.shops) {
    const policyObj = { arbiters: [] as Did[], require_arbiter: false, chains: [chain.did], policy, ...(insurance ? { insurance } : {}) };
    followAccreditedArbiters(sharedFeed, policyObj.arbiters);
    const o2 = await org(s.id, 'shop', s.shop.name, s.organization_claims, n => ({ behavior: shopBehavior(n, policyObj) }), { places: s.locations.map(l => ({ name: l.name, geo: l.geo, kind: l.kind })),
      profile: { kind: s.kind, description: s.shop.description, locations: s.locations.map(l => ({ code: l.code, name: l.name, address: l.address, hours: l.hours, kind: l.kind })) } });
    for (const sch of s.schemas) {
      const ix = indexers[sch];
      await o2.node.fetchSchemas(ix.ix.did, ix.url);
      // в продуктовый индекс — только продукты (у гипермаркета есть и техника)
      const file = sch === 'food' ? { ...s, listings: s.listings.filter(l => l.category.startsWith('food.')) } : s;
      await publishCatalog(o2.node, ix.ix.did, sch, file as unknown as ShopFile);
      await o2.node.register(ix.ix.did, s.disclose);
    }
    shops.push({ ...o2, spec: s });
    log(`магазин: ${s.shop.name} — ${s.listings.length} позиций`);
  }
  const carriers: SimWorld['carriers'] = [];
  for (const c of spec.carriers) {
    const policyObj = { arbiters: [] as Did[], require_arbiter: false, chains: [chain.did], policy };
    followAccreditedArbiters(sharedFeed, policyObj.arbiters);
    const data = c as unknown as CarrierFile;
    const o2 = await org(c.id, 'carrier', c.card.name, c.organization_claims, n => ({ behavior: carrierBehavior(n, data, policyObj) }), { zone: c.card.zone,
      profile: { services: c.card.services, storage: c.card.storage, max_weight_g: c.card.max_weight_g, max_side_mm: c.card.max_side_mm, fragile: c.card.fragile, base_price: c.card.base_price, per_km: c.card.per_km, per_kg: c.card.per_kg } });
    for (const sch of ['goods', 'food'] as const) {
      const ix = indexers[sch];
      await o2.node.fetchSchemas(ix.ix.did, ix.url);
      await publishCard(o2.node, ix.ix.did, data, sch);
      await o2.node.register(ix.ix.did, c.disclose);
    }
    carriers.push({ ...o2, spec: c });
    log(`доставка: ${c.card.name}`);
  }

  // покупатели: паспорт человека, оба индексатора, деньги
  const buyers: SimBuyer[] = [];
  for (const b of spec.buyers) {
    const agent = await Agent.init(d(b.id));
    await agent.applyCredential(verifier.did, url(vs), { name: b.name, birth_date: b.birth_date });
    const dec = agent.awaitCredential();
    await verifier.approve(verifier.applications().at(-1)!.id);
    await dec;
    for (const ix of [indexers.goods, indexers.food]) await agent.addIndexer(ix.ix.did, ix.url);
    joined(agent.did, await agent.connectChain(chain));
    accounts.open(agent.did, cur, b.funds);
    agent.setBankAccount(bankRef);
    const feed = await arbiterFeed(agent.keys);
    buyers.push({ id: b.id, spec: b, agent, arbiters: { get trusted() { return feed.arbiters(); } }, onDeals: fn => agent.onDeals(fn, { replay: true }) });
    add({ id: b.id, role: 'buyer', name: b.name, did: agent.did, url: '', places: [{ name: `${b.address.house} ${b.address.street}`, geo: b.zone, kind: 'home' }], profile: { area: b.district, address: b.address_line, phone: b.address.phone } }, agent.keys);
  }
  log(`покупатели: ${buyers.length}`);
  // наблюдателю — кто есть кто и где (ключи — только если разрешено открывать запечатанное)
  tapConn?.send({ type: 'registry', registry: { world: { name: spec.city.name, center: spec.city.center, currency: spec.currency },
    participants: participants.map(p => ({ ...p, ...(o.reveal !== false && secrets.has(p.did) ? { secret: toB64u(secrets.get(p.did)!.secretKey) } : {}) })) } });

  return {
    spec, accreditor, chain, chainNode, mint, indexers, shops, carriers, buyers, arbiters, insurer: { i: insurer, url: url(insS) }, participants, policy,
    bank: { issuer: bankIssuer, accounts, ref: bankRef },
    balance: did => (parties.get(did)?.wallet.balance(cur) ?? 0) + (accounts.balance(did, cur) ?? 0),
    topUp: async (did, amount) => { if (!parties.has(did)) throw new Error('участника нет в сети'); accounts.open(did, cur, amount); },
    stop: () => { for (const u of bridgeStops) u(); for (const b of buyers) b.agent.close(); for (const f of feeds) f.stop(); for (const s of stops) s.stop(true);
      for (const p of [issuer, ...parties.values()]) { try { p.close(); } catch { /* */ } } accreditor.disconnectChain(); chainNode.stop(); tapConn?.close(); },
  };
}
