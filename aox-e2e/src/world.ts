// «Мир» AOX: все участники из соседних репозиториев, поднятые в одном процессе.
// Репозитории должны лежать рядом: ../aox-core, ../aox-accreditor, ../aox-verifier, ../aox-indexer, ../aox-node, ../aox-agent, ../aox-ledger.
import { rmSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, type Did, type Json, type KeyPair } from '../../aox-core/src/index.ts';
import { Accreditor } from '../../aox-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../aox-accreditor/src/server.ts';
import { statePolicy } from '../../aox-accreditor/examples/state/policy.ts';
import { Verifier } from '../../aox-verifier/src/verifier.ts';
import { startServer as verServe } from '../../aox-verifier/src/server.ts';
import { notaryPolicy } from '../../aox-verifier/examples/notary/policy.ts';
import { Indexer, startServer as ixServe } from '../../aox-indexer/src/index.ts';
import { Ledger, startServer as ledgerServe } from '../../aox-ledger/src/index.ts';
import { Node, startServer as nodeServe } from '../../aox-node/src/index.ts';
import { publishCatalog, type ShopFile } from '../../aox-node/examples/shop/publish-catalog.ts';
import { shopBehavior } from '../../aox-node/examples/shop/shop-service.ts';
import { carrierBehavior, publishCard, type CarrierFile } from '../../aox-node/examples/carrier/carrier-service.ts';
import { followAccreditedArbiters, type PlanPolicy } from '../../aox-node/examples/commerce.ts';
import type { ArbiterChoice } from '../../aox-agent/examples/commerce/buy.ts';
import { Agent } from '../../aox-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../aox-arbiter/src/index.ts';
import { Insurer, startServer as insurerServe } from '../../aox-insurer/src/index.ts';
import type { InsuranceChoice } from '../../aox-node/examples/commerce.ts';

export const REPO = (name: string) => new URL(`../../${name}/`, import.meta.url).pathname;
const json = <T>(p: string) => JSON.parse(readFileSync(p, 'utf8')) as T;

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

export interface WorldOptions {
  dir: string;
  /** Фиксированные порты (для ручной работы). По умолчанию — свободные. */
  ports?: Partial<Record<'accreditor' | 'verifier' | 'ledger' | 'indexer' | 'indexer2' | 'shop' | 'shop2' | 'carrier' | 'arbiter' | 'arbiter2' | 'insurer', number>>;
  /** Сроки оплаты (ускоренные для тестов). */
  policy?: PlanPolicy;
  /** Второй индексатор и второй магазин (только у первого индексатора). */
  second?: boolean;
  /** Сколько денег выдать покупателю, в копейках. */
  buyerFunds?: number;
}

export interface Org { node: Node; url: string; server: Stoppable }

export interface World {
  dir: string;
  accreditor: Accreditor; accreditorUrl: string;
  verifier: Verifier; verifierUrl: string;
  ledger: Ledger; ledgerUrl: string;
  indexers: { ix: Indexer; url: string }[];
  shop: Org; shop2: Org | null; carrier: Org;
  /** Два арбитра, которым доверяют все: конкретный выбирается жребием. */
  arbiters: { a: Arbiter; url: string }[];
  /** Тарифы арбитров: первый — 2% (20–2000 ₽), второй — дорогой, 10% (от 300 ₽), обычно выше потолков сторон. */
  arbiterTariffs: { bp: number; min: number; max: number; currency: string }[];
  /** Правила магазина и доставки об арбитрах — можно менять на ходу в тестах. */
  shopArbiterPolicy: { arbiters: Did[]; require_arbiter: boolean };
  carrierArbiterPolicy: { arbiters: Did[]; require_arbiter: boolean };
  /** Выбор арбитров покупателем: все, кого сейчас аккредитовал аккредитор (подписка). */
  buyerArbiters: ArbiterChoice;
  /** Депозит арбитра у аккредитора. */
  arbiterStake: number;
  insurer: { i: Insurer; url: string };
  /** Магазин страхует груз у страховщика (true) или нет. По умолчанию — нет. */
  setShopInsurance(on: boolean): void;
  /** Изменение картины доверия у любой из сторон (событие подписки на аккредитора). */
  onTrustChange(fn: () => void): () => void;
  agent: Agent;
  policy: PlanPolicy;
  shopData: ShopFile; carrierData: CarrierFile;
  /** Выдать паспорт: последняя заявка у верификатора одобряется. */
  approveLast(): Promise<void>;
  rub(did: Did): number;
  stop(): void;
}

export async function startWorld(o: WorldOptions): Promise<World> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [];
  const P = o.ports ?? {};
  const policy = o.policy ?? { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
  const d = (n: string) => join(o.dir, n);

  // аккредитор и верификатор
  // аккредитор «в роли государства» и верификатор-«нотариус» — примеры из их репозиториев
  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, P.accreditor ?? 0); stops.push(as);
  const verifier = await Verifier.init(d('verifier'), notaryPolicy);
  const vs = verServe(verifier, P.verifier ?? 0); stops.push(vs);
  await verifier.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Удостоверяющий центр №1', kinds: ['person', 'organization'], url: url(vs), contact: 'claims@uc1.example' });
  const accDecision = verifier.awaitAccreditation();          // решение придёт само
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accDecision;
  const approveLast = async () => { await verifier.approve(verifier.applications().at(-1)!.id); };

  // леджер
  const ledger = await Ledger.init(d('ledger'));
  const ls = ledgerServe(ledger, P.ledger ?? 0); stops.push(ls);

  // арбитр: тоже организация с паспортом
  const arbiterTariffs = [{ bp: 200, min: 2000, max: 200000, currency: 'RUB' }, { bp: 1000, min: 30000, max: 500000, currency: 'RUB' }];
  const arbitersList: { a: Arbiter; url: string }[] = [];
  for (const [i, port] of [[1, P.arbiter], [2, P.arbiter2]] as [number, number | undefined][]) {
    const a = await Arbiter.init(d(`arbiter${i}`), { name: `Третейский арбитр №${i}`, tariff: arbiterTariffs[i - 1]! });
    const s = arbiterServe(a, port ?? 0); stops.push(s);
    a.node.setConfig({ public_url: url(s) });
    arbitersList.push({ a, url: url(s) });
  }
  // страховщик груза: тариф 1% от покрытия, 10–1000 ₽; капитал для депозитов покрытия
  const insurer = await Insurer.init(d('insurer'), { name: 'Страховщик грузов', tariff: { bp: 100, min: 1000, max: 100_000, currency: 'RUB' }, max_coverage: 1_000_000 });
  const insS = insurerServe(insurer, P.insurer ?? 0); stops.push(insS);
  insurer.node.setConfig({ public_url: url(insS) });
  ledger.mint(insurer.did, 3_000_000, 'RUB');
  const insuranceChoice: InsuranceChoice = { insurer: insurer.did, url: url(insS), premium_cap: { bp: 300, max: 50_000 } };

  // аккредитация арбитров: депозит в леджере в пользу аккредитора, заявка, одобрение
  const arbiterStake = 500_000;
  accreditor.setConfig({ ledger: { did: ledger.did, url: url(ls) }, arbiter_min_stake: { amount: arbiterStake, currency: 'RUB' } });
  for (const x of arbitersList) {
    ledger.mint(x.a.did, arbiterStake, 'RUB');
    await x.a.applyForAccreditation({ accreditor: accreditor.did, url: url(as), ledger: { did: ledger.did, url: url(ls) }, stake: arbiterStake, currency: 'RUB', name: x.a.node.config().name ?? 'арбитр' });
    const decision = x.a.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(p => p.verifier === x.a.did)!.id);
    await decision;
  }
  // стороны берут арбитров из журнала аккредитора: аккредитован — в списке, отозван — сразу выпал
  const feedFor = async (keys: KeyPair) => { const f = new TrustFeed(keys, { [accreditor.did]: url(as) }); await f.start(); feeds.push(f); return f; };
  const feeds: TrustFeed[] = [];
  // объекты правил передаются по ссылке: тесты могут переключать require_arbiter
  const shopArbiterPolicy = { arbiters: [] as Did[], require_arbiter: false };
  const carrierArbiterPolicy = { arbiters: [] as Did[], require_arbiter: false };

  // индексаторы товаров
  const schema = json<Json>(join(REPO('aox-indexer'), 'examples/goods-indexer/schema.json'));
  const indexers: World['indexers'] = [];
  for (const [i, port] of [[1, P.indexer], ...(o.second ? [[2, P.indexer2]] : [])] as [number, number | undefined][]) {
    const ix = await Indexer.init(d(`indexer${i}`), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: ['organization', 'legal_name'], ledgers: [ledger.did] });
    const s = await ixServe(ix, port ?? 0); stops.push(s);
    indexers.push({ ix, url: url(s) });
  }

  async function org(name: string, port: number | undefined, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3]): Promise<Org> {
    const node = await Node.init(d(name));
    const server = nodeServe(node, port ?? 0, '127.0.0.1', behaviorOf(node)); stops.push(server);
    node.setConfig({ public_url: url(server) });
    await node.applyCredential(verifier.did, url(vs), claims);
    const decision = node.awaitCredential();                 // паспорт придёт сам
    await approveLast();
    await decision;
    return { node, url: url(server), server };
  }

  // магазин — у всех индексаторов
  const tmpKeys = (await import('../../aox-core/src/index.ts')).generateKeyPair();
  followAccreditedArbiters(await feedFor(tmpKeys), shopArbiterPolicy.arbiters);
  followAccreditedArbiters(await feedFor(tmpKeys), carrierArbiterPolicy.arbiters);
  const shopData = json<ShopFile>(join(REPO('aox-node'), 'examples/shop/shop.json'));
  const shop = await org('shop', P.shop, shopData.organization_claims, n => ({ behavior: shopBehavior(n, Object.assign(shopArbiterPolicy, { ledgers: [ledger.did], policy })) }));
  await shop.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
  await publishCatalog(shop.node, indexers[0]!.ix.did, 'goods', shopData);
  for (const x of indexers) { await shop.node.fetchSchemas(x.ix.did, x.url); await shop.node.register(x.ix.did, shopData.disclose); }

  // второй магазин — другой город, дешевле, только у первого индексатора
  let shop2: Org | null = null;
  if (o.second) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s2 = structuredClone(shopData) as any;
    s2.organization_claims = { ...s2.organization_claims, legal_name: 'ООО «Второй-Пример»' };
    s2.shop = { ...s2.shop, name: 'Второй-Пример' };
    s2.locations = [{ code: 'st', name: 'Точка', kind: 'store', address: 'другой город', geo: { lat_e6: 59_930_000, lon_e6: 30_360_000 } }];
    for (const l of s2.listings) for (const v of l.variants) { v.price.amount = Math.round(v.price.amount * 0.9); v.stock = [{ location: 'st', quantity: 100_000 }]; }
    shop2 = await org('shop2', P.shop2, s2.organization_claims, n => ({ behavior: shopBehavior(n, Object.assign(shopArbiterPolicy, { ledgers: [ledger.did], policy })) }));
    await shop2.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
    await publishCatalog(shop2.node, indexers[0]!.ix.did, 'goods', s2);
    await shop2.node.register(indexers[0]!.ix.did, s2.disclose);
  }

  // служба доставки
  const carrierData = json<CarrierFile>(join(REPO('aox-node'), 'examples/carrier/carrier.json'));
  const carrier = await org('carrier', P.carrier, carrierData.organization_claims, n => ({ behavior: carrierBehavior(n, carrierData, Object.assign(carrierArbiterPolicy, { ledgers: [ledger.did], policy })) }));
  await carrier.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
  await publishCard(carrier.node, indexers[0]!.ix.did, carrierData);
  for (const x of indexers) { await carrier.node.fetchSchemas(x.ix.did, x.url); await carrier.node.register(x.ix.did, carrierData.disclose); }

  // у магазина и доставки — деньги на залоги-гарантии
  ledger.mint(shop.node.did, 1_000_000, 'RUB');
  ledger.mint(carrier.node.did, 1_000_000, 'RUB');
  if (shop2) ledger.mint(shop2.node.did, 1_000_000, 'RUB');

  // агент покупателя: паспорт человека, индексаторы, деньги
  const agent = await Agent.init(d('me'));
  await agent.applyCredential(verifier.did, url(vs), { name: 'Тест Тестов', birth_date: '1990-01-01' });
  const personDecision = agent.awaitCredential();
  await approveLast();
  await personDecision;
  for (const x of indexers) await agent.addIndexer(x.ix.did, x.url);
  ledger.mint(agent.did, o.buyerFunds ?? 1_000_000, 'RUB');
  const buyerFeed = await feedFor(agent.keys);
  const buyerArbiters: ArbiterChoice = { get trusted() { return buyerFeed.arbiters(); } };

  return {
    dir: o.dir, accreditor, accreditorUrl: url(as), verifier, verifierUrl: url(vs), ledger, ledgerUrl: url(ls),
    indexers, shop, shop2, carrier, agent, policy, shopData, carrierData, approveLast, arbiters: arbitersList, arbiterTariffs, shopArbiterPolicy, carrierArbiterPolicy, buyerArbiters, arbiterStake,
    insurer: { i: insurer, url: url(insS) },
    setShopInsurance: on => { (shopArbiterPolicy as { insurance?: InsuranceChoice | null }).insurance = on ? insuranceChoice : null; },
    onTrustChange: fn => { const offs = feeds.map(f => f.onChange(fn)); return () => offs.forEach(o => o()); },
    rub: (did: Did) => ledger.balance(did, 'RUB'),
    stop: () => { for (const f of feeds) f.stop(); for (const s of stops) s.stop(true); },
  };
}
