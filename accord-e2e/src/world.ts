// «Мир» Accord: все участники из соседних репозиториев, поднятые в одном процессе.
// Репозитории должны лежать рядом: ../accord-core, ../accord-chain, ../accord-accreditor, ../accord-verifier, ../accord-indexer, ../accord-node, ../accord-agent,
// ../accord-arbiter, ../accord-insurer. Деньги — валюта Accord ¤RUB (каталоги примеров в рублях) в сети Accord (один валидатор),
// выпускает эмитент мира.
export const CUR = 'RUB';
import { rmSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, type ArbiterTariff, type Did, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { notaryPolicy } from '../../accord-verifier/examples/notary/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Auditor } from '../../accord-auditor/src/index.ts';
import { publishCatalog, type ShopFile } from '../../accord-node/examples/shop/publish-catalog.ts';
import { shopBehavior } from '../../accord-node/examples/shop/shop-service.ts';
import { exportHandlers } from '../../accord-node/examples/shop/export.ts';
import { carrierBehavior, publishCard, type CarrierFile } from '../../accord-node/examples/carrier/carrier-service.ts';
import { followAccreditedArbiters, type PlanPolicy } from '../../accord-node/examples/commerce.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/commerce/buy.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import { Insurer, startServer as insurerServe } from '../../accord-insurer/src/index.ts';
import type { InsuranceChoice } from '../../accord-node/examples/commerce.ts';

export const REPO = (name: string) => new URL(`../../${name}/`, import.meta.url).pathname;
const json = <T>(p: string) => JSON.parse(readFileSync(p, 'utf8')) as T;

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

export interface WorldOptions {
  dir: string;
  /** Фиксированные порты (для ручной работы). По умолчанию — свободные. */
  ports?: Partial<Record<'accreditor' | 'verifier' | 'chain' | 'indexer' | 'indexer2' | 'shop' | 'shop2' | 'carrier' | 'arbiter' | 'arbiter2' | 'insurer', number>>;
  /** Сроки оплаты (ускоренные для тестов). */
  policy?: PlanPolicy;
  /** Второй индексатор и второй магазин (только у первого индексатора). */
  second?: boolean;
  /** Сколько денег выдать покупателю (¤THB, в сатангах). */
  buyerFunds?: number;
  /** Органы аудита в генезисе (суд, налоговая, центральный банк — два из трёх). По умолчанию есть; false — сеть без них. */
  audit?: boolean;
}

export interface Org { node: Node; url: string; server: Stoppable }

export interface World {
  dir: string;
  accreditor: Accreditor; accreditorUrl: string;
  verifier: Verifier; verifierUrl: string;
  /** Сеть Accord: did сети (в соглашениях), узел, имя; сам узел-валидатор. */
  chain: { did: Did; url: string; chain: string }; chainNode: ChainNode;
  /** Сети, чьим справкам о закрытии доверяют (для отзывов). */
  trustedChains: { chain: Did; validators: Did[] }[];
  /** Эмитент мира: выпускает ¤THB в закрытые кошельки (mint) и на открытые счета (issue). */
  issuer: Party;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** Выпуск на открытый счёт и открытый баланс (депозиты арбитров у аккредитора — открытые). */
  issue(to: Did, amount: number): Promise<void>;
  openBal(did: Did): number;
  indexers: { ix: Indexer; url: string }[];
  shop: Org; shop2: Org | null; carrier: Org;
  /** Два арбитра, которым доверяют все: конкретный выбирается жребием. */
  arbiters: { a: Arbiter; url: string }[];
  /** Тарифы арбитров: первый — 2% (20–2000 ₽), второй — дорогой: не меньше 1500 ₽, выше потолков сторон (1000 ₽). */
  arbiterTariffs: ArbiterTariff[];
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
  /** Закрытый баланс стороны (¤RUB). */
  bal(p: Party | null): number;
  /** Аккредитовать участника в самой сети (операцией аккредитора сети): например, верификатора — чтобы паспорта его выдачи давали лимит. */
  accreditChain(subject: Did, roles: string[]): Promise<void>;
  /** Организация с паспортом нотариуса мира: узел, сервер с поведением, сеть. */
  org(name: string, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3]): Promise<Org>;
  /** Органы аудита: суд (выдаёт ордера), налоговая, центральный банк. Пусто — сеть без аудита. */
  auditors: { a: Auditor; url: string }[];
  /** Органы второй юрисдикции (TH): суд и налоговая, валюта ¤THB. */
  auditorsTH: { a: Auditor; url: string }[];
  /** Картина доверия с верификаторами (паспорта организаций, например таможни). */
  trustView(): import('../../accord-core/src/index.ts').TrustView;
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

  // сеть Accord: один валидатор; аккредитор сети, эмитент и верификатор резерва — в генезисе
  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  // органы аудита юрисдикции: каждая закрытая операция несёт копию, открыть её могут два из трёх вместе, по ордеру суда
  const auditors = o.audit === false ? [] : await Promise.all([['court', 'Суд'], ['tax', 'Налоговая'], ['cbank', 'Центральный банк']].map(([k, name]) => Auditor.init(d(`audit-${k}`), { name: name! })));
  // вторая юрисдикция в той же сети (spec 11 §Юрисдикции): её суд и налоговая, её валюта — ¤THB
  const auditorsTH = o.audit === false ? [] : await Promise.all([['th-court', 'Thai Court'], ['th-revenue', 'Thai Revenue Department']].map(([k, name]) => Auditor.init(d(`audit-${k}`), { name: name! })));
  const auditUrls: string[] = [], auditUrlsTH: string[] = [];
  // органы поднимаются до генезиса: их адреса — в генезисе, по ним кошельки получают ключи метки
  for (const a of auditors) { const s = nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() }); stops.push(s); auditUrls.push(url(s)); }
  for (const a of auditorsTH) { const s = nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() }); stops.push(s); auditUrlsTH.push(url(s)); }
  const member = (a: Auditor, u: string) => ({ did: a.did, name: a.node.config().name ?? 'орган', keyset: a.keys.keyset, url: u });
  const genesis: Genesis = { v: 0, chain: 'accord-e2e', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS,
    ...(auditors.length ? { audit: { jurisdictions: [
      { code: 'RU', members: auditors.map((a, i) => ({ ...member(a, auditUrls[i]!), ...(i === 1 ? { tax: true } : {}) })), k: 2, currencies: [CUR] },
      { code: 'TH', members: auditorsTH.map((a, i) => ({ ...member(a, auditUrlsTH[i]!), ...(i === 1 ? { tax: true } : {}) })), k: 2, currencies: ['THB'] },
    ] } } : {}) };
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: P.chain ?? 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  /** Кому доверяем справки о закрытии: сеть мира и её валидатор. */
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  for (const a of auditors) {
    a.setCourts([auditors[0]!.did]);             // ордера выдаёт суд
    a.useChain(chain.url);
  }
  for (const a of auditorsTH) { a.setCourts([auditorsTH[0]!.did]); a.useChain(chain.url); }
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  const parties: Party[] = [issuer];
  /** Выпустить ¤THB в закрытый кошелёк. */
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, CUR); if (!r.ok) throw new Error(`выпуск: ${r.error}`); };
  /** Выпустить ¤THB на открытый счёт (депозит арбитра у аккредитора — открытая операция). */
  const issue = async (to: Did, amount: number) => { await issuer.client.must('issue', { to, currency: CUR, amount }); };

  // арбитр: тоже организация с паспортом
  // тарифы — корзины по сумме сделки: плата одна на корзину; у второго даже нижняя корзина выше потолков сторон
  const arbiterTariffs: ArbiterTariff[] = [
    { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 1_000_000, fee: 15_000 }, { upto: 10_000_000, fee: 80_000 }, { upto: null, fee: 200_000 }] },
    { currency: CUR, brackets: [{ upto: 10_000_000, fee: 150_000 }, { upto: null, fee: 500_000 }] },
  ];
  const arbitersList: { a: Arbiter; url: string }[] = [];
  for (const [i, port] of [[1, P.arbiter], [2, P.arbiter2]] as [number, number | undefined][]) {
    const a = await Arbiter.init(d(`arbiter${i}`), { name: `Третейский арбитр №${i}`, tariff: arbiterTariffs[i - 1]! });
    const s = arbiterServe(a, port ?? 0); stops.push(s);
    a.node.setConfig({ public_url: url(s) });
    parties.push(await a.node.connectChain(chain));
    arbitersList.push({ a, url: url(s) });
  }
  // страховщик груза: тариф 1% от покрытия, 10–1000 ₽; капитал для залогов покрытия
  const insurer = await Insurer.init(d('insurer'), { name: 'Страховщик грузов', tariff: { bp: 100, min: 1000, max: 100_000, currency: CUR }, max_coverage: 1_000_000 });
  // доверенные арбитры страховщика — по журналу аккредитора (заполняется ниже, по подписке)
  const insurerArbiters: Did[] = [];
  const insS = insurerServe(insurer, P.insurer ?? 0, '127.0.0.1', { arbiters: insurerArbiters }); stops.push(insS);
  insurer.node.setConfig({ public_url: url(insS) });
  parties.push(await insurer.node.connectChain(chain));
  await mint(insurer.node.payTo(), 3_000_000);
  const insuranceChoice: InsuranceChoice = { insurer: insurer.did, url: url(insS), premium_cap: { bp: 300, max: 50_000 } };

  // аккредитация арбитров: депозит-гарантия в сети Accord в пользу аккредитора (открытая операция), заявка, одобрение
  const arbiterStake = 500_000;
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: arbiterStake, currency: CUR } });
  for (const x of arbitersList) {
    await issue(x.a.did, arbiterStake);
    await x.a.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: arbiterStake, currency: CUR, name: x.a.node.config().name ?? 'арбитр' });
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
  const schema = json<Json>(join(REPO('accord-indexer'), 'examples/goods-indexer/schema.json'));
  const indexers: World['indexers'] = [];
  for (const [i, port] of [[1, P.indexer], ...(o.second ? [[2, P.indexer2]] : [])] as [number, number | undefined][]) {
    const ix = await Indexer.init(d(`indexer${i}`), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: ['organization', 'legal_name'], chains: trustedChains });
    const s = await ixServe(ix, port ?? 0); stops.push(s);
    indexers.push({ ix, url: url(s) });
  }

  async function org(name: string, port: number | undefined, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3]): Promise<Org> {
    const node = await Node.init(d(name));
    const server = nodeServe(node, port ?? 0, '127.0.0.1', behaviorOf(node)); stops.push(server);
    node.setConfig({ public_url: url(server), chain: { url: chain.url, chain: chain.chain } });
    parties.push(await node.connectChain(chain));
    await node.applyCredential(verifier.did, url(vs), claims);
    const decision = node.awaitCredential();                 // паспорт придёт сам
    await approveLast();
    await decision;
    return { node, url: url(server), server };
  }

  // магазин — у всех индексаторов
  const tmpKeys = (await import('../../accord-core/src/index.ts')).generateKeyPair();
  followAccreditedArbiters(await feedFor(tmpKeys), shopArbiterPolicy.arbiters);
  followAccreditedArbiters(await feedFor(tmpKeys), carrierArbiterPolicy.arbiters);
  followAccreditedArbiters(await feedFor(tmpKeys), insurerArbiters);
  const shopData = json<ShopFile>(join(REPO('accord-node'), 'examples/shop/shop.json'));
  // первый магазин отдаёт и доставкой, и самовывозом; правила арбитров — общие с прототипа (тесты переключают require_arbiter)
  const shopOpts = Object.assign(Object.create(Object.assign(shopArbiterPolicy, { chains: [chain.did], policy })), { fulfillment: ['delivery', 'pickup'], returns: { days: 14, bring_ms: 8000 } });
  // продаёт и за границу (ADR 0048): отправляет в Таиланд и Казахстан только с выпуском таможни
  const trustFeed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true }); await trustFeed.start(); feeds.push(trustFeed);
  const shop = await org('shop', P.shop, shopData.organization_claims, n => ({ behavior: shopBehavior(n, shopOpts), extra: exportHandlers(n, { origin: 'RU', ship_to: ['TH', 'KZ'], view: () => trustFeed.view }) }));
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
    shop2 = await org('shop2', P.shop2, s2.organization_claims, n => ({ behavior: shopBehavior(n, Object.assign(shopArbiterPolicy, { chains: [chain.did], policy })) }));
    await shop2.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
    await publishCatalog(shop2.node, indexers[0]!.ix.did, 'goods', s2);
    await shop2.node.register(indexers[0]!.ix.did, s2.disclose);
  }

  // служба доставки
  const carrierData = json<CarrierFile>(join(REPO('accord-node'), 'examples/carrier/carrier.json'));
  const carrier = await org('carrier', P.carrier, carrierData.organization_claims, n => ({ behavior: carrierBehavior(n, carrierData, Object.assign(carrierArbiterPolicy, { chains: [chain.did], policy })) }));
  await carrier.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
  await publishCard(carrier.node, indexers[0]!.ix.did, carrierData);
  for (const x of indexers) { await carrier.node.fetchSchemas(x.ix.did, x.url); await carrier.node.register(x.ix.did, carrierData.disclose); }

  // у магазина и доставки — деньги на залоги (плата арбитру, страховой взнос)
  await mint(shop.node.payTo(), 1_000_000);
  await mint(carrier.node.payTo(), 1_000_000);
  if (shop2) await mint(shop2.node.payTo(), 1_000_000);

  // агент покупателя: паспорт человека, индексаторы, деньги
  const agent = await Agent.init(d('me'));
  await agent.applyCredential(verifier.did, url(vs), { name: 'Тест Тестов', birth_date: '1990-01-01' });
  const personDecision = agent.awaitCredential();
  await approveLast();
  await personDecision;
  for (const x of indexers) await agent.addIndexer(x.ix.did, x.url);
  parties.push(await agent.connectChain(chain));
  await mint(agent.payTo(), o.buyerFunds ?? 1_000_000);
  // дождаться, пока все увидят свои деньги (по событиям сети)
  await Promise.all([[agent.party!, o.buyerFunds ?? 1_000_000], [shop.node.party!, 1_000_000], [carrier.node.party!, 1_000_000], [insurer.node.party!, 3_000_000]].map(([p, m]) => (p as Party).wallet.waitBalance(CUR, m as number)));
  const buyerFeed = await feedFor(agent.keys);
  const buyerArbiters: ArbiterChoice = { get trusted() { return buyerFeed.arbiters(); } };

  return {
    dir: o.dir, auditors: auditors.map((a, i) => ({ a, url: auditUrls[i]! })), auditorsTH: auditorsTH.map((a, i) => ({ a, url: auditUrlsTH[i]! })), accreditor, accreditorUrl: url(as), verifier, verifierUrl: url(vs), chain, chainNode, trustedChains, issuer, mint, issue,
    openBal: (did: Did) => chainNode.state.balances[did]?.[CUR] ?? 0,
    trustView: () => trustFeed.view, indexers, shop, shop2, carrier, agent, policy, shopData, carrierData, approveLast, arbiters: arbitersList, arbiterTariffs, shopArbiterPolicy, carrierArbiterPolicy, buyerArbiters, arbiterStake,
    insurer: { i: insurer, url: url(insS) },
    setShopInsurance: on => { (shopArbiterPolicy as { insurance?: InsuranceChoice | null }).insurance = on ? insuranceChoice : null; },
    onTrustChange: fn => { const offs = feeds.map(f => f.onChange(fn)); return () => offs.forEach(o => o()); },
    bal: (p: Party | null) => p?.wallet.balance(CUR) ?? 0,
    org: (name, claims, behaviorOf) => org(name, undefined, claims, behaviorOf),
    async accreditChain(subject, roles) {
      const c = await ChainClient.connect(chain.url, chainAccreditor, chain.chain);
      try { await c.must('accredit', { subject, roles, until: Date.now() + YEAR }); } finally { c.close(); }
    },
    stop: () => { for (const f of feeds) f.stop(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
