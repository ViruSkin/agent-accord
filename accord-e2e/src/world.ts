// The Accord "world": all participants from the sibling repositories, brought up in one process.
// The repositories must be side by side: ../accord-core, ../accord-chain, ../accord-accreditor, ../accord-verifier, ../accord-indexer, ../accord-node, ../accord-agent,
// ../accord-arbiter, ../accord-insurer. The money is the Accord currency ¤RUB (the example catalogs are in rubles) in an Accord network (one validator),
// issued by the world's issuer.
export const CUR = 'RUB';
import { rmSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, type ArbiterTariff, type Did, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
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
  /** Fixed ports (for manual work). Free ones by default. */
  ports?: Partial<Record<'accreditor' | 'verifier' | 'chain' | 'indexer' | 'indexer2' | 'shop' | 'shop2' | 'carrier' | 'arbiter' | 'arbiter2' | 'insurer', number>>;
  /** Payment time limits (shortened for tests). */
  policy?: PlanPolicy;
  /** A second indexer and a second shop (only at the first indexer). */
  second?: boolean;
  /** How much money to give the buyer (¤THB, in satang). */
  buyerFunds?: number;
  /** The verifier's decision when an application arrives. By default — the operator decides (approveLast). */
  verifierCheck?: typeof notaryPolicy.check;
  /** The shop's kinds of tax by product (ADR 0135). */
  tax?: (listing: { product_code: string }) => string;
  /** Auditors in the genesis (court, tax authority, central bank — two of three). Present by default; false — a network without them. */
  audit?: boolean;
}

export interface Org { node: Node; url: string; server: Stoppable;
  /** The organization moves: nobody answers at the old address any more, the same service starts at a new one. */ move(): Promise<void> }

export interface World {
  dir: string;
  accreditor: Accreditor; accreditorUrl: string;
  verifier: Verifier; verifierUrl: string;
  /** The Accord network: the network's did (in agreements), node, name; the validator node itself. */
  chain: { did: Did; url: string; chain: string }; chainNode: ChainNode;
  /** Networks whose closure certificates are trusted (for reviews). */
  trustedChains: { chain: Did; validators: Did[] }[];
  /** The world's issuer: issues ¤THB to shielded wallets (mint) and to open accounts (issue). */
  issuer: Party;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** Issue to an open account and the open balance (arbiters' stakes with the accreditor are open). */
  issue(to: Did, amount: number): Promise<void>;
  openBal(did: Did): number;
  indexers: { ix: Indexer; url: string }[];
  shop: Org; shop2: Org | null; carrier: Org;
  /** Two arbiters trusted by everyone: the network draws the specific one after a dispute. */
  arbiters: { a: Arbiter; url: string; /** Like an organization's. */ move(): Promise<void> }[];
  /** Arbiter tariffs: the first — 2% (20–2000 ₽), the second — expensive: at least 1500 ₽, above the parties' caps (1000 ₽). */
  arbiterTariffs: ArbiterTariff[];
  /** The shop's and the carrier's rules about arbiters — can be changed on the fly in tests. */
  shopArbiterPolicy: { arbiters: Did[]; require_arbiter: boolean };
  carrierArbiterPolicy: { arbiters: Did[]; require_arbiter: boolean };
  /** The buyer's choice of arbiters: everyone currently accredited by the accreditor (a subscription). */
  buyerArbiters: ArbiterChoice;
  /** The arbiter's stake with the accreditor. */
  arbiterStake: number;
  insurer: { i: Insurer; url: string };
  /** Whether the shop insures the parcel with the insurer (true) or not. Not by default. */
  setShopInsurance(on: boolean): void;
  /** A change in the trust view of any party (an event of the subscription to the accreditor). */
  onTrustChange(fn: () => void): () => void;
  agent: Agent;
  policy: PlanPolicy;
  shopData: ShopFile; carrierData: CarrierFile;
  /** Issue a passport: the latest application at the verifier is approved. */
  approveLast(): Promise<void>;
  /** A party's shielded balance (¤RUB). */
  bal(p: Party | null): number;
  /** Accredit a participant in the network itself (by a transaction of the network's accreditor): for example, a verifier — so that passports it issues give a limit. */
  accreditChain(subject: Did, roles: string[]): Promise<void>;
  /** An organization with a passport from the world's notary: a node, a server with behavior, the network. */
  org(name: string, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3]): Promise<Org>;
  /** Auditors: a court (issues warrants), a tax authority, a central bank. Empty — a network without audit. */
  auditors: { a: Auditor; url: string }[];
  /** Auditors of the second jurisdiction (TH): a court and a tax authority, currency ¤THB. */
  auditorsTH: { a: Auditor; url: string }[];
  /** A trust view with verifiers (passports of organizations, for example customs). */
  trustView(): import('../../accord-core/src/index.ts').TrustView;
  stop(): void;
}

/** A port nobody listens on. */
async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() }), p = s.port!;
  await s.stop(true);
  return p;
}

export async function startWorld(o: WorldOptions): Promise<World> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [];
  const P = o.ports ?? {};
  const policy = o.policy ?? { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 };
  const d = (n: string) => join(o.dir, n);

  // the accreditor and the verifier
  // the accreditor "in the role of the state" and the "notary" verifier are examples from their repositories
  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, P.accreditor ?? 0); stops.push(as);
  const verifier = await Verifier.init(d('verifier'), { ...notaryPolicy, ...(o.verifierCheck ? { check: o.verifierCheck } : {}) });
  const vs = verServe(verifier, P.verifier ?? 0); stops.push(vs);
  await verifier.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Verification Center No. 1', kinds: ['person', 'organization'], url: url(vs), contact: 'claims@uc1.example' });
  const accDecision = verifier.awaitAccreditation();          // the decision will arrive by itself
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accDecision;
  const approveLast = async () => { await verifier.approve(verifier.applications().at(-1)!.id); };

  // the Accord network: one validator; the network's accreditor, issuer and reserve verifier are in the genesis
  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  // the jurisdiction's auditors: every shielded transaction carries a copy that two of the three can open together, by a court warrant
  const auditors = o.audit === false ? [] : await Promise.all([['court', 'Court'], ['tax', 'Tax Authority'], ['cbank', 'Central Bank']].map(([k, name]) => Auditor.init(d(`audit-${k}`), { name: name! })));
  // a second jurisdiction in the same network (spec 11 §Jurisdictions): its court and tax authority, its currency — ¤THB
  const auditorsTH = o.audit === false ? [] : await Promise.all([['th-court', 'Thai Court'], ['th-revenue', 'Thai Revenue Department']].map(([k, name]) => Auditor.init(d(`audit-${k}`), { name: name! })));
  const auditUrls: string[] = [], auditUrlsTH: string[] = [];
  // the auditors come up before the genesis: their addresses are in the genesis, wallets use them to get the tag keys
  for (const a of auditors) { const s = nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() }); stops.push(s); auditUrls.push(url(s)); }
  for (const a of auditorsTH) { const s = nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() }); stops.push(s); auditUrlsTH.push(url(s)); }
  const member = (a: Auditor, u: string) => ({ did: a.did, name: a.node.config().name ?? 'auditor', keyset: a.keys.keyset, url: u });
  const genesis = bindGenesis({ v: 0, chain: 'accord-e2e', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS,
    ...(auditors.length ? { audit: { jurisdictions: [
      { code: 'RU', members: auditors.map((a, i) => ({ ...member(a, auditUrls[i]!), ...(i === 1 ? { tax: true } : {}) })), k: 2, currencies: [CUR] },
      { code: 'TH', members: auditorsTH.map((a, i) => ({ ...member(a, auditUrlsTH[i]!), ...(i === 1 ? { tax: true } : {}) })), k: 2, currencies: ['THB'] },
    ] } } : {}) });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: P.chain ?? 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  /** Whose closure certificates we trust: the world's network and its validator. */
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  for (const a of auditors) {
    a.setCourts([auditors[0]!.did]);             // warrants are issued by the court
    a.useChain(chain.url);
  }
  for (const a of auditorsTH) { a.setCourts([auditorsTH[0]!.did]); a.useChain(chain.url); }
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  const parties: Party[] = [issuer];
  /** Issue ¤THB to a shielded wallet. */
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, CUR); if (!r.ok) throw new Error(`mint: ${r.error}`); };
  /** Issue ¤THB to an open account (the arbiter's stake with the accreditor is an open transaction). */
  const issue = async (to: Did, amount: number) => { await issuer.client.must('issue', { to, currency: CUR, amount }); };

  // the arbiter: also an organization with a passport
  // tariffs are brackets by deal amount: one fee per bracket; the second arbiter's lowest bracket is already above the parties' caps
  const arbiterTariffs: ArbiterTariff[] = [
    { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 1_000_000, fee: 15_000 }, { upto: 10_000_000, fee: 80_000 }, { upto: null, fee: 200_000 }] },
    { currency: CUR, brackets: [{ upto: 10_000_000, fee: 150_000 }, { upto: null, fee: 500_000 }] },
  ];
  const arbitersList: World['arbiters'] = [];
  for (const [i, port] of [[1, P.arbiter], [2, P.arbiter2]] as [number, number | undefined][]) {
    const a = await Arbiter.init(d(`arbiter${i}`), { dispute_answer_ms: 0, name: `Arbiter No. ${i}`, tariff: arbiterTariffs[i - 1]! });
    const s = arbiterServe(a, port ?? 0); stops.push(s);
    a.node.setConfig({ public_url: url(s) });
    parties.push(await a.node.connectChain(chain));
    let live: Stoppable = s;
    arbitersList.push({ a, url: url(s), async move() {
      live.stop(true);
      const next = await freePort();
      a.node.setConfig({ public_url: `http://127.0.0.1:${next}` });
      parties.push(await a.node.connectChain(chain));
      live = arbiterServe(a, next); stops.push(live);
      this.url = url(live);
    } });
  }
  // the cargo insurer: tariff 1% of coverage, 10–1000 ₽; capital for coverage deposits
  const insurer = await Insurer.init(d('insurer'), { name: 'Cargo Insurer', tariff: { bp: 100, min: 1000, max: 100_000, currency: CUR }, max_coverage: 1_000_000 });
  // the insurer's trusted arbiters come from the accreditor's journal (filled in below, by subscription)
  const insurerArbiters: Did[] = [];
  const insS = insurerServe(insurer, P.insurer ?? 0, '127.0.0.1', { arbiters: insurerArbiters }); stops.push(insS);
  insurer.node.setConfig({ public_url: url(insS) });
  parties.push(await insurer.node.connectChain(chain));
  await mint(insurer.node.payTo(), 3_000_000);
  const insuranceChoice: InsuranceChoice = { insurer: insurer.did, url: url(insS), premium_cap: { bp: 300, max: 50_000 } };

  // accreditation of arbiters: a stake in the Accord network in favor of the accreditor (an open transaction), an application, approval
  const arbiterStake = 500_000;
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: arbiterStake, currency: CUR } });
  for (const x of arbitersList) {
    await issue(x.a.did, arbiterStake);
    await x.a.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: arbiterStake, currency: CUR, name: x.a.node.config().name ?? 'arbiter' });
    const decision = x.a.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(p => p.verifier === x.a.did)!.id);
    await decision;
  }
  // the parties take arbiters from the accreditor's journal: accredited — on the list, revoked — dropped at once
  const feedFor = async (keys: KeyPair) => { const f = new TrustFeed(keys, { [accreditor.did]: url(as) }); await f.start(); feeds.push(f); return f; };
  const feeds: TrustFeed[] = [];
  // rule objects are passed by reference: tests can switch require_arbiter
  const shopArbiterPolicy = { arbiters: [] as Did[], require_arbiter: false };
  const carrierArbiterPolicy = { arbiters: [] as Did[], require_arbiter: false };

  // the goods indexers
  const schema = json<Json>(join(REPO('accord-indexer'), 'examples/goods-indexer/schema.json'));
  const indexers: World['indexers'] = [];
  for (const [i, port] of [[1, P.indexer], ...(o.second ? [[2, P.indexer2]] : [])] as [number, number | undefined][]) {
    const ix = await Indexer.init(d(`indexer${i}`), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: ['organization', 'legal_name'], chains: trustedChains });
    const s = await ixServe(ix, port ?? 0); stops.push(s);
    indexers.push({ ix, url: url(s) });
  }

  async function org(name: string, port: number | undefined, claims: Record<string, Json>, behaviorOf: (n: Node) => Parameters<typeof nodeServe>[3]): Promise<Org> {
    const node = await Node.init(d(name));
    const behavior = behaviorOf(node), server = nodeServe(node, port ?? 0, '127.0.0.1', behavior); stops.push(server);
    node.setConfig({ public_url: url(server), chain: { url: chain.url, chain: chain.chain } });
    parties.push(await node.connectChain(chain));
    await node.applyCredential(verifier.did, url(vs), claims);
    const decision = node.awaitCredential();                 // the passport will arrive by itself
    await approveLast();
    await decision;
    const o: Org = { node, url: url(server), server, async move() {
      const next = await freePort();
      this.server.stop(true);
      node.setConfig({ public_url: `http://127.0.0.1:${next}` });
      parties.push(await node.connectChain(chain));
      this.server = nodeServe(node, next, '127.0.0.1', behavior); stops.push(this.server);
      this.url = url(this.server);
    } };
    return o;
  }

  // the shop — at all indexers
  const tmpKeys = (await import('../../accord-core/src/index.ts')).generateKeyPair();
  followAccreditedArbiters(await feedFor(tmpKeys), shopArbiterPolicy.arbiters);
  followAccreditedArbiters(await feedFor(tmpKeys), carrierArbiterPolicy.arbiters);
  followAccreditedArbiters(await feedFor(tmpKeys), insurerArbiters);
  const shopData = json<ShopFile>(join(REPO('accord-node'), 'examples/shop/shop.json'));
  // the first shop offers both delivery and pickup; the arbiter rules are shared with the prototype (tests switch require_arbiter)
  let view!: () => import('../../accord-core/src/index.ts').TrustView;
  const trust = () => view();
  const shopOpts = Object.assign(Object.create(Object.assign(shopArbiterPolicy, { chains: [chain.did], policy })), { ...(o.tax ? { tax: o.tax } : {}), fulfillment: ['delivery', 'pickup'], returns: { days: 14, bring_ms: 8000, exchange_ms: 20_000, courier: { max: 40_000, pickup_ms: 40_000, carry_ms: 25_000, inspect_ms: 15_000 } }, trust });
  // it also sells abroad (ADR 0048): ships to Thailand and Kazakhstan only with a customs release
  const trustFeed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true }); await trustFeed.start(); feeds.push(trustFeed);
  view = () => trustFeed.view;
  const shop = await org('shop', P.shop, shopData.organization_claims, n => ({ behavior: shopBehavior(n, shopOpts), extra: exportHandlers(n, { origin: 'RU', ship_to: ['TH', 'KZ'], view: () => trustFeed.view }) }));
  await shop.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
  shop.node.arbiterUrl = a => trustFeed.view.arbiterUrl(a);
  await publishCatalog(shop.node, indexers[0]!.ix.did, 'goods', shopData);
  for (const x of indexers) { await shop.node.fetchSchemas(x.ix.did, x.url); await shop.node.register(x.ix.did, shopData.disclose); }

  // the second shop — another city, cheaper, only at the first indexer
  let shop2: Org | null = null;
  if (o.second) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s2 = structuredClone(shopData) as any;
    s2.organization_claims = { ...s2.organization_claims, legal_name: 'Second Example LLC' };
    s2.shop = { ...s2.shop, name: 'Second Example' };
    s2.locations = [{ code: 'st', name: 'Store', kind: 'store', address: 'another city', geo: { lat_e6: 59_930_000, lon_e6: 30_360_000 } }];
    for (const l of s2.listings) for (const v of l.variants) { v.price.amount = Math.round(v.price.amount * 0.9); v.stock = [{ location: 'st', quantity: 100_000 }]; }
    shop2 = await org('shop2', P.shop2, s2.organization_claims, n => ({ behavior: shopBehavior(n, Object.assign(shopArbiterPolicy, { chains: [chain.did], policy })) }));
    await shop2.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
    await publishCatalog(shop2.node, indexers[0]!.ix.did, 'goods', s2);
    await shop2.node.register(indexers[0]!.ix.did, s2.disclose);
  }

  // the delivery service
  const carrierData = json<CarrierFile>(join(REPO('accord-node'), 'examples/carrier/carrier.json'));
  const carrier = await org('carrier', P.carrier, carrierData.organization_claims, n => ({ behavior: carrierBehavior(n, carrierData, Object.assign(carrierArbiterPolicy, { chains: [chain.did], policy, trust, min_carry_ms: 0 })) }));
  await carrier.node.fetchSchemas(indexers[0]!.ix.did, indexers[0]!.url);
  await publishCard(carrier.node, indexers[0]!.ix.did, carrierData);
  for (const x of indexers) { await carrier.node.fetchSchemas(x.ix.did, x.url); await carrier.node.register(x.ix.did, carrierData.disclose); }

  // the shop and the carrier have money for deposits (the arbiter's fee, the insurance premium)
  await mint(shop.node.payTo(), 1_000_000);
  await mint(carrier.node.payTo(), 1_000_000);
  if (shop2) await mint(shop2.node.payTo(), 1_000_000);

  // the buyer's agent: a person's passport, indexers, money
  const agent = await Agent.init(d('me'));
  await agent.applyCredential(verifier.did, url(vs), { name: 'Test Testov', birth_date: '1990-01-01' });
  const personDecision = agent.awaitCredential();
  await approveLast();
  await personDecision;
  for (const x of indexers) await agent.addIndexer(x.ix.did, x.url);
  parties.push(await agent.connectChain(chain));
  await mint(agent.payTo(), o.buyerFunds ?? 1_000_000);
  // wait until everyone sees their money (by network events)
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
