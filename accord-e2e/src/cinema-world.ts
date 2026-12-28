// The "cinema" world (ADR 0016): the commerce world + a registry of identity documents (a person's passport with an anchor in the events sphere),
// an events indexer, a cinema node and viewers with their own agents.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, type Did, type Json } from '../../accord-core/src/index.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { idRegistryPolicy } from '../../accord-verifier/examples/id-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Cinema, type CinemaFile } from '../../accord-node/examples/cinema/cinema-service.ts';
import { startWorld, REPO, CUR, type World, type Org } from './world.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

export interface CinemaWorld extends World {
  idRegistry: Verifier; idRegistryUrl: string; eventsIndexer: { ix: Indexer; url: string };
  cinema: Cinema; cinemaOrg: Org; minute_ms: number;
  /** A viewer: a person's passport with an anchor (by document number), the events indexer, the network, money. */
  viewer(name: string, docNumber: string, funds: number): Promise<Agent>;
}

export async function startCinemaWorld(o: { dir: string; minute_ms?: number }): Promise<CinemaWorld> {
  const minute_ms = o.minute_ms ?? 1000;
  const w = await startWorld({ dir: o.dir, policy: { confirm_ms: 2000, handover_ms: 8000 } });
  const stops: Stoppable[] = [];
  const agents: Agent[] = [];
  const d = (n: string) => join(o.dir, n);
  const idRegistry = await Verifier.init(d('id-registry'), idRegistryPolicy());
  const rs = verServe(idRegistry, 0); stops.push(rs);
  await idRegistry.applyForAccreditation(new HttpChannel(w.accreditorUrl), w.accreditor.did, w.accreditorUrl, { name: 'Registry of identity documents', kinds: ['person'], url: url(rs), contact: 'id@registry.example' });
  const acc = idRegistry.awaitAccreditation();
  await w.accreditor.approve(w.accreditor.applications().find(a => a.verifier === idRegistry.did)!.id);
  await acc;
  await w.accreditChain(w.verifier.did, ['verifier']);
  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/events-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('events-indexer'), [schema as never], { accreditors: { [w.accreditor.did]: w.accreditorUrl }, required_claims: ['organization', 'legal_name'], chains: w.trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);
  const feed = new TrustFeed(generateKeyPair(), { [w.accreditor.did]: w.accreditorUrl }, { verifiers: true });
  await feed.start();
  const data = JSON.parse(readFileSync(join(REPO('accord-node'), 'examples/cinema/cinema.json'), 'utf8')) as CinemaFile;
  let cinema!: Cinema;
  const cinemaOrg = await w.org('cinema', data.organization_claims, n => {
    cinema = new Cinema(n, data, { chains: [w.chain.did], view: feed.view, idRegistries: [idRegistry.did], minute_ms });
    return { behavior: cinema.behavior(), extra: cinema.handlers() };
  });
  const bound = await cinemaOrg.node.bindPassport();
  if (!bound.ok) throw new Error(`cinema passport not bound: ${bound.error}`);
  await cinemaOrg.node.fetchSchemas(ix.did, url(is));
  await cinema.publish(ix.did);
  await cinemaOrg.node.register(ix.did, data.disclose);
  const stop = w.stop;
  return Object.assign(w, {
    idRegistry, idRegistryUrl: url(rs), eventsIndexer: { ix, url: url(is) }, cinema, cinemaOrg, minute_ms,
    async viewer(name: string, docNumber: string, funds: number) {
      const a = await Agent.init(d(`viewer-${name}`));
      await a.applyCredential(idRegistry.did, url(rs), { name, document: { country: 'RU', number: docNumber } });
      await a.awaitCredential();
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(w.chain);
      if (funds) { await w.mint(a.payTo(), funds); await a.party!.wallet.waitBalance(CUR, funds); }
      agents.push(a);
      return a;
    },
    stop: () => { feed.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); stop(); },
  }) as CinemaWorld;
}
