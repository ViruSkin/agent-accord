// The authorities of the jurisdiction: a court, a tax authority and a central bank. Every private operation on the network carries a copy that any
// two of the three can open together, and only under a warrant of the court (spec 11). One of them alone opens nothing.
import { join } from 'node:path';
import { signWarrant, type Did, type HashId, type Json } from 'accord-core';
import { Auditor, disclose } from '../../accord-auditor/src/index.ts';
import type { ChainNode } from '../../accord-chain/src/index.ts';
import { startServer as nodeServe } from '../../accord-node/src/index.ts';
import type { Participant } from './world.ts';
import type { Sphere } from './spheres/site.ts';

const WHO = [['court', 'Phuket Provincial Court'], ['tax', 'Revenue Department'], ['central-bank', 'Central Bank']] as const;
export const THRESHOLD = 2;

export interface Authorities {
  /** For the genesis of the network. */ audit(currencies: string[]): { jurisdictions: { code: string; k: number; currencies: string[]; members: { did: Did; name: string; keyset: Auditor['keys']['keyset']; url: string; tax?: true }[] }[] };
  /** The network is up: they read the copies from it. story — now and then the court asks to open one closed deal. */
  start(chain: ChainNode, add: (p: Participant, keys: Auditor['keys']) => void, changed: () => void): Sphere;
}

export async function startAuthorities(dir: string, serve: (s: ReturnType<typeof nodeServe>) => string): Promise<Authorities> {
  const all = await Promise.all(WHO.map(async ([id, name]) => { const a = await Auditor.init(join(dir, id), { name }); return { id, name, a, url: serve(nodeServe(a.node, 0, '127.0.0.1', { extra: a.handlers() })) }; }));
  const [court, tax] = all as [typeof all[0], typeof all[0]];
  return {
    audit: currencies => ({ jurisdictions: [{ code: 'TH', k: THRESHOLD, currencies, members: all.map(x => ({ did: x.a.did, name: x.name, keyset: x.a.keys.keyset, url: x.url, ...(x === tax ? { tax: true as const } : {}) })) }] }),
    start(chain, add, changed) {
      const cases: Json[] = [], closed: HashId[] = [];
      for (const x of all) {
        x.a.setCourts([court.a.did]); x.a.useChain(chain.url);
        add({ id: x.id, role: 'auditor', name: x.name, did: x.a.did, url: x.url, profile: { threshold: THRESHOLD, of: all.length, cases } }, x.a.keys);
      }
      chain.onBlock((_b, events) => { for (const e of events) if (e.kind === 'pescrow' && e.change.kind === 'closed') { closed.push(e.id as HashId); if (closed.length > 12) closed.shift(); } });
      let n = 0;
      return { id: 'audit', async story(t) {
        const deal = closed.length ? t.r.pick(closed) : null;
        if (!deal) return;
        const no = `No. ${++n}/2026`, warrant = signWarrant(court.a.keys, { to: tax.a.did, scope: { escrow: deal }, reason: `a tax check, case ${no}`, ttlMs: 3_600_000 });
        // first the tax authority on its own: its own share is not enough
        const ask = (of: typeof all) => disclose(tax.a.keys, of.map(x => ({ did: x.a.did, url: x.url })), warrant, { chainUrl: chain.url });
        const alone = await ask([tax]);
        await t.pause(3, 6);
        const both = await ask([tax, court]);
        cases.unshift({ at: new Date().toISOString(), no, deal, alone: alone.items.length, opened: both.items.length, true: both.items.every(i => !i.errors.length), by: [tax.name, court.name] });
        cases.length = Math.min(cases.length, 10);
        changed();
        t.log(`audit: case ${no}, one alone opened ${alone.items.length} copies, two under a warrant ${both.items.length}`);
      } };
    },
  };
}
