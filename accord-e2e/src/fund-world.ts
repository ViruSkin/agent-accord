// The world of the "fundraising" sphere (ADR 0089): an accreditor, a registry of organizers and participants, an Accord network, a campaign indexer,
// organizers, participants. There is no arbiter.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { fundRegistryPolicy } from '../../accord-verifier/examples/fund-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Organizer } from '../../accord-node/examples/fund/organizer-service.ts';
import { Agent } from '../../accord-agent/src/index.ts';

export const CUR = 'THB';
const CURRENCIES = [CUR] as const;
export type Cur = typeof CURRENCIES[number];
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface FundWorld {
  dir: string; chain: { did: Did; url: string; chain: string };
  registry: Verifier; accreditor: Accreditor; indexer: { ix: Indexer; url: string };
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  addOrganizer(name: string, o?: { batch?: number }): Promise<Organizer>;
  addBacker(name: string, funds: number): Promise<Agent>;
  /** The contractor who does the work after the campaign: an organization with a passport, connected to the network. */
  addExecutor(name: string): Promise<Node>;
  stop(): void;
}

export async function startFundWorld(o: { dir: string }): Promise<FundWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), fundRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of campaign organizers and participants', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const issuerKeys = Object.fromEntries(CURRENCIES.map(c => [c, generateKeyPair()])) as Record<Cur, ReturnType<typeof generateKeyPair>>;
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-fund', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, ...CURRENCIES.map(c => ({ subject: issuerKeys[c].did, roles: ['issuer'], until: t0 + YEAR })),
      { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }, { subject: registry.did, roles: ['verifier', 'people', 'reserve'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  for (const c of CURRENCIES) await rv.must('reserve.attest', { issuer: issuerKeys[c].did, currency: c, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuers = {} as Record<Cur, Party>;
  for (const c of CURRENCIES) { issuers[c] = await Party.open({ dir: d(`issuer-${c}`), keys: issuerKeys[c], url: chain.url, chain: chain.chain }); parties.push(issuers[c]); }
  const mint = async (to: ShieldedAddress, amount: number, currency: Cur) => { const r = await issuers[currency].wallet.mintTo(to, amount, currency); if (!r.ok) throw new Error(`mint: ${r.error}`); };
  const fund = async (p: Party, funds: Partial<Record<Cur, number>>) => {
    for (const [c, n] of Object.entries(funds) as [Cur, number][]) { await mint(p.address, n, c); await p.wallet.waitBalance(c, n); }
  };

  accreditor.setConfig({ chain });
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/fund-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  return {
    dir: o.dir, chain, registry, accreditor, indexer: { ix, url: url(is) }, mint: (to, n) => mint(to, n, CUR),
    async addOrganizer(name, oo = {}) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name }, 'organization');
      await node.awaitCredential();
      const g = new Organizer(node, { chains: [chain.did], ...oo });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: g.behavior() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      // the organizer's passport is in the network: groups are opened by its key, the transaction limit goes by the passport
      const bound = await node.bindPassport();
      if (!bound.ok) throw new Error(`organizer passport not bound: ${bound.error}`);
      await node.fetchSchemas(ix.did, url(is));
      await g.publishCard(ix.did, { name });
      await node.register(ix.did, ['organization', 'legal_name']);
      return g;
    },
    async addExecutor(name) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name }, 'organization');
      await node.awaitCredential();
      parties.push(await node.connectChain(chain));
      return node;
    },
    async addBacker(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'TH', number: `backer-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await fund(a.party!, { [CUR]: funds });
      agents.push(a);
      return a;
    },
    stop() { for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
