// Мир симуляции в одном процессе: вся инфраструктура, магазины и перевозчики из описания (spec.ts),
// покупатели с паспортами и деньгами. Участники — настоящий код соседних репозиториев, общение — по HTTP.
import { rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, tapTo, toB64u, type Did, type Json, type KeyPair, type EscrowUpdate } from 'aox-core';
import { Accreditor, startServer as accServe } from '../../aox-accreditor/src/index.ts';
import { statePolicy } from '../../aox-accreditor/examples/state/policy.ts';
import { Verifier, startServer as verServe } from '../../aox-verifier/src/index.ts';
import { notaryPolicy } from '../../aox-verifier/examples/notary/policy.ts';
import { Indexer, startServer as ixServe } from '../../aox-indexer/src/index.ts';
import { Ledger, startServer as ledgerServe } from '../../aox-ledger/src/index.ts';
import { Node, startServer as nodeServe } from '../../aox-node/src/index.ts';
import { publishCatalog, type ShopFile } from '../../aox-node/examples/shop/publish-catalog.ts';
import { shopBehavior } from '../../aox-node/examples/shop/shop-service.ts';
import { carrierBehavior, publishCard, type CarrierFile } from '../../aox-node/examples/carrier/carrier-service.ts';
import { followAccreditedArbiters, type PlanPolicy, type InsuranceChoice } from '../../aox-node/examples/commerce.ts';
import type { ArbiterChoice } from '../../aox-agent/examples/commerce/buy.ts';
import { Agent } from '../../aox-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../aox-arbiter/src/index.ts';
import { Insurer, startServer as insurerServe } from '../../aox-insurer/src/index.ts';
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
  /** Изменения по сделкам покупателя — сразу по подписке на леджер. */
  onEscrow(fn: (u: EscrowUpdate) => void): () => void }
export interface SimWorld {
  spec: WorldSpec;
  accreditor: Accreditor;
  ledger: Ledger; ledgerUrl: string;
  indexers: { goods: { ix: Indexer; url: string }; food: { ix: Indexer; url: string } };
  shops: (SimOrg & { spec: ShopSpec })[];
  carriers: (SimOrg & { spec: CarrierSpec })[];
  buyers: SimBuyer[];
  arbiters: { a: Arbiter; url: string }[];
  insurer: { i: Insurer; url: string };
  /** Все участники: кто, в какой роли, did и адрес — для наблюдателя и сценариев. */
  participants: Participant[];
  policy: PlanPolicy;
  /** Баланс в валюте мира (центы). */
  balance(did: Did): number;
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
  const tapConn = o.observer ? tapTo(o.observer, 'aox-sim') : null;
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

  // деньги
  const ledger = await Ledger.init(d('ledger'));
  const ls = ledgerServe(ledger, 0); stops.push(ls);
  add({ id: 'ledger', role: 'ledger', name: 'AOX network (simulated)', did: ledger.did, url: url(ls) });

  // арбитры (аккредитованы с депозитом) и страховщик
  const arbiters: SimWorld['arbiters'] = [];
  const stake = 5_000_000;   // 50 000 ฿
  accreditor.setConfig({ ledger: { did: ledger.did, url: url(ls) }, arbiter_min_stake: { amount: stake, currency: cur } });
  // тарифы — корзины по сумме сделки (плата одна на корзину и не выдаёт сумму)
  const tariffs = [
    [{ upto: 500_000, fee: 10_000 }, { upto: 5_000_000, fee: 60_000 }, { upto: null, fee: 400_000 }],
    [{ upto: 500_000, fee: 15_000 }, { upto: 5_000_000, fee: 90_000 }, { upto: null, fee: 600_000 }],
  ];
  for (const [i, brackets] of [[1, tariffs[0]!], [2, tariffs[1]!]] as const) {
    const name = `${['Andaman', 'Siam Trade'][i - 1]} Arbitration`;
    const a = await Arbiter.init(d(`arbiter${i}`), { name, tariff: { currency: cur, brackets } });
    const s = arbiterServe(a, 0); stops.push(s);
    a.node.setConfig({ public_url: url(s) });
    ledger.mint(a.did, stake, cur);
    await a.applyForAccreditation({ accreditor: accreditor.did, url: url(as), ledger: { did: ledger.did, url: url(ls) }, stake, currency: cur, name });
    const dec = a.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(p => p.verifier === a.did)!.id);
    await dec;
    await a.node.watchLedger(ledger.did, url(ls));
    arbiters.push({ a, url: url(s) });
    add({ id: `arbiter${i}`, role: 'arbiter', name, did: a.did, url: url(s) }, a.node.keys);
  }
  const insurer = await Insurer.init(d('insurer'), { name: 'Andaman Cargo Insurance', tariff: { bp: 100, min: 2_000, max: 300_000, currency: cur }, max_coverage: 100_000_000 });
  const insS = insurerServe(insurer, 0); stops.push(insS);
  insurer.node.setConfig({ public_url: url(insS) });
  ledger.mint(insurer.did, 500_000_000, cur);
  await insurer.node.watchLedger(ledger.did, url(ls));
  add({ id: 'insurer', role: 'insurer', name: 'Andaman Cargo Insurance', did: insurer.did, url: url(insS) }, insurer.node.keys);
  log('арбитры и страховщик');

  // индексаторы: общий и продуктовый — со своими схемами
  const schema = async (p: string) => (await Bun.file(join(REPO('aox-indexer'), p)).json()) as Json;
  const ixCfg = { accreditors: { [accreditor.did]: url(as) }, required_claims: ['organization', 'legal_name'], ledgers: [ledger.did] };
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
  async function org(id: string, role: string, name: string, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3], where: Pick<Participant, 'places' | 'zone' | 'profile'> = {}): Promise<SimOrg> {
    const node = await Node.init(d(id), { name });
    const server = nodeServe(node, 0, '127.0.0.1', behaviorOf(node)); stops.push(server);
    node.setConfig({ public_url: url(server) });
    await node.applyCredential(verifier.did, url(vs), claims);
    const dec = node.awaitCredential();
    await verifier.approve(verifier.applications().at(-1)!.id);
    await dec;
    ledger.mint(node.did, 50_000_000, cur);    // 500 000 ฿ на залоги
    await node.watchLedger(ledger.did, url(ls));     // свой счёт и сделки — сразу по подписке
    const p = { id, role, name, did: node.did, url: url(server), node };
    add({ id, role, name, did: node.did, url: url(server), ...where }, node.keys);
    return p;
  }
  const insurance: InsuranceChoice | null = o.insurance === false ? null : { insurer: insurer.did, url: url(insS), premium_cap: { bp: 300, max: 500_000 }, min_goods: 500_000 };   // страхуем заказы от 5 000 ฿

  const shops: SimWorld['shops'] = [];
  for (const s of spec.shops) {
    const policyObj = { arbiters: [] as Did[], require_arbiter: false, ledgers: [ledger.did], policy, ...(insurance ? { insurance } : {}) };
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
    const policyObj = { arbiters: [] as Did[], require_arbiter: false, ledgers: [ledger.did], policy };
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
  const unsubs: (() => void)[] = [];
  for (const b of spec.buyers) {
    const agent = await Agent.init(d(b.id));
    await agent.applyCredential(verifier.did, url(vs), { name: b.name, birth_date: b.birth_date });
    const dec = agent.awaitCredential();
    await verifier.approve(verifier.applications().at(-1)!.id);
    await dec;
    for (const ix of [indexers.goods, indexers.food]) await agent.addIndexer(ix.ix.did, ix.url);
    ledger.mint(agent.did, b.funds, cur);
    const feed = await arbiterFeed(agent.keys);
    const ls2 = new Set<(u: EscrowUpdate) => void>();
    unsubs.push(await agent.deals.watchLedger(ledger.did, url(ls), { escrow: u => { for (const fn of ls2) { try { fn(u); } catch { /* */ } } } }));
    buyers.push({ id: b.id, spec: b, agent, arbiters: { get trusted() { return feed.arbiters(); } }, onEscrow: fn => { ls2.add(fn); return () => ls2.delete(fn); } });
    add({ id: b.id, role: 'buyer', name: b.name, did: agent.did, url: '', places: [{ name: `${b.address.house} ${b.address.street}`, geo: b.zone, kind: 'home' }], profile: { area: b.district, address: b.address_line, phone: b.address.phone } }, agent.keys);
  }
  log(`покупатели: ${buyers.length}`);
  // наблюдателю — кто есть кто и где (ключи — только если разрешено открывать запечатанное)
  tapConn?.send({ type: 'registry', registry: { world: { name: spec.city.name, center: spec.city.center, currency: spec.currency },
    participants: participants.map(p => ({ ...p, ...(o.reveal !== false && secrets.has(p.did) ? { secret: toB64u(secrets.get(p.did)!.secretKey) } : {}) })) } });

  return {
    spec, accreditor, ledger, ledgerUrl: url(ls), indexers, shops, carriers, buyers, arbiters, insurer: { i: insurer, url: url(insS) }, participants, policy,
    balance: did => ledger.balance(did, cur),
    stop: () => { for (const u of unsubs) u(); for (const s of [...shops, ...carriers]) s.node.stopWatching(); for (const f of feeds) f.stop(); for (const s of stops) s.stop(true); tapConn?.close(); },
  };
}
