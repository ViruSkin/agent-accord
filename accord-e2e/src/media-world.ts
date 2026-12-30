// The "digital subscriptions" world (ADR 0017): the commerce world + an indexer of digital services, three services on one framework —
// an online cinema, music, an author's channel — and people with their own agents. A day in this world is short (day_ms).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did, Json } from '../../accord-core/src/index.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { stopRenewals } from '../../accord-agent/examples/media/media.ts';
import { MediaService, type MediaFile } from '../../accord-node/examples/media/media-service.ts';
import { startWorld, REPO, CUR, type World, type Org } from './world.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
export interface MediaWorld extends World {
  day_ms: number; mediaIndexer: { ix: Indexer; url: string };
  svc: Record<'video' | 'music' | 'channel', { s: MediaService; org: Org; ref: { did: Did; url: string } }>;
  /** passport — a person with a passport (needed to sign a power of attorney). */
  person(name: string, funds: number, o?: { passport?: boolean; document?: string }): Promise<Agent>;
}

export async function startMediaWorld(o: { dir: string; day_ms?: number; tune?: (k: string, f: MediaFile) => void }): Promise<MediaWorld> {
  const day_ms = o.day_ms ?? 2000;
  const w = await startWorld({ dir: o.dir, policy: { confirm_ms: 2000, handover_ms: 8000 } });
  const stops: Stoppable[] = [], agents: Agent[] = [];
  await w.accreditChain(w.verifier.did, ['verifier', 'people']);
  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/media-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(join(o.dir, 'media-indexer'), [schema as never], { accreditors: { [w.accreditor.did]: w.accreditorUrl }, required_claims: ['organization', 'legal_name'], chains: w.trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);
  const svc = {} as MediaWorld['svc'];
  for (const k of ['video', 'music', 'channel'] as const) {
    const data = JSON.parse(readFileSync(join(REPO('accord-node'), `examples/media/${k}.json`), 'utf8')) as MediaFile;
    o.tune?.(k, data);
    let s!: MediaService;
    const org = await w.org(`media-${k}`, data.organization_claims, n => { s = new MediaService(n, data, { chains: [w.chain.did], day_ms, ...(k === 'video' ? {} : { trust: w.trustView }) }); return { behavior: s.behavior(), extra: s.handlers() }; });
    const bound = await org.node.bindPassport();
    if (!bound.ok) throw new Error(`service passport not bound: ${bound.error}`);
    await org.node.fetchSchemas(ix.did, url(is));
    await s.publish(ix.did);
    await org.node.register(ix.did, data.disclose);
    svc[k] = { s, org, ref: { did: org.node.did, url: org.url } };
  }
  const stop = w.stop;
  return Object.assign(w, { day_ms, mediaIndexer: { ix, url: url(is) }, svc,
    async person(name: string, funds: number, po: { passport?: boolean; document?: string } = {}) {
      const a = await Agent.init(join(o.dir, `person-${name}`));
      if (po.passport) {
        await a.applyCredential(w.verifier.did, w.verifierUrl, { name, birth_date: '1950-03-08', document: { country: 'TH', number: po.document ?? `person-${name}` } });
        const decision = a.awaitCredential();
        await w.verifier.approve(w.verifier.applications().find(x => x.subject === a.did && x.status === 'pending')!.id);     // people may come at the same time
        await decision;
      }
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(w.chain);
      if (funds) { await w.mint(a.payTo(), funds); await a.party!.wallet.waitBalance(CUR, funds); }
      agents.push(a);
      return a;
    },
    stop: () => { for (const a of agents) { stopRenewals(a); a.close(); } for (const s of stops) s.stop(true); stop(); },
  }) as MediaWorld;
}
