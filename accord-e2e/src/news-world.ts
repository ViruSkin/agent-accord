// The "news" world (ADR 0020): the commerce world (accreditor, verification center, network) + a registry of identity documents (a person's passport
// with an anchor for the news sphere), a camera manufacturer (device passports), a news indexer with its own rules, newsrooms — organization nodes, a checking organization and
// people with their own gateways. A source can also work without an indexer: a person subscribes to its journal directly.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, recordId, generateKeyPair, applyForCredential, awaitCredential, selectDisclosures, type Did, type SignedRecord, type KeyPair, type Credential, type Disclosure } from '../../accord-core/src/index.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { idRegistryPolicy } from '../../accord-verifier/examples/id-registry/policy.ts';
import { deviceMakerPolicy } from '../../accord-verifier/examples/device-maker/policy.ts';
import { startServer as ixServe, type Indexer } from '../../accord-indexer/src/index.ts';
import { NewsDesk, initNewsIndexer, type NewsFile } from '../../accord-indexer/examples/news/news-service.ts';
import type { Node } from '../../accord-node/src/index.ts';
import { Newsroom, NEWSROOM_DISCLOSE } from '../../accord-node/examples/news/newsroom.ts';
import { MediaService } from '../../accord-node/examples/media/media-service.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { Party } from '../../accord-chain/src/index.ts';
import { newsSphere, stopNews } from '../../accord-gateway/examples/news/news.ts';
import { startWorld, REPO, CUR, type World } from './world.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

/** The city center of the world and points near and far (latitude/longitude × 10⁶). */
export const CITY = { lat_e6: 55_750_000, lon_e6: 37_620_000 };
export const NEAR = { lat_e6: 55_759_000, lon_e6: 37_620_000 };     // ~1 km
export const FAR = { lat_e6: 55_950_000, lon_e6: 37_620_000 };      // ~22 km

export interface Reader { name: string; gw: Gateway; url: string; srv: Awaited<ReturnType<typeof startGateway>> }
export interface Source { node: Node; url: string; room: Newsroom }
/** A person's camera (phone): its own key and a device passport from the manufacturer. */
export interface Camera { keys: KeyPair; passport: { credential: Credential; disclosures: Disclosure[] } }
export interface NewsWorld extends World {
  news: Indexer; newsUrl: string; desk: NewsDesk;
  /** A newsroom: an organization node with a passport, registered with the news indexer. The same number means the same organization. */
  /** paid — the newsroom sells paid stories (a permanent purchase, ADR 0017). */
  source(name: string, legalName: string, regNumber: string, o?: { paid?: boolean }): Promise<Source>;
  /** A person with a gateway: a passport by document number, the news indexer connected, the zone is the city center. */
  reader(name: string, docNumber: string, funds?: number): Promise<Reader>;
  /** Wait until the indexer has accepted a node's record (the receipt arrives by stream). */
  accepted(node: Node, record: Promise<SignedRecord>): Promise<SignedRecord>;
  /** The device manufacturer is a verifier accredited for device passports. */
  maker: Verifier;
  /** A new camera with a device passport (shows the manufacturer and the model). */
  camera(model: string): Promise<Camera>;
}

export async function startNewsWorld(o: { dir: string; tune?: (f: NewsFile) => void }): Promise<NewsWorld> {
  const w = await startWorld({ dir: o.dir });
  const stops: Stoppable[] = [];
  const readers: Reader[] = [];
  const sources: Source[] = [];
  const d = (n: string) => join(o.dir, n);
  const idRegistry = await Verifier.init(d('id-registry'), idRegistryPolicy());
  const rs = verServe(idRegistry, 0); stops.push(rs);
  await idRegistry.applyForAccreditation(new HttpChannel(w.accreditorUrl), w.accreditor.did, w.accreditorUrl, { name: 'Registry of identity documents', kinds: ['person'], url: url(rs), contact: 'id@registry.example' });
  const acc = idRegistry.awaitAccreditation();
  await w.accreditor.approve(w.accreditor.applications().find(a => a.verifier === idRegistry.did)!.id);
  await acc;

  const maker = await Verifier.init(d('device-maker'), deviceMakerPolicy('Example Optics'));
  const ms = verServe(maker, 0); stops.push(ms);
  await maker.applyForAccreditation(new HttpChannel(w.accreditorUrl), w.accreditor.did, w.accreditorUrl, { name: 'Camera manufacturer', kinds: ['device'], url: url(ms), contact: 'devices@maker.example' });
  const macc = maker.awaitAccreditation();
  await w.accreditor.approve(w.accreditor.applications().find(a => a.verifier === maker.did)!.id);
  await macc;
  let serial = 0;
  const camera = async (model: string): Promise<Camera> => {
    const keys = generateKeyPair();
    const a = await applyForCredential(new HttpChannel(url(ms)), keys, maker.did, { kind: 'device', claims: { model, serial: `S-${++serial}` } });
    const r = a.credential ? a : await awaitCredential(url(ms), keys, maker.did, a.id);
    if (!r.credential || !r.disclosures) throw new Error(`device passport not issued: ${r.reason ?? r.status}`);
    return { keys, passport: { credential: r.credential, disclosures: selectDisclosures(r.disclosures, ['maker', 'model']) } };
  };

  const file = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/news/news.json'), 'utf8')) as NewsFile;
  o.tune?.(file);
  const ix = await initNewsIndexer(d('news'), { accreditors: { [w.accreditor.did]: w.accreditorUrl }, chains: w.trustedChains });
  const party = await Party.open({ dir: d('news/chain'), keys: ix.keys, url: w.chain.url, chain: w.chain.chain });
  await w.mint(party.address, 100_000); await party.wallet.waitBalance(CUR, 100_000);   // for the indexer — to pay the arbiter if it opens a dispute
  const desk = new NewsDesk(ix, file.rules, { party, chains: [w.chain.did] });
  ix.usePolicy(desk.policy());
  const is = await ixServe(ix, 0, '127.0.0.1', { extra: desk.handlers() }); stops.push(is);
  const stop = w.stop;

  const accepted = async (node: Node, rec: Promise<SignedRecord>): Promise<SignedRecord> => {
    let wanted: string | null = null;
    const seen = new Set<string>();
    let done!: () => void;
    const got = new Promise<void>(r => { done = r; });
    const off = node.onReceipt(r => { for (const id of [...r.accepted, ...r.rejected.map(x => x.id)]) seen.add(id); if (wanted && seen.has(wanted)) done(); });
    const r = await rec;
    wanted = recordId(r);
    if (seen.has(wanted)) done();
    await got; off();
    return r;
  };

  return Object.assign(w, {
    news: ix, newsUrl: url(is), desk, accepted, maker, camera,
    async source(name: string, legalName: string, regNumber: string, so: { paid?: boolean } = {}) {
      const claims = { legal_name: legalName, registration_number: regNumber, address: 'Exampleville' };
      let shop: MediaService | undefined;
      let room!: Newsroom;
      const org = await w.org(`news-${name}`, claims, n => {
        if (so.paid) shop = new MediaService(n, { organization_claims: claims, disclose: NEWSROOM_DISCLOSE, card: { name: legalName, kind: 'news' }, plans: [], items: [] }, { chains: [w.chain.did] });
        room = new Newsroom(n, ix.did, shop);
        return { ...(shop ? { behavior: shop.behavior() } : {}), extra: { ...(shop?.handlers() ?? {}), ...room.handlers() } };
      });
      await org.node.fetchSchemas(ix.did, url(is));
      await room.card({ name: legalName, about: 'City news', zone: CITY, lang: ['en'] });
      await org.node.register(ix.did, NEWSROOM_DISCLOSE);
      const s = { node: org.node, url: org.url, room };
      sources.push(s);
      return s;
    },
    async reader(name: string, docNumber: string, funds = 0) {
      const gw = await Gateway.init(d(`reader-${name}`));
      gw.setOwner({ zone: CITY });
      gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
      await gw.agent.applyCredential(idRegistry.did, url(rs), { name, document: { country: 'RU', number: docNumber } });
      await gw.agent.awaitCredential();
      await gw.agent.addIndexer(ix.did, url(is));
      const srv = await startGateway(gw, { port: 0, chain: w.chain, spheres: [newsSphere({ chain: w.chain })] });
      if (funds) { await w.mint(gw.agent.payTo(), funds); await gw.agent.party!.wallet.waitBalance(CUR, funds); }
      const p = { name, gw, url: srv.url, srv };
      readers.push(p);
      return p;
    },
    stop: () => { for (const s of sources) s.room.stop(); for (const p of readers) { stopNews(p.gw); p.srv.stop(true); p.gw.agent.nodes.stop(); p.gw.agent.close(); } party.close(); for (const s of stops) s.stop(true); stop(); },
  }) as NewsWorld;
}
export type { Did };
