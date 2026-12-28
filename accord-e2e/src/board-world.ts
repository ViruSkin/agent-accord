// The "classifieds board" world (ADR 0018): the commerce world + a registry of identity documents (a person's passport with an anchor
// for the board sphere), a classifieds board (an indexer with its own rules and bond) and people with their own gateways: everyone can
// both sell and buy — people don't need a node of their own.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, type Did, type Json } from '../../accord-core/src/index.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { idRegistryPolicy } from '../../accord-verifier/examples/id-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Board, type BoardFile } from '../../accord-indexer/examples/board/board-service.ts';
import { Party } from '../../accord-chain/src/index.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { boardSphere } from '../../accord-gateway/examples/board/board.ts';
import { startWorld, REPO, CUR, type World } from './world.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

export interface Person { name: string; gw: Gateway; url: string; srv: Awaited<ReturnType<typeof startGateway>> }
export interface BoardWorld extends World {
  board: Board; boardUrl: string; boardRef: { did: Did; url: string };
  /** A person with a gateway: a passport by document number (one number — one anchor), the board connected, money. */
  person(name: string, docNumber: string, funds: number): Promise<Person>;
}

export async function startBoardWorld(o: { dir: string; tune?: (f: BoardFile) => void }): Promise<BoardWorld> {
  const w = await startWorld({ dir: o.dir, policy: { confirm_ms: 2000, handover_ms: 8000 } });
  const stops: Stoppable[] = [];
  const people: Person[] = [];
  const d = (n: string) => join(o.dir, n);
  const idRegistry = await Verifier.init(d('id-registry'), idRegistryPolicy());
  const rs = verServe(idRegistry, 0); stops.push(rs);
  await idRegistry.applyForAccreditation(new HttpChannel(w.accreditorUrl), w.accreditor.did, w.accreditorUrl, { name: 'Registry of identity documents', kinds: ['person'], url: url(rs), contact: 'id@registry.example' });
  const acc = idRegistry.awaitAccreditation();
  await w.accreditor.approve(w.accreditor.applications().find(a => a.verifier === idRegistry.did)!.id);
  await acc;
  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/board/schema.json'), 'utf8')) as Json;
  const file = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/board/board.json'), 'utf8')) as BoardFile;
  o.tune?.(file);
  const ix = await Indexer.init(d('board'), [schema as never], { accreditors: { [w.accreditor.did]: w.accreditorUrl }, require_credential: ['person', 'organization'], required_claims: [], chains: w.trustedChains });
  const party = await Party.open({ dir: d('board/chain'), keys: ix.keys, url: w.chain.url, chain: w.chain.chain });
  const board = new Board(ix, party, file.rules, { chains: [w.chain.did] });
  await w.mint(party.address, 100_000); await party.wallet.waitBalance(CUR, 100_000);   // for the board — to pay the arbiter if it opens a dispute
  await board.use();
  const is = await ixServe(ix, 0, '127.0.0.1', { extra: board.handlers() }); stops.push(is);
  const stop = w.stop;
  return Object.assign(w, {
    board, boardUrl: url(is), boardRef: { did: ix.did, url: url(is) },
    async person(name: string, docNumber: string, funds: number) {
      const gw = await Gateway.init(d(`person-${name}`));
      gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);             // whom to trust: a person takes the deposit arbiters from their own accreditors
      await gw.agent.applyCredential(idRegistry.did, url(rs), { name, document: { country: 'RU', number: docNumber } });
      await gw.agent.awaitCredential();
      await gw.agent.addIndexer(ix.did, url(is));
      const srv = await startGateway(gw, { port: 0, chain: w.chain, spheres: [boardSphere({ chain: w.chain })] });
      if (funds) { await w.mint(gw.agent.payTo(), funds); await gw.agent.party!.wallet.waitBalance(CUR, funds); }
      const p = { name, gw, url: srv.url, srv };
      people.push(p);
      return p;
    },
    stop: () => { for (const p of people) { p.srv.stop(true); p.gw.agent.close(); } party.close(); for (const s of stops) s.stop(true); stop(); },
  }) as BoardWorld;
}
