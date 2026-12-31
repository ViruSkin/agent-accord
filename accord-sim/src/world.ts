// The simulated world in one process: all the infrastructure, shops and carriers from the description (spec.ts),
// buyers with passports and money. Participants are the real code of the neighbouring repositories and talk over HTTP.
import { rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { blocksForScreen } from './blocks.ts';
import { HttpChannel, TrustFeed, generateKeyPair, tapTo, tap, toB64u, type Did, type Json, type KeyPair, type Envelope } from 'accord-core';
import { Accreditor, startServer as accServe } from '../../accord-accreditor/src/index.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier, startServer as verServe } from '../../accord-verifier/src/index.ts';
import { notaryPolicy } from '../../accord-verifier/examples/notary/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress, type DealEvent } from '../../accord-chain/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { publishCatalog, type ShopFile } from '../../accord-node/examples/shop/publish-catalog.ts';
import { shopBehavior } from '../../accord-node/examples/shop/shop-service.ts';
import { carrierBehavior, publishCard, type CarrierFile } from '../../accord-node/examples/carrier/carrier-service.ts';
import { followAccreditedArbiters, type PlanPolicy, type InsuranceChoice } from '../../accord-node/examples/commerce.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/commerce/buy.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Gateway } from '../../accord-gateway/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import { Insurer, startServer as insurerServe } from '../../accord-insurer/src/index.ts';
import { Issuer, MemoryAccounts, issuerServe, payFromAccount, type IssuerRef } from '../../accord-issuer/src/index.ts';
import type { WorldSpec, ShopSpec, CarrierSpec, BuyerSpec } from './spec.ts';

const REPO = (name: string) => new URL(`../../${name}/`, import.meta.url).pathname;
import { startHousehold, type Household } from './household.ts';
import { SPHERES } from './spheres/index.ts';
import { startAuthorities } from './authorities.ts';
import { Storage } from '../../accord-storage/src/index.ts';
import { readJson, type Registry, type Site, type Sphere, FOREIGN, SHARES } from './spheres/site.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

type Geo = { lat_e6: number; lon_e6: number };
/** What a participant shows about itself on the observer's screen (storefront, address, carrier card). */
export type Profile = Record<string, Json>;
export interface Participant { id: string; role: string; name: string; did: Did; url: string; /** Who has checked the documents. */ passport?: Did; places?: { name: string; geo: Geo; kind: string }[]; zone?: { center: Geo; radius_m: number }; profile?: Profile }
export interface SimOrg extends Participant { node: Node }
export interface SimBuyer { id: string; spec: BuyerSpec; agent: Agent; arbiters: ArbiterChoice;
  /** Events of the buyer's deals — immediately, by subscription to the Accord network. */
  onDeals(fn: (e: DealEvent) => void): () => void }
export interface SimWorld {
  spec: WorldSpec;
  accreditor: Accreditor;
  /** The world's Accord network: the network's did (used in agreements), address, name; the validator node itself. */
  chain: { did: Did; url: string; chain: string }; chainNode: ChainNode;
  /** Mint the world's money into a shielded wallet. */
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** The world's issuing bank: every participant has an account in baht and pays from it at the moment of a deal (ADR 0102). */
  bank: { issuer: Issuer; accounts: MemoryAccounts; ref: IssuerRef };
  indexers: { goods: { ix: Indexer; url: string }; food: { ix: Indexer; url: string } };
  shops: (SimOrg & { spec: ShopSpec })[];
  carriers: (SimOrg & { spec: CarrierSpec })[];
  buyers: SimBuyer[];
  /** A person whose refrigerator and car order by themselves (ADR 0110), with a workshop and a parking. */
  household: Household;
  /** The other spheres: taxi, food, booking a master, … — each with its own registry, services and people. */
  spheres: Sphere[];
  /** The first sphere is here. */
  peopled: Promise<void>;
  arbiters: { a: Arbiter; url: string }[];
  insurer: { i: Insurer; url: string };
  /** All participants: who, in what role, did and address — for the observer and the stories. */
  participants: Participant[];
  policy: PlanPolicy;
  /** A participant's money in the world's currency (cents): the shielded wallet and the bank account. */
  balance(did: Did): number;
  /** Top up a participant's bank account. */
  topUp(did: Did, amount: number): Promise<void>;
  /** A visitor of the public demo: a person's gateway with a passport, an address in the city and play money (visitors.ts). */
  visitor(v: { id: string; name: string }): Promise<{ gw: Gateway; arbiters: ArbiterChoice; leave(): void }>;
  /** Tell the screen who lives here now. */
  introduce(): void;
  stop(): void;
}

export async function startSimWorld(spec: WorldSpec, o: {
  dir: string; policy?: PlanPolicy; insurance?: boolean; log?: (s: string) => void;
  /** Observer hub (ws://…/tap): copies of all messages and records go there. For demonstration only. */
  observer?: string;
  /** Give the observer the participants' keys so that "god mode" can open sealed content. Default: yes. */
  reveal?: boolean;
  /** Which spheres live here besides shopping and the household (all by default). */
  spheres?: string[];
  /** Do not wait for the spheres: the world begins to live at once, and they join it one by one (a small server needs minutes for all of them). */
  gradually?: boolean;
}): Promise<SimWorld> {
  // the tap is switched on before the participants start: the observer also sees passports and accreditations being issued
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

  // trust: an accreditor "in the role of a state", a "notary" verifier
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
  log('trust: accreditor and verifier');

  // money: the Accord network — our own validator, an issuer of the world's currency with an attested reserve
  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier, depositoryKeys] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  // the authorities come up before the genesis: their addresses are in it, wallets take the keys for the copies from them
  const authorities = await startAuthorities(d('authorities'), s => { stops.push(s); return url(s); });
  const genesis = bindGenesis({ v: 0, chain: 'accord-sim', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: depositoryKeys.did, roles: ['depository'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }, { subject: verifier.did, roles: ['verifier'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS, audit: authorities.audit([cur, FOREIGN, ...SHARES]) });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: cur, amount: 1_000_000_000_000, until: t0 + YEAR });
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: FOREIGN, amount: 10_000_000_000, until: t0 + YEAR });
  for (const x of SHARES) await rv.must('reserve.attest', { issuer: depositoryKeys.did, currency: x, amount: 10_000_000, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  /** Keeps the shares of companies: a share on the network stands for one in its register. */
  const depository = await Party.open({ dir: d('depository'), keys: depositoryKeys, url: chain.url, chain: chain.chain });
  const parties = new Map<Did, Party>();
  const mint = async (to: ShieldedAddress, amount: number, unit = cur) => { const r = await (SHARES.includes(unit) ? depository : issuer).wallet.mintTo(to, amount, unit); if (!r.ok) throw new Error(`mint: ${r.error}`); };
  // the world's bank: an issuer with client accounts; participants' money is in accounts and is minted into the wallet at the moment of payment
  const accounts = new MemoryAccounts();
  const bankIssuer = new Issuer(issuer, accounts, { currencies: [cur] });
  const bankS = issuerServe(bankIssuer, 0, '127.0.0.1', 'Andaman Bank'); stops.push(bankS);
  const bankRef: IssuerRef = { did: issuer.did, url: url(bankS) };
  /** Open a bank account for a participant and pay from it. */
  const fund = (p: Party, amount: number) => { accounts.open(p.keys.did, cur, amount); payFromAccount(p, bankRef); };
  /** A participant on the network: its wallet is for the balance and top-ups; the observer gets its deal events and balance. */
  const joined = (did: Did, p: Party) => { parties.set(did, p); if (tapConn) bridge(did, p); return p; };
  add({ id: 'chain', role: 'ledger', name: 'Accord network', did: chain.did, url: chain.url });
  add({ id: 'depository', role: 'issuer', name: 'Shares Depository', did: depository.did, url: chain.url });
  add({ id: 'bank', role: 'issuer', name: 'Andaman Bank', did: issuer.did, url: bankRef.url });

  const audits = authorities.start(chainNode, add, () => introduce());
  // a storage: it serves the journals of others while they are offline
  const storage = Storage.init(d('storage'), { owners: 'any' }), storageS = storage.serve({ port: 0 }); stops.push(storageS);
  add({ id: 'storage', role: 'storage', name: 'Island Data Storage', did: storage.did, url: url(storageS) }, storage.keys);

  // tap for the observer: the network uses its own connection, bypassing envelopes, so the world itself relays what each
  // participant sees: events of its deals and its balance (only for the demo screen, outside the protocol)
  const bridgeStops: (() => void)[] = [];
  const envId = () => toB64u(crypto.getRandomValues(new Uint8Array(16)));
  const say = (did: Did, type: string, body: Json) => tap({ seen_by: did, dir: 'in', channel: 'ws',
    envelope: { v: 0, id: envId(), from: chain.did, to: did, type, created_at: new Date().toISOString(), body } as unknown as Envelope });
  // the bank account is the bank's own books, outside the network; the screen gets the balance at the moment of change
  if (tapConn) bridgeStops.push(accounts.listen((holder, c, balance) => { if (parties.has(holder)) say(holder, 'chain.bank', { did: holder, balances: { [c]: balance } }); }));
  /** Whether the participant is a side of this deal: one of its role keys is theirs. */
  const isSide = (p: Party, id: string) => { const d = p.deal(id); try { const k = d && p.keyFor(id).did; return !!k && (d.drawn === k || Object.values(d.keys).includes(k)); } catch { return false; } };
  function bridge(did: Did, p: Party) {
    // the network tells everybody about every deal; the screen shows a participant only its own
    bridgeStops.push(p.on(e => { if (isSide(p, e.escrow)) say(did, 'chain.deal', { escrow: e.escrow, kind: e.kind, change: e.change, ...(e.line ? { line: e.line as unknown as Json } : {}) } as Json); }));
    let last = -1, on = true;
    const arm = () => { if (on) void p.wallet.waitUntil(() => p.wallet.balance(cur) !== last).then(() => { last = p.wallet.balance(cur); say(did, 'chain.balance', { did, balances: { [cur]: last } }); arm(); }); };
    arm();
    bridgeStops.push(() => { on = false; });
  }

  // the blockchain itself: every block as anybody can read it, and next to it what only the sides know
  if (tapConn) bridgeStops.push(blocksForScreen(chainNode, parties, body => say(chain.did, 'chain.block', body)));

  // arbiters (accredited with a stake) and the insurer
  const arbiters: SimWorld['arbiters'] = [];
  const stake = 5_000_000;   // 50 000 ฿
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: stake, currency: cur } });
  // fees are brackets by deal amount (one fee per bracket, so it does not reveal the amount)
  const tariffs = [
    [{ upto: 100_000, fee: 2_000 }, { upto: 500_000, fee: 10_000 }, { upto: 5_000_000, fee: 60_000 }, { upto: 50_000_000, fee: 95_000 }, { upto: null, fee: 180_000 }],
    [{ upto: 100_000, fee: 3_000 }, { upto: 500_000, fee: 15_000 }, { upto: 5_000_000, fee: 90_000 }, { upto: 50_000_000, fee: 100_000 }, { upto: null, fee: 200_000 }],
  ];
  for (const [i, brackets] of [[1, tariffs[0]!], [2, tariffs[1]!]] as const) {
    const name = `${['Andaman', 'Siam Trade'][i - 1]} Arbitration`;
    const a = await Arbiter.init(d(`arbiter${i}`), { dispute_answer_ms: 0, name, tariff: { currency: cur, brackets } });
    const s = arbiterServe(a, 0); stops.push(s);
    a.node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
    joined(a.did, await a.node.connectChain(chain));
    await issuer.client.must('issue', { to: a.did, currency: cur, amount: stake });   // the stake is an open transaction
    await a.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake, currency: cur, name });
    const dec = a.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(p => p.verifier === a.did)!.id);
    await dec;
    arbiters.push({ a, url: url(s) });
    add({ id: `arbiter${i}`, role: 'arbiter', name, did: a.did, url: url(s) }, a.node.keys);
  }
  const insurer = await Insurer.init(d('insurer'), { name: 'Andaman Cargo Insurance', tariff: { bp: 100, min: 2_000, max: 300_000, currency: cur }, max_coverage: 100_000_000 });
  // the arbiters the insurer trusts — from the accreditor's journal (filled by subscription, below)
  const insurerArbiters: Did[] = [];
  const insS = insurerServe(insurer, 0, '127.0.0.1', { arbiters: insurerArbiters }); stops.push(insS);
  insurer.node.setConfig({ public_url: url(insS), chain: { url: chain.url, chain: chain.chain } });
  await fund(joined(insurer.did, await insurer.node.connectChain(chain)), 500_000_000);
  add({ id: 'insurer', role: 'insurer', name: 'Andaman Cargo Insurance', did: insurer.did, url: url(insS) }, insurer.node.keys);
  log('arbiters and insurer');

  // indexers: a general one and a grocery one, each with its own schemas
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

  // organisations: a passport from the verifier, a service, money for deposits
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
    await fund(joined(node.did, await node.connectChain(chain)), 50_000_000);    // ฿500,000 for deposits; deals arrive immediately, by subscription
    const p = { id, role, name, did: node.did, url: url(server), node };
    await node.useStorage(storage.did, url(storageS));
    add({ id, role, name, did: node.did, url: url(server), passport: verifier.did, ...where }, node.keys);
    return p;
  }
  const insurance: InsuranceChoice | null = o.insurance === false ? null : { insurer: insurer.did, url: url(insS), premium_cap: { bp: 300, max: 500_000 }, min_goods: 500_000 };   // we insure orders from ฿5,000

  // powers of attorney: whose passports the parties trust when someone acts for a principal
  const powerFeed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true }); await powerFeed.start(); feeds.push(powerFeed);
  const trust = () => powerFeed.view;

  const shops: SimWorld['shops'] = [];
  for (const s of spec.shops) {
    const policyObj = { arbiters: [] as Did[], require_arbiter: false, chains: [chain.did], policy, trust, ...(insurance ? { insurance } : {}) };
    followAccreditedArbiters(sharedFeed, policyObj.arbiters);
    const o2 = await org(s.id, 'shop', s.shop.name, s.organization_claims, n => ({ behavior: shopBehavior(n, policyObj) }), { places: s.locations.map(l => ({ name: l.name, geo: l.geo, kind: l.kind })),
      profile: { kind: s.kind, description: s.shop.description, locations: s.locations.map(l => ({ code: l.code, name: l.name, address: l.address, hours: l.hours, kind: l.kind })) } });
    for (const sch of s.schemas) {
      const ix = indexers[sch];
      await o2.node.fetchSchemas(ix.ix.did, ix.url);
      // only groceries go to the grocery index (a hypermarket also sells appliances)
      const file = sch === 'food' ? { ...s, listings: s.listings.filter(l => l.category.startsWith('food.')) } : s;
      await publishCatalog(o2.node, ix.ix.did, sch, file as unknown as ShopFile);
      await o2.node.register(ix.ix.did, s.disclose);
    }
    shops.push({ ...o2, spec: s });
    log(`shop: ${s.shop.name} — ${s.listings.length} listings`);
  }
  const carriers: SimWorld['carriers'] = [];
  for (const c of spec.carriers) {
    const policyObj = { arbiters: [] as Did[], require_arbiter: false, chains: [chain.did], policy, trust };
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
    log(`carrier: ${c.card.name}`);
  }

  // buyers: a person's passport, both indexers, money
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
    add({ id: b.id, role: 'buyer', name: b.name, did: agent.did, url: '', passport: verifier.did, places: [{ name: `${b.address.house} ${b.address.street}`, geo: b.zone, kind: 'home' }], profile: { area: b.district, address: b.address_line, phone: b.address.phone } }, agent.keys);
  }
  log(`buyers: ${buyers.length}`);
  const accepted: Did[] = [];
  followAccreditedArbiters(sharedFeed, accepted);
  const household = await startHousehold({ dir: o.dir, spec: spec.household, currency: cur, policy, chain, accreditor: { did: accreditor.did, url: url(as) }, indexers: [indexers.goods, indexers.food].map(x => ({ did: x.ix.did, url: x.url })),
    arbiters: { get trusted() { return sharedFeed.arbiters(); } }, accepted, trust, joined, add, org,
    passport: async (agent, claims) => { await agent.applyCredential(verifier.did, url(vs), claims); const dec = agent.awaitCredential(); await verifier.approve(verifier.applications().at(-1)!.id); await dec; },
    bank: (agent, funds) => { accounts.open(agent.did, cur, funds); agent.setBankAccount(bankRef); } });
  log(`household: ${spec.household.name}, a refrigerator and a car`);
  // the other spheres: the world gives them places, passports and money, and does not know what they do
  const siteStops: (() => void)[] = [];
  const cash = async (p: Party, units: Record<string, number> = {}) => { for (const [unit, n] of Object.entries(units)) { await mint(p.address, n, unit); await p.wallet.waitBalance(unit, n); } };
  const regulator = generateKeyPair(), judges = [generateKeyPair(), generateKeyPair(), generateKeyPair()].map(k => k.did), HOUR = 3_600_000;
  const site: Site = { prices: new Map(),
    supervision: { trust: { regulators: [regulator.did], judges, min_bp: 1_000, max_every_ms: HOUR },
      async back(r, amount) {
        if (!participants.some(p => p.id === 'supervision')) add({ id: 'supervision', role: 'office', name: 'Financial Supervision Office', did: regulator.did, url: '', profile: { description: 'Watches the reserves behind insurance and bank deposits' } }, regulator);
        const bound = await r.node.bindPassport(); if (!bound.ok) throw new Error(`passport in the network: ${bound.error}`);
        await issuer.client.must('issue', { to: r.node.did, currency: cur, amount });
        await r.lock({ amount, currency: cur, regulator: regulator.did, terms: { judges, need: 2, answer_ms: 24 * HOUR, decide_ms: 24 * HOUR, hold_ms: 24 * HOUR, backs: { min_bp: 1_000, every_ms: HOUR } } });
      } },
    dir: o.dir, currency: cur, chain, trustedChains, accreditor: { did: accreditor.did, url: url(as) }, arbiters: { get trusted() { return sharedFeed.arbiters(); } }, accepted, feed: powerFeed,
    notary: { v: verifier, url: url(vs) }, add, introduce: () => introduce(), who: k => participants.find(p => p.did.startsWith(`did:accord:${k}`))?.name, onStop: fn => { siteStops.push(fn); },
    async registry(id, name, policy, kinds) {
      const v = await Verifier.init(d(id), policy), s = verServe(v, 0); stops.push(s);
      await v.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name, kinds, url: url(s), contact: `claims@${id}.example` });
      const decided = v.awaitAccreditation();
      await accreditor.approve(accreditor.applications().find(a => a.verifier === v.did)!.id);
      await decided;
      // the services learn of the accreditation from the accreditor's journal: before that they would refuse the passports of this registry
      const seen = () => !!powerFeed.view.accreditationFor(v.did, kinds[0]!, new Date());
      await new Promise<void>(ok => { const off = powerFeed.onChange(() => { if (seen()) { off(); ok(); } }); if (seen()) { off(); ok(); } });
      add({ id, role: 'verifier', name, did: v.did, url: url(s) }, v.keys);
      return { v, url: url(s) };
    },
    async known(r) {
      const c = await ChainClient.connect(chain.url, chainAccreditor, chain.chain);
      try { await c.must('accredit', { subject: r.v.did, roles: ['verifier', 'people'], until: Date.now() + YEAR }); } finally { c.close(); }
    },
    async indexer(id, name, example, config, extra) {
      const ix = await Indexer.init(d(id), [readJson('accord-indexer', `examples/${example}/schema.json`)], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], chains: trustedChains, ...config } as typeof ixCfg);
      let handlers = {};
      if (extra) {
        const wallet = await Party.open({ dir: join(d(id), 'chain'), keys: ix.keys, url: chain.url, chain: chain.chain });
        siteStops.push(() => wallet.close());
        await fund(joined(ix.did, wallet), 1_000_000);
        handlers = await extra(ix, wallet);
      }
      const s = await ixServe(ix, 0, '127.0.0.1', { extra: handlers }); stops.push(s);
      add({ id, role: 'indexer', name, did: ix.did, url: url(s) });
      return { ix, did: ix.did, url: url(s) };
    },
    async member(m) {
      const node = await Node.init(d(m.id), { name: m.name });
      if (m.connected) await node.connectChain(chain);
      const s = nodeServe(node, 0, '127.0.0.1', m.serve(node)); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      await passport(node, m.from, m.claims, m.kind ?? 'organization');
      await fund(joined(node.did, await node.connectChain(chain)), m.funds ?? 5_000_000);
      await cash(node.party!, m.cash);
      add({ id: m.id, role: m.role, name: m.name, did: node.did, url: url(s), passport: m.from.v.did, ...m.where }, node.keys);
      return { node, did: node.did, url: url(s) };
    },
    async person(p) {
      const agent = await Agent.init(d(p.id));
      await passport(agent, p.from, { name: p.name, document: { country: 'TH', number: `person-${p.id}` }, ...p.claims });
      agent.addAccreditor(accreditor.did, url(as));
      for (const ix of p.indexers ?? []) await agent.addIndexer(ix.did, ix.url);
      joined(agent.did, await agent.connectChain(chain));
      accounts.open(agent.did, cur, p.funds ?? 10_000_000);
      agent.setBankAccount(bankRef);
      await cash(agent.party!, p.cash);
      siteStops.push(() => agent.close());
      add({ id: p.id, role: 'person', name: p.name, did: agent.did, url: '', passport: p.from.v.did, profile: { area: p.area, address: `${p.area}, Phuket` } }, agent.keys);
      return agent;
    },
  };
  /** A passport from a registry; the notary decides by hand, the others by their policy. */
  async function passport(who: Node | Agent, r: Registry, claims: Record<string, Json>, kind?: 'person' | 'organization' | 'vehicle') {
    if (who instanceof Agent) await who.applyCredential(r.v.did, r.url, claims); else await who.applyCredential(r.v.did, r.url, claims, kind);
    const dec = who.awaitCredential();
    if (r.v === verifier) await verifier.approve(verifier.applications().filter(a => a.subject === who.did).at(-1)!.id);
    await dec;
  }
  // for the observer: who is who and where (keys only if opening sealed content is allowed)
  const introduce = () => void tapConn?.send({ type: 'registry', registry: { world: { name: spec.city.name, center: spec.city.center, currency: spec.currency },
    participants: participants.map(p => ({ ...p, ...(o.reveal !== false && secrets.has(p.did) ? { secret: toB64u(secrets.get(p.did)!.secretKey), next: secrets.get(p.did)!.keyset.next } : {}) })) } });
  // the spheres do not depend on each other: they are set up at the same time, or one by one in a world that already lives
  const spheres: Sphere[] = [], names = o.spheres ?? Object.keys(SPHERES);
  let stopped = false, first = () => {};
  const peopled = new Promise<void>(r => { first = r; });
  const settle = async (name: string) => { spheres.push(await SPHERES[name]!(site)); log(`sphere: ${name}`); first(); };
  if (o.gradually) void (async () => {
    for (const name of names) {
      if (stopped) return;
      await settle(name).catch(e => { if (!stopped) console.error(`sphere ${name} has not started: ${(e as Error).message}`); });
      if (!stopped) introduce();
    }
    if (!stopped && names.length) spheres.push(audits);
  })();
  else { await Promise.all(names.map(settle)); if (names.length) spheres.push(audits); }
  introduce();
  let visits = 0;
  const visitor: SimWorld['visitor'] = async v => {
    const home = spec.buyers[visits++ % spec.buyers.length]!;
    const gw = await Gateway.init(d(v.id), { zone: home.zone, address: { ...home.address, recipient: v.name } });
    await passport(gw.agent, { v: verifier, url: url(vs) }, { name: v.name, birth_date: '1990-01-01' });
    gw.agent.addAccreditor(accreditor.did, url(as));
    for (const ix of [indexers.goods, indexers.food]) await gw.agent.addIndexer(ix.ix.did, ix.url);
    accounts.open(gw.did, cur, 20_000_00);
    gw.agent.setBankAccount(bankRef);
    await gw.connectChain(chain);
    joined(gw.did, gw.agent.party!);
    add({ id: v.id, role: 'buyer', name: v.name, did: gw.did, url: '', passport: verifier.did, places: [{ name: `${home.address.house} ${home.address.street}`, geo: home.zone, kind: 'home' }], profile: { area: 'A visitor of this page', address: home.address_line, guest: true } }, gw.agent.keys);
    return { gw, arbiters: { get trusted() { return sharedFeed.arbiters(); } }, leave() {
      gw.agent.close(); parties.delete(gw.did);
      // their latest deals are still on the screen: the names of the last ones stay for a while
      const old = participants.filter(p => p.profile?.guest).slice(0, -20);
      for (const p of old) { participants.splice(participants.indexOf(p), 1); secrets.delete(p.did); }
    } };
  };

  return {
    visitor, introduce,
    spec, accreditor, chain, chainNode, mint, indexers, shops, carriers, buyers, household, spheres, peopled, arbiters, insurer: { i: insurer, url: url(insS) }, participants, policy,
    bank: { issuer: bankIssuer, accounts, ref: bankRef },
    balance: did => (parties.get(did)?.wallet.balance(cur) ?? 0) + (accounts.balance(did, cur) ?? 0),
    topUp: async (did, amount) => { if (!parties.has(did)) throw new Error('the participant is not on the network'); accounts.open(did, cur, amount); },
    stop: () => { stopped = true; for (const u of bridgeStops) u(); household.stop(); for (const f of siteStops) f(); for (const b of buyers) b.agent.close(); for (const f of feeds) f.stop(); for (const s of stops) s.stop(true);
      for (const p of [issuer, depository, ...parties.values()]) { try { p.close(); } catch { /* */ } } accreditor.disconnectChain(); chainNode.stop(); tapConn?.close(); },
  };
}
