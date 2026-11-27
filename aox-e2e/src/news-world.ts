// Мир «новости» (ADR 0020): мир торговли (аккредитор, удостоверяющий центр, сеть) + реестр удостоверений (паспорт человека
// с якорем сферы news), индексатор новостей со своими правилами, редакции — узлы организаций, проверяющая организация и
// люди со своими шлюзами. Источник может работать и без индексатора: человек подписывается на его журнал напрямую.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, recordId, type Did, type SignedRecord } from '../../aox-core/src/index.ts';
import { Verifier } from '../../aox-verifier/src/verifier.ts';
import { startServer as verServe } from '../../aox-verifier/src/server.ts';
import { idRegistryPolicy } from '../../aox-verifier/examples/id-registry/policy.ts';
import { startServer as ixServe, type Indexer } from '../../aox-indexer/src/index.ts';
import { NewsDesk, initNewsIndexer, type NewsFile } from '../../aox-indexer/examples/news/news-service.ts';
import type { Node } from '../../aox-node/src/index.ts';
import { Newsroom, NEWSROOM_DISCLOSE } from '../../aox-node/examples/news/newsroom.ts';
import { Gateway, startGateway } from '../../aox-gateway/src/index.ts';
import { newsSphere, stopNews } from '../../aox-gateway/examples/news/news.ts';
import { startWorld, REPO, type World } from './world.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

/** Центр города мира и точки рядом и далеко (широта/долгота × 10⁶). */
export const CITY = { lat_e6: 55_750_000, lon_e6: 37_620_000 };
export const NEAR = { lat_e6: 55_759_000, lon_e6: 37_620_000 };     // ~1 км
export const FAR = { lat_e6: 55_950_000, lon_e6: 37_620_000 };      // ~22 км

export interface Reader { name: string; gw: Gateway; url: string; srv: Awaited<ReturnType<typeof startGateway>> }
export interface Source { node: Node; url: string; room: Newsroom }
export interface NewsWorld extends World {
  news: Indexer; newsUrl: string;
  /** Редакция: узел организации с паспортом, зарегистрирован у индексатора новостей. Тот же номер — та же организация. */
  source(name: string, legalName: string, regNumber: string): Promise<Source>;
  /** Человек со шлюзом: паспорт по номеру документа, индексатор новостей подключён, зона — центр города. */
  reader(name: string, docNumber: string): Promise<Reader>;
  /** Дождаться, что индексатор принял запись узла (квитанция приходит потоком). */
  accepted(node: Node, record: Promise<SignedRecord>): Promise<SignedRecord>;
}

export async function startNewsWorld(o: { dir: string; tune?: (f: NewsFile) => void }): Promise<NewsWorld> {
  const w = await startWorld({ dir: o.dir });
  const stops: Stoppable[] = [];
  const readers: Reader[] = [];
  const d = (n: string) => join(o.dir, n);
  const idRegistry = await Verifier.init(d('id-registry'), idRegistryPolicy());
  const rs = verServe(idRegistry, 0); stops.push(rs);
  await idRegistry.applyForAccreditation(new HttpChannel(w.accreditorUrl), w.accreditor.did, w.accreditorUrl, { name: 'Реестр удостоверений', kinds: ['person'], url: url(rs), contact: 'id@registry.example' });
  const acc = idRegistry.awaitAccreditation();
  await w.accreditor.approve(w.accreditor.applications().find(a => a.verifier === idRegistry.did)!.id);
  await acc;

  const file = JSON.parse(readFileSync(join(REPO('aox-indexer'), 'examples/news/news.json'), 'utf8')) as NewsFile;
  o.tune?.(file);
  const ix = await initNewsIndexer(d('news'), { accreditors: { [w.accreditor.did]: w.accreditorUrl }, chains: w.trustedChains });
  ix.usePolicy(new NewsDesk(ix, file.rules).policy());
  const is = await ixServe(ix, 0, '127.0.0.1'); stops.push(is);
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
    news: ix, newsUrl: url(is), accepted,
    async source(name: string, legalName: string, regNumber: string) {
      const org = await w.org(`news-${name}`, { legal_name: legalName, registration_number: regNumber, address: 'г. Пример' }, () => ({}));
      await org.node.fetchSchemas(ix.did, url(is));
      const room = new Newsroom(org.node, ix.did);
      await room.card({ name: legalName, about: 'Новости города', zone: CITY, lang: ['ru'] });
      await org.node.register(ix.did, NEWSROOM_DISCLOSE);
      return { node: org.node, url: org.url, room };
    },
    async reader(name: string, docNumber: string) {
      const gw = await Gateway.init(d(`reader-${name}`));
      gw.setOwner({ zone: CITY });
      gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
      await gw.agent.applyCredential(idRegistry.did, url(rs), { name, document: { country: 'RU', number: docNumber } });
      await gw.agent.awaitCredential();
      await gw.agent.addIndexer(ix.did, url(is));
      const srv = await startGateway(gw, { port: 0, chain: w.chain, spheres: [newsSphere()] });
      const p = { name, gw, url: srv.url, srv };
      readers.push(p);
      return p;
    },
    stop: () => { for (const p of readers) { stopNews(p.gw); p.srv.stop(true); p.gw.agent.nodes.stop(); p.gw.agent.close(); } for (const s of stops) s.stop(true); stop(); },
  }) as NewsWorld;
}
export type { Did };
