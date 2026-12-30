// The world of the "works" sphere (ADR 0036): an accreditor, a registry of tradespeople with permits, an Accord network, an arbiter, a works indexer,
// contractors (home tradespeople and remote workers) with estimates, customers.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { worksRegistryPolicy, type OwnersBook } from '../../accord-verifier/examples/works-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Contractor, publishServices, type Estimate } from '../../accord-node/examples/works/contractor-service.ts';
import type { Trade, Money } from '../../accord-node/examples/works/profile.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/works/order.ts';

export const CUR = 'RUB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface WorksTiming { day_ms: number; grace_ms: number; accept_ms: number }
export interface ServiceSpec { trade: Trade; title: string; price_from: Money; location?: { lat_e6: number; lon_e6: number }; radius_m?: number; remote: boolean }
export interface WorksWorld {
  dir: string; chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  registry: Verifier; registryUrl: string; accreditor: Accreditor; accreditorUrl: string;
  indexer: { ix: Indexer; url: string };
  /** The accreditors, verifiers and arbiters trusted here, live. */
  feed: TrustFeed;
  arbiter: { a: Arbiter; url: string }; arbiters: ArbiterChoice;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  addContractor(name: string, o: { kind: 'company' | 'private'; permits?: string[]; services: ServiceSpec[]; estimate: Estimate; trades?: Trade[]; warranty?: { days: number; fix_days: number; bp: number }; earnest?: { bp: number; due_days: number; counter_days: number }; funds?: number }): Promise<Contractor>;
  addClient(name: string, funds: number): Promise<Agent>;
  /** The network trusts passports of this world's registry: a participant adds theirs to the anonymous list and has the limit of a passport. */
  acceptPassports(): Promise<void>;
  stop(): void;
}

export async function startWorksWorld(o: { dir: string; timing: WorksTiming; owners?: OwnersBook }): Promise<WorksWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), worksRegistryPolicy({ owners: o.owners }));
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of tradespeople', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-works', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }],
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

  // an arbiter is required in works: a stake in the network, accreditation
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Works Arbitration Court', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 1_000_000, fee: 20_000 }, { upto: null, fee: 50_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Works Arbitration Court' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/works-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  return {
    dir: o.dir, feed, chain, trustedChains, registry, registryUrl: url(rs), accreditor, accreditorUrl: url(as), indexer: { ix, url: url(is) },
    arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } }, mint,
    async acceptPassports() {
      const c = await ChainClient.connect(chain.url, chainAccreditor, chain.chain);
      try { await c.must('accredit', { subject: registry.did, roles: ['verifier', 'people'], until: Date.now() + YEAR }); } finally { c.close(); }
    },
    async addContractor(name, c) {
      const node = await Node.init(d(name));
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      await node.applyCredential(registry.did, url(rs), c.kind === 'company' ? { legal_name: name, permits: c.permits ?? [] } : { name, document: { country: 'TH', number: `master-${name}` }, permits: c.permits ?? [] }, c.kind === 'company' ? 'organization' : 'person');
      await node.awaitCredential();
      const ct = new Contractor(node, { chains: [chain.did], trust: feed, arbiters, trades: c.trades ?? c.services.map(s => s.trade), estimate: c.estimate, ...o.timing, ...(c.warranty ? { warranty: c.warranty } : {}), ...(c.earnest ? { earnest: c.earnest } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: ct.behavior(), extra: ct.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishServices(ct, ix.did, { name, kind: c.kind }, c.services);
      await node.register(ix.did, c.kind === 'company' ? ['organization', 'legal_name'] : ['human']);
      const funds = c.funds ?? 200_000;
      await mint(node.payTo(), funds);
      await node.party!.wallet.waitBalance(CUR, funds);
      return ct;
    },
    async addClient(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `client-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
