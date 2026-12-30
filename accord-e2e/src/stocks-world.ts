// The world of the "securities" sphere (ADR 0091–0093): an accreditor, a registry of venues and investors, an Accord network with money (an issuer)
// and securities (a depository), an arbiter, a securities indexer, a call auction venue, investors with money and securities.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { stocksRegistryPolicy } from '../../accord-verifier/examples/stocks-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import { Venue, publishListings, type VenueOptions } from '../../accord-node/examples/stocks/venue-service.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Auditor } from '../../accord-auditor/src/auditor.ts';
import { BenefitsAgency } from '../../accord-node/examples/benefits/agency-service.ts';
import type { Program } from '../../accord-node/examples/benefits/profile.ts';
import { Salon, type SalonOptions } from '../../accord-node/examples/appointment/salon-service.ts';
import { Payroll, type PayrollOptions } from '../../accord-node/examples/payroll/employer-payroll.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface StocksWorld {
  dir: string; chain: { did: Did; url: string; chain: string };
  arbiter: { a: Arbiter; url: string }; arbiters: { trusted: { did: Did; url: string }[] };
  indexer: { ix: Indexer; url: string };
  /** The trusted network (for closure certificates). */
  trusted: { chain: Did; validators: Did[] }[];
  addVenue(name: string, o: Omit<VenueOptions, 'chains' | 'arbiters'> & { listings: { asset: string; name: string }[]; licensed?: boolean;
    make?: (node: Node, opts: VenueOptions) => Venue }): Promise<{ venue: Venue; url: string; crash(): void; restart(): Promise<Venue> }>;
  /** An investor with money and securities (the depository issues securities against an entry in the register). */
  addInvestor(name: string, o: { money?: number; shares?: Record<string, number>; /** the number of the identity document (one person — one number) */ number?: string }): Promise<Agent>;
  /** An employer with money and shares for wages (profile payroll/v0). */
  addEmployer(name: string, o: { money: number; shares?: Record<string, number>; price?: PayrollOptions['price'] }): Promise<{ payroll: Payroll; url: string }>;
  /** An organization with a passport of an agency of this kind (signs documents). */
  addOffice(name: string, agency: string): Promise<Node>;
  /** An agency that pays benefits (profile benefits/v0) in money or in shares. */
  addAgency(name: string, kind: string, o: { programs: Program[]; funds: Record<string, number> }): Promise<{ agency: BenefitsAgency; url: string }>;
  /** A salon (profile appointment/v0). */
  addSalon(name: string, o: Omit<SalonOptions, 'chains' | 'arbiters' | 'currency'>): Promise<{ salon: Salon; url: string }>;
  /** The treasury of the tax authority (with tax_bp): the withheld tax comes here. */
  treasury: Party | null;
  /** The network trusts passports of this world's registry: a participant adds theirs to the anonymous list and has the limit of a passport. */
  acceptPassports(): Promise<void>;
  stop(): void;
}

/** The registry of this world also names state agencies. */
function registryPolicy() {
  const p = stocksRegistryPolicy(), derive: typeof p.derive = async (kind, c, now, ctx) => ({ ...await p.derive!(kind, c, now, ctx), ...(kind === 'organization' && typeof c.agency === 'string' ? { agency: c.agency } : {}) });
  return { ...p, derive };
}

export async function startStocksWorld(o: { dir: string; assets: string[]; tax_bp?: number }): Promise<StocksWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [], venues: Venue[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), registryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of venues and investors', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, reserveVerifier, issuerKeys, depositoryKeys] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const auditors = o.tax_bp === undefined ? [] : await Promise.all(['Court', 'Revenue Department'].map(name => Auditor.init(d(`audit-${name}`), { name })));
  const auditUrls = auditors.map(a => { const s = nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() }); stops.push(s); return url(s); });
  const genesis = bindGenesis({ v: 0, chain: 'accord-stocks', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR },
      { subject: depositoryKeys.did, roles: ['depository'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS,
    ...(auditors.length ? { audit: { jurisdictions: [{ code: 'TH', members: auditors.map((a, i) => ({ did: a.did, name: a.node.config().name ?? 'auditor', keyset: a.keys.keyset, url: auditUrls[i]!, ...(i === 1 ? { tax: true } : {}) })), k: 2, currencies: [CUR, ...o.assets] }] } } : {}) });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  // an entry in the depository's register: securities in its nominee account
  for (const a of o.assets) await rv.must('reserve.attest', { issuer: depositoryKeys.did, currency: a, amount: 1_000_000, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  const depository = await Party.open({ dir: d('depository'), keys: depositoryKeys, url: chain.url, chain: chain.chain });
  parties.push(issuer, depository);
  let treasury: Party | null = null;
  if (auditors.length) {
    treasury = await Party.open({ dir: d('treasury'), keys: generateKeyPair(), url: chain.url, chain: chain.chain }); parties.push(treasury);
    const c = await ChainClient.connect(chain.url, auditors[1]!.keys, chain.chain);
    await c.must('tax.rate', { currency: CUR, rates: [{ kind: 'standard', bp: 2_000 }, { kind: 'wages', bp: o.tax_bp! }], treasury: await treasury.treasury([CUR]) } as never); c.close();
  }
  const give = async (p: Party, amount: number, asset: string) => {
    const r = await (asset === CUR ? issuer : depository).wallet.mintTo(p.address, amount, asset);
    if (!r.ok) throw new Error(`minting ${asset}: ${r.error}`);
    await p.wallet.waitBalance(asset, amount);
  };

  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Securities Arbitration Court', tariff: { currency: CUR, brackets: [{ upto: null, fee: 1_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Securities Arbitration Court' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;

  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);
  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/stocks-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);
  const arbiters = { trusted: [{ did: arbiter.did, url: url(ars) }] };

  return {
    dir: o.dir, chain, arbiter: { a: arbiter, url: url(ars) }, arbiters, indexer: { ix, url: url(is) }, trusted: trustedChains, treasury,
    async acceptPassports() {
      const c = await ChainClient.connect(chain.url, chainAccreditor, chain.chain);
      try { await c.must('accredit', { subject: registry.did, roles: ['verifier', 'people'], until: Date.now() + YEAR }); } finally { c.close(); }
    },
    async addVenue(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, ...(c.licensed === false ? {} : { venue_license: true }) }, 'organization');
      await node.awaitCredential();
      const { listings, licensed: _l, make, ...rest } = c;
      const vo: VenueOptions = { ...(process.env.STOCKS_LOG ? { log: (s: string) => console.error(`[${name}] ${s}`) } : {}), ...rest, chains: [chain.did], arbiters: [arbiter.did] };
      const v = make ? make(node, vo) : new Venue(node, vo);
      venues.push(v);
      // the node's behavior goes through a reference to the current venue: a restart replaces the venue, not the node
      const ref = { v };
      const proxy = Object.fromEntries(Object.entries(v.behavior()).map(([k, f]) => [k, typeof f === 'function' ? (...a: unknown[]) => (ref.v.behavior() as unknown as Record<string, (...x: unknown[]) => unknown>)[k]!(...a) : f])) as unknown as ReturnType<Venue['behavior']>;
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: proxy }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishListings(v, ix.did, { name }, listings.map(l => ({ ...l, currency: CUR })));
      await node.register(ix.did, ['organization', 'legal_name']);
      await give(node.party!, 1_000_00, CUR);
      return { venue: v, url: url(s),
        crash() { ref.v.stop(); },
        async restart() { ref.v.stop(); const nv = make ? make(node, vo) : new Venue(node, vo); venues.push(nv); ref.v = nv; await nv.resume(); return nv; } };
    },
    async addOffice(name, agency) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, agency }, 'organization');
      await node.awaitCredential();
      parties.push(await node.connectChain(chain));
      return node;
    },
    async addAgency(this: StocksWorld, name, kind, c) {
      const node = await this.addOffice(name, kind);
      const agency = new BenefitsAgency(node, { chains: [chain.did], trust: feed, programs: c.programs, ...(process.env.STOCKS_LOG ? { log: (s: string) => console.error(`[${name}] ${s}`) } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: agency.behavior() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      for (const [unit, n] of Object.entries(c.funds)) await give(node.party!, n, unit);
      return { agency, url: url(s) };
    },
    async addSalon(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name }, 'organization');
      await node.awaitCredential();
      const salon = new Salon(node, { ...c, chains: [chain.did], arbiters: [arbiter.did], currency: CUR, ...(process.env.STOCKS_LOG ? { log: (s: string) => console.error(`[${name}] ${s}`) } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: salon.behavior(), extra: salon.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await give(node.party!, 100_000, CUR);
      return { salon, url: url(s) };
    },
    async addEmployer(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name }, 'organization');
      await node.awaitCredential();
      const payroll = new Payroll(node, { chains: [chain.did], trust: feed, arbiters: [arbiter.did], ...(c.price ? { price: c.price } : {}), ...(process.env.STOCKS_LOG ? { log: (s: string) => console.error(`[${name}] ${s}`) } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: payroll.behavior(), extra: payroll.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await give(node.party!, c.money, CUR);
      for (const [asset, n] of Object.entries(c.shares ?? {})) await give(node.party!, n, asset);
      return { payroll, url: url(s) };
    },
    async addInvestor(name, c) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'TH', number: c.number ?? `investor-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      if (c.money) await give(a.party!, c.money, CUR);
      for (const [asset, n] of Object.entries(c.shares ?? {})) await give(a.party!, n, asset);
      agents.push(a);
      return a;
    },
    stop() { for (const v of venues) v.stop(); for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
