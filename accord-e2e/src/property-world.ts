// The world of the "transfer of title" sphere (ADR 0078): an accreditor, a registry of people and organizations, an Accord network, an arbiter, two title registries —
// transport (cars, bikes: registers immediately on application) and land (housing: after a check by a person), a listing
// indexer, sellers and buyers.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { propertyRegistryPolicy } from '../../accord-verifier/examples/property-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Registry } from '../../accord-node/examples/property/registry-service.ts';
import { Seller, publishListings, type Listing } from '../../accord-node/examples/property/seller-service.ts';
import { Lender } from '../../accord-node/examples/property/lender-service.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/property/buy.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

/** Time limits: registration at the transport and land registries, handover of the item (later than both). */
export interface SaleTimingOpts { transport_ms: number; land_ms: number; handover_ms: number }
export interface PropertyWorld {
  dir: string; chain: { did: Did; url: string; chain: string };
  arbiter: { a: Arbiter; url: string }; arbiters: ArbiterChoice;
  /** The court of the jurisdiction: registries execute its warrants (ADR 0083). */
  court: ReturnType<typeof generateKeyPair>;
  /** The transport registry (immediately on application) and the land registry (after a check by a person). */
  transport: Registry; land: Registry;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** A seller: the objects are recorded in their name in the registry; titleFrom — shows someone else's document (a fraudster). */
  addSeller(name: string, o: { kind: 'person' | 'company'; registry: 'transport' | 'land'; items: Omit<Listing, 'title'>[]; titleFrom?: Seller; earnest?: { bp: number; due_ms: number; counter_ms: number }; funds?: number; installments?: { down_bp: number; installments: number; rate_bp: number; period_ms: number; grace_ms: number } }): Promise<Seller>;
  addBuyer(name: string, funds: number): Promise<Agent>;
  /** A lienholder bank (an organization with a passport). */
  addLender(name: string, o?: { credit?: { ltv_bp: number; installments: number; rate_bp: number; period_ms: number; grace_ms: number }; funds?: number }): Promise<Lender>;
  /** A secured loan: the bank records the loan, the lien is in the registry on the bank's application, the listing names the bank for repayment. */
  pledge(lender: Lender, seller: Seller, property: string, payoff: number, note: string): void;
  lenderUrl(l: Lender): string;
  sellerUrl(s: Seller): string;
  stop(): void;
}

export async function startPropertyWorld(o: { dir: string; timing: SaleTimingOpts }): Promise<PropertyWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), propertyRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of people and organizations', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-property', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR },
      { subject: registry.did, roles: ['verifier', 'people', 'reserve'], until: t0 + YEAR }],   // an organization passport from the registry — an organization's limit in the network
    params: DEFAULT_PARAMS });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  parties.push(issuer);
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, CUR); if (!r.ok) throw new Error(`mint: ${r.error}`); };

  // an arbiter is required in property deals: a stake in the network, accreditation
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Property Arbitration Court', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 1_000_000, fee: 20_000 }, { upto: null, fee: 50_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Property Arbitration Court' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/property-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);


  // the title registries are organizations with a title_registry passport
  const court = generateKeyPair();
  const registries: Record<'transport' | 'land', Registry> = {} as never;
  const lenderUrls = new Map<Did, string>(), lenders: Lender[] = [], sellers: Seller[] = [];
  const regUrls: Record<string, string> = {};
  for (const [k, name, term, fee, duty_bp, auto] of [['transport', 'Department of Land Transport', o.timing.transport_ms, 50_000, 50, true], ['land', 'Phuket Land Department', o.timing.land_ms, 100_000, 200, false]] as const) {
    const node = await Node.init(d(`registry-${k}`));
    await node.applyCredential(registry.did, url(rs), { legal_name: name, title_registry: true }, 'organization');
    await node.awaitCredential();
    const r = new Registry(node, { chains: [chain.did], trust: feed, courts: [court.did], fee: { amount: fee, currency: CUR }, duty_bp, term_ms: term, auto });
    const s = nodeServe(node, 0, '127.0.0.1', { behavior: r.behavior(), extra: r.handlers() }); stops.push(s);
    node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
    parties.push(await node.connectChain(chain));
    // the registry revokes documents at every registration — transactions within the organization's limit
    const bound = await node.bindPassport(); if (!bound.ok) throw new Error(`registry passport in the network: ${bound.error}`);
    registries[k] = r; regUrls[k] = url(s);
  }

  return {
    dir: o.dir, chain, arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } }, mint,
    transport: registries.transport, land: registries.land, court,
    async addSeller(name, c) {
      const node = await Node.init(d(name));
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      const org = c.kind === 'company';
      await node.applyCredential(registry.did, url(rs), org ? { legal_name: name } : { name, document: { country: 'TH', number: `seller-${name}` } }, org ? 'organization' : 'person');
      await node.awaitCredential();
      const reg = registries[c.registry];
      const sl = new Seller(node, { chains: [chain.did], arbiters, registry: { did: reg.did, url: regUrls[c.registry]! }, handover_ms: o.timing.handover_ms, ...(c.earnest ? { earnest: c.earnest } : {}), ...(c.installments ? { installments: c.installments } : {}) });
      sellers.push(sl);
      for (const it of c.items) sl.list({ ...it, title: c.titleFrom ? c.titleFrom.listings.values().next().value!.title : reg.enroll(node.did, { property: it.property, kind: it.kind, description: it.description }) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: sl.behavior() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishListings(sl, ix.did);
      await node.register(ix.did, org ? ['organization', 'legal_name'] : ['human']);
      const funds = c.funds ?? 500_000;
      await mint(node.payTo(), funds);
      await node.party!.wallet.waitBalance(CUR, funds);
      return sl;
    },
    async addLender(name, lo) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name }, 'organization');
      await node.awaitCredential();
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      const l = new Lender(node, { chains: [chain.did], arbiters, ...(lo?.credit ? { credit: lo.credit } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: l.behavior() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      lenderUrls.set(l.did, url(s)); lenders.push(l);
      if (lo?.funds) { await mint(node.payTo(), lo.funds); await node.party!.wallet.waitBalance(CUR, lo.funds); }
      return l;
    },
    lenderUrl(l) { return lenderUrls.get(l.did)!; },
    sellerUrl(s) { return String(s.node.config().public_url); },
    pledge(lender, seller, property, payoff, note) {
      const it = seller.listings.get(property);
      if (!it) throw new Error('no such listing');
      lender.lend({ property, borrower: seller.did, payoff: { amount: payoff, currency: CUR }, note });
      registries[seller.opts.registry.did === registries.land.did ? 'land' : 'transport'].encumber(property, { kind: 'pledge', by: lender.did, note });
      seller.list({ ...it, payoff: { lender: lender.did, url: lenderUrls.get(lender.did)! } });
    },
    async addBuyer(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `buyer-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { for (const l of lenders) l.stop(); for (const s of sellers) s.stop(); for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
