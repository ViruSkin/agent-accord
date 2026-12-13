// Мир сферы «связь» (ADR 0075): аккредитор, реестр абонентов и операторов, сеть AOX, арбитр, индексатор тарифов,
// операторы (с лицензией связи и без), абоненты.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, draftDocument, signDocument, selectDisclosures, type Did, type Json, type HeldDocument } from '../../aox-core/src/index.ts';
import { ChainNode, ChainClient, Party, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../aox-chain/src/index.ts';
import { Accreditor } from '../../aox-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../aox-accreditor/src/server.ts';
import { statePolicy } from '../../aox-accreditor/examples/state/policy.ts';
import { Verifier } from '../../aox-verifier/src/verifier.ts';
import { startServer as verServe } from '../../aox-verifier/src/server.ts';
import { telecomRegistryPolicy } from '../../aox-verifier/examples/telecom-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../aox-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../aox-node/src/index.ts';
import { Operator, publishPlans } from '../../aox-node/examples/telecom/operator-service.ts';
import { NUMBER_TYPE, type TelecomPlan, type TelecomTiming } from '../../aox-node/examples/telecom/profile.ts';
import { Agent } from '../../aox-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../aox-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../aox-agent/examples/telecom/telecom.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface TelecomWorld {
  dir: string; chain: { did: Did; url: string; chain: string };
  registry: Verifier; accreditor: Accreditor; indexer: { ix: Indexer; url: string };
  arbiter: { a: Arbiter; url: string }; arbiters: ArbiterChoice;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** Оператор с тарифами; licensed: false — без лицензии связи в паспорте. */
  addOperator(name: string, o: { country: string; plans: TelecomPlan[]; licensed?: boolean; kind?: 'mobile' | 'home' }): Promise<Operator>;
  /** Реестр нумерации (ведомство agency: numbering) выдаёт номер; forged — подписал не реестр, а обычная организация. */
  issueNumber(holder: Did, number: string, country: string, forged?: boolean): HeldDocument;
  addSubscriber(name: string, funds: number): Promise<Agent>;
  stop(): void;
}

export async function startTelecomWorld(o: { dir: string; timing: Omit<TelecomTiming, 'period_ms'> }): Promise<TelecomWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [], operators: Operator[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), telecomRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Реестр абонентов и операторов связи', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis: Genesis = { v: 0, chain: 'aox-telecom', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS };
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  parties.push(issuer);
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, CUR); if (!r.ok) throw new Error(`выпуск: ${r.error}`); };

  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { name: 'Третейский суд по связи', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 10_000_000, fee: 20_000 }, { upto: null, fee: 50_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Третейский суд по связи' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  // реестр нумерации и «самозванец» без agency: numbering — подписывают номера
  const signer = async (name: string, claims: Record<string, Json>) => {
    const n = await Node.init(d(name));
    await n.applyCredential(registry.did, url(rs), { legal_name: name, ...claims }, 'organization');
    await n.awaitCredential();
    return n;
  };
  const numbering = await signer('numbering', { agency: 'numbering' }), fake = await signer('fake-numbering', {});
  const passportOf = (n: Node, claims: string[]) => { const c = n.credentialState()!; return { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, claims) }; };
  const issueNumber = (holder: Did, number: string, country: string, forged = false): HeldDocument => {
    const by = forged ? fake : numbering;
    const { document, disclosures } = draftDocument({ type: NUMBER_TYPE, holder, fields: { number, country }, ttlMs: 10 * YEAR, decoys: 2 });
    return { document: signDocument(by.keys, document), disclosures, signers: [passportOf(by, forged ? ['legal_name', 'organization'] : ['legal_name', 'organization', 'agency'])] };
  };

  const schema = JSON.parse(readFileSync(join(REPO('aox-indexer'), 'examples/telecom-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  return {
    dir: o.dir, chain, registry, accreditor, indexer: { ix, url: url(is) },
    arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } }, mint, issueNumber,
    async addOperator(name, c) {
      const node = await Node.init(d(name));
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      await node.applyCredential(registry.did, url(rs), { legal_name: name, ...(c.licensed === false ? {} : { telecom_license: true }) }, 'organization');
      await node.awaitCredential();
      const op = new Operator(node, { chains: [chain.did], trust: feed, arbiters, timing: o.timing, plans: c.plans, country: c.country });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: op.behavior(), extra: op.handlers(), streams: op.streams() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishPlans(op, ix.did, { name, country: c.country, kind: c.kind ?? 'mobile' });
      await node.register(ix.did, ['organization', 'legal_name']);
      await mint(node.payTo(), 2_000_000);
      await node.party!.wallet.waitBalance(CUR, 2_000_000);
      operators.push(op);
      return op;
    },
    async addSubscriber(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `sub-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { for (const op of operators) op.stop(); for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
