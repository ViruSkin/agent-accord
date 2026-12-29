// The world of the "government services" sphere (ADR 0039): an accreditor, a state registry of citizens and agencies, an Accord network, an indexer
// of government services, agencies with services, citizens and checkers (a bank, a platform). There is no arbiter: appeals come later.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { govRegistryPolicy } from '../../accord-verifier/examples/gov-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Agency, publishServices, type Compose } from '../../accord-node/examples/gov/agency-service.ts';
import { Court } from '../../accord-node/examples/gov/court-service.ts';
import type { AppealRules } from '../../accord-node/examples/gov/profile.ts';
import type { GovService } from '../../accord-node/examples/gov/profile.ts';
import { Auditor } from '../../accord-auditor/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface GovWorld {
  /** Members of the jurisdiction TH: a court and an authority that is not one (ADR 0160). */ judge: Auditor; authority: Auditor;
  dir: string; chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  registry: Verifier; registryUrl: string; accreditor: Accreditor; accreditorUrl: string;
  indexer: { ix: Indexer; url: string };
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  addAgency(name: string, o: { kind: string; services: GovService[]; compose: Compose; auto?: boolean; court?: Court }): Promise<Agency>;
  /** The court where agency refusals are appealed (ADR 0046). */
  addCourt(name: string, rules: AppealRules): Promise<Court>;
  /** A citizen (funds > 0) or a checker (a bank, a platform — without money but subscribed to the network). */
  addPerson(name: string, funds: number): Promise<Agent>;
  stop(): void;
}

export async function startGovWorld(o: { dir: string }): Promise<GovWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), govRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'State registry', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  // the auditors of the jurisdiction TH: a court and an authority that is not one
  const [judge, authority] = [await Auditor.init(d('judge'), { name: 'Central Administrative Court' }), await Auditor.init(d('authority'), { name: 'Revenue Department' })];
  const auditUrl = new Map([judge, authority].map(a => { const s = nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() }); stops.push(s); return [a.did, url(s)]; }));
  const genesis = bindGenesis({ v: 0, chain: 'accord-gov',
    audit: { jurisdictions: [{ code: 'TH', k: 2, currencies: [CUR], members: [judge, authority].map(a => ({ did: a.did, name: a.node.config().name ?? '', keyset: a.keys.keyset, url: auditUrl.get(a.did)!, ...(a === judge ? { court: true } : {}) })) }] }, ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  for (const a of [judge, authority]) a.useChain(chainNode.url);
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  parties.push(issuer);
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, CUR); if (!r.ok) throw new Error(`mint: ${r.error}`); };

  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/gov-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  return {
    dir: o.dir, chain, trustedChains, registry, registryUrl: url(rs), accreditor, accreditorUrl: url(as), indexer: { ix, url: url(is) },
    mint, judge, authority,
    async addAgency(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, agency: c.kind }, 'organization');
      await node.awaitCredential();
      const ag = new Agency(node, { chains: [chain.did], kind: c.kind, services: c.services, trust: feed, compose: c.compose, jurisdiction: 'TH', ...(c.auto ? { auto: true } : {}),
        ...(c.court ? { court: { did: c.court.did, url: c.court.node.config().public_url as string } } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: ag.behavior(), extra: ag.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      ag.watch();
      await node.fetchSchemas(ix.did, url(is));
      await publishServices(ag, ix.did, { name, region: 'Phuket' });
      await node.register(ix.did, ['organization', 'legal_name']);
      return ag;
    },
    async addCourt(name, rules) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, agency: 'court' }, 'organization');
      await node.awaitCredential();
      const court = new Court(node, { chains: [chain.did], rules });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: court.behavior(), extra: court.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      return court;
    },
    async addPerson(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'TH', number: `citizen-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      if (funds > 0) { await mint(a.payTo(), funds); await a.party!.wallet.waitBalance(CUR, funds); }
      agents.push(a);
      return a;
    },
    stop() { for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
