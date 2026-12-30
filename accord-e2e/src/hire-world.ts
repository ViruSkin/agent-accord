// The world of the "hiring" sphere (ADR 0040): an accreditor, a registry of people, universities and licensing boards, an Accord network, a job indexer,
// issuers (a university, a board, a "diploma mill" with no right to issue), employers, candidates. There is no money in the deal.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { hireRegistryPolicy } from '../../accord-verifier/examples/hire-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { JobBoard } from '../../accord-indexer/examples/jobs-indexer/job-board.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { jobsSphere, stopJobs } from '../../accord-gateway/examples/hire/jobs.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Issuer } from '../../accord-node/examples/hire/issuer-service.ts';
import { Employer, publishVacancies } from '../../accord-node/examples/hire/employer-service.ts';
import type { Vacancy, Money } from '../../accord-node/examples/hire/profile.ts';
import { Agent } from '../../accord-agent/src/index.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface HireWorld {
  dir: string; chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  registry: Verifier; registryUrl: string; accreditor: Accreditor; accreditorUrl: string;
  indexer: { ix: Indexer; url: string };
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** A document issuer: claims — rights from the registry (education, licensing) or nothing (a "diploma mill"). */
  addIssuer(name: string, claims: ('education' | 'licensing')[]): Promise<Issuer & { url: string }>;
  addEmployer(name: string, o: { industry: string; vacancies: Vacancy[]; salary: (v: Vacancy) => Money }): Promise<Employer & { url: string }>;
  /** number — the document number: the same one is the same person. */
  addCandidate(name: string, number?: string): Promise<Agent>;
  board: JobBoard; boardRef: { did: Did; url: string };
  /** A person whose AI works through the gateway. */
  addPerson(name: string): Promise<Gateway>;
  stop(): void;
}

export async function startHireWorld(o: { dir: string }): Promise<HireWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), hireRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of people and universities', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-hire', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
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

  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/jobs-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const boardParty = await Party.open({ dir: d('indexer/chain'), keys: ix.keys, url: chain.url, chain: chain.chain }); parties.push(boardParty);
  const board = new JobBoard(ix, boardParty, { period_ms: 30 * 86_400_000, cards: 2, card_ms: 30 * 86_400_000, invites_per_day: 3, seed: crypto.getRandomValues(new Uint8Array(32)) });
  const is = await ixServe(ix, 0, '127.0.0.1', { extra: board.handlers(), streams: board.streams() }); stops.push(is);
  const gateways: Gateway[] = [];
  const settle = async (a: Agent, name: string, number: string) => {
    await a.applyCredential(registry.did, url(rs), { name, document: { country: 'TH', number } });
    await a.awaitCredential();
    a.addAccreditor(accreditor.did, url(as));
    await a.addIndexer(ix.did, url(is));
  };

  return {
    dir: o.dir, chain, trustedChains, registry, registryUrl: url(rs), accreditor, accreditorUrl: url(as), indexer: { ix, url: url(is) },
    mint,
    async addIssuer(name, claims) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, ...Object.fromEntries(claims.map(c => [c, true])) }, 'organization');
      await node.awaitCredential();
      const is_ = new Issuer(node, { claims });
      const s = nodeServe(node, 0, '127.0.0.1', { extra: is_.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      // issuing and revoking in batches — within the organization's limit
      const bound = await node.bindPassport(); if (!bound.ok) throw new Error(`passport in the network: ${bound.error}`);
      return Object.assign(is_, { url: url(s) });
    },
    async addEmployer(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name }, 'organization');
      await node.awaitCredential();
      const e = new Employer(node, { vacancies: c.vacancies, trust: feed, salary: c.salary });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: e.behavior(), extra: e.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      e.watch();
      await node.fetchSchemas(ix.did, url(is));
      await publishVacancies(e, ix.did, { name, industry: c.industry });
      await node.register(ix.did, ['organization', 'legal_name']);
      return Object.assign(e, { url: url(s) });
    },
    board, boardRef: { did: ix.did, url: url(is) },
    async addPerson(name) {
      const gw = await Gateway.init(d(name));
      await settle(gw.agent, name, `person-${name}`);
      stops.push((await startGateway(gw, { port: 0, chain, spheres: [jobsSphere()] })) as unknown as Stoppable);
      gateways.push(gw);
      return gw;
    },
    async addCandidate(name, number = `person-${name}`) {
      const a = await Agent.init(d(name));
      await settle(a, name, number);
      await a.connectChain(chain);
      agents.push(a);
      return a;
    },
    stop() { for (const g of gateways) { stopJobs(g); g.agent.close(); } for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
