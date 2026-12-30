// What a screen needs to show those who run the world (indexers, verifiers, insurers…): how much each has done since the start and its latest
// messages, however long ago they were: a passport is issued once, and the stream forgets it in an hour.
import type { Did } from 'accord-core';
import type { ObservedEvent, Registry, Tally } from './types.ts';

export const BACKSTAGE = new Set(['accreditor', 'verifier', 'indexer', 'ledger', 'issuer', 'arbiter', 'insurer', 'auditor', 'storage', 'gateway']);
/** Technical noise nobody wants to read. */
const NOISE = /^(accord\.log\.|chain\.|accreditor\.anchor|indexer\.schema|device\.watch)/;
const KEEP = 14;

export class Backstage {
  private counts = new Map<Did, Map<string, number>>();
  private last = new Map<Did, ObservedEvent[]>();
  see(e: ObservedEvent) {
    const env = e.envelope, r = e.record;
    if (r) { this.count(r.author, '+' + r.type); this.keep(r.author, e); }
    if (!env) return;
    this.count(env.from, '>' + env.type); this.count(env.to, '<' + env.type);
    if (!NOISE.test(env.type)) { this.keep(env.from, e); this.keep(env.to, e); }
  }
  private count(did: Did, key: string) { let m = this.counts.get(did); if (!m) this.counts.set(did, m = new Map()); m.set(key, (m.get(key) ?? 0) + 1); }
  private keep(did: Did, e: ObservedEvent) { let l = this.last.get(did); if (!l) this.last.set(did, l = []); l.push(e); if (l.length > KEEP) l.shift(); }
  private dids = (r: Registry) => r.participants.filter(p => BACKSTAGE.has(p.role)).map(p => p.did);
  tally(r: Registry): Tally { return Object.fromEntries(this.dids(r).map(d => [d, Object.fromEntries(this.counts.get(d) ?? [])])); }
  recent(r: Registry): ObservedEvent[] { return this.dids(r).flatMap(d => this.last.get(d) ?? []); }
}
