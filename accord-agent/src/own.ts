// Own node list: shops, carriers and other nodes that the person added directly, without an indexer.
// The agent itself verifies the node's passport, subscribes to its journal and to the trust journals (passport revocation is seen at once),
// and searches the record copies with the same matching it uses to verify indexer responses. spec: 03, 09
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  discover, fetchLog, subscribeLog, requestPresentation, fetchParticipantSchemas, TrustFeed, matchRecord, authorDistance, hitDistance, inZone, queryErrors, recordKey, recordId, writeJson, writeFileAtomic, parseTime,
  type Channel, type Did, type Json, type KeyPair, type LogHead, type LogSubscription, type IndexerSchema, type SearchQuery, type SignedRecord, type RecordId,
} from 'accord-core';
import type { Hit, QueryTemplate, SearchOutcome } from './agent.ts';

/** What the agent shows a node about itself by default: nothing; what it asks the node for: */
export const OWN_NODE_CLAIMS = ['organization', 'legal_name'];

export interface OwnNode {
  did: Did; url: string; name: string; role: string;
  /** Passport claims disclosed by the node. */
  claims: Record<string, Json>;
  credential: { id: string; issuer: Did; kind: string; issued_at: string; expires_at: string };
  /** Why the node was dropped (passport revoked, journal history diverged). null — active. */
  dropped: string | null;
  head: LogHead | null;
  added_at: string;
}
interface Copy { record: SignedRecord; id: RecordId; schema: RecordId; key: string | null }

const fileOf = (did: Did) => did.slice(did.lastIndexOf(':') + 1);

export class OwnNodes {
  private trust: TrustFeed | null = null;
  private subs = new Map<Did, LogSubscription>();
  private droppedListeners = new Set<(did: Did, reason: string) => void>();
  private changeListeners = new Set<(did: Did) => void>();

  constructor(private readonly dir: string, private readonly keys: KeyPair, private readonly channel: (url: string) => Channel, private readonly accreditors: () => Record<Did, string>) {
    for (const d of [this.p.nodes, this.p.copies]) mkdirSync(d, { recursive: true });
  }
  private get p() { return { nodes: join(this.dir, 'nodes'), copies: join(this.dir, 'copies'), schemas: join(this.dir, 'schemas.json') }; }
  private nPath(did: Did) { return join(this.p.nodes, `${fileOf(did)}.json`); }
  private cPath(did: Did) { return join(this.p.copies, `${fileOf(did)}.jsonl`); }

  list(): OwnNode[] { return readdirSync(this.p.nodes).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.p.nodes, f), 'utf8')) as OwnNode); }
  get(did: Did): OwnNode | null { return existsSync(this.nPath(did)) ? JSON.parse(readFileSync(this.nPath(did), 'utf8')) as OwnNode : null; }
  private save(n: OwnNode) { writeJson(this.nPath(n.did), n); }

  schemas(): IndexerSchema[] { return existsSync(this.p.schemas) ? JSON.parse(readFileSync(this.p.schemas, 'utf8')) as IndexerSchema[] : []; }
  private addSchemas(list: IndexerSchema[]) {
    const all = this.schemas();
    for (const s of list) if (!all.some(x => x.id === s.id)) all.push(s);
    writeJson(this.p.schemas, all);
  }
  /** Schema by id or by name (the last one added with this name). */
  schema(ref: string): IndexerSchema | null { const l = this.schemas(); return l.find(s => s.id === ref) ?? l.filter(s => s.name === ref).at(-1) ?? null; }

  /** The node dropped off the list: passport revoked, its verifier's accreditation revoked, journal history diverged. */
  onDropped(fn: (did: Did, reason: string) => void): () => void { this.droppedListeners.add(fn); return () => this.droppedListeners.delete(fn); }
  /** The node has new records (catalog, card). */
  onChange(fn: (did: Did) => void): () => void { this.changeListeners.add(fn); return () => this.changeListeners.delete(fn); }

  /** Trust view: journals of trusted accreditors and their verifiers, by subscription. */
  async trustFeed(): Promise<TrustFeed> {
    if (this.trust) return this.trust;
    const acc = this.accreditors();
    if (!Object.keys(acc).length) throw new Error('no trusted accreditor is set: without one the node passport cannot be verified');
    const f = new TrustFeed(this.keys, acc, { verifiers: true });
    await f.start();
    f.onChange(() => this.revalidate());
    this.trust = f;
    return f;
  }

  /**
   * Add a node by link: participant card, organization passport (verified against own trust view),
   * schemas, the whole journal; after that, a journal subscription. A node without a valid passport is not added.
   */
  async add(url: string): Promise<OwnNode> {
    const info = await discover(url);
    if (info.role === 'indexer') throw new Error('the link leads to an indexer: add it as an indexer');
    const view = (await this.trustFeed()).view;
    const pres = await requestPresentation(this.channel(url), this.keys, info.did, OWN_NODE_CLAIMS, view);
    if (!pres.ok) throw new Error(`node passport not accepted: ${pres.errors.join('; ')}`);
    if (pres.credential.kind !== 'organization') throw new Error('the node does not have an organization passport');
    this.addSchemas(await fetchParticipantSchemas(this.channel(url), this.keys, info.did));
    this.unfollow(info.did);
    rmSync(this.cPath(info.did), { force: true });
    const c = pres.credential;
    const n: OwnNode = { did: info.did, url, name: info.name, role: info.role, claims: pres.claims, dropped: null, head: null, added_at: new Date().toISOString(),
      credential: { id: c.id, issuer: c.issuer, kind: c.kind, issued_at: c.issued_at, expires_at: c.expires_at } };
    const { records, head } = await fetchLog(this.channel(url), this.keys, info.did);
    this.save(n);
    this.ingest(info.did, records, head);
    await this.follow(info.did);
    return this.get(info.did)!;
  }

  remove(did: Did) { this.unfollow(did); rmSync(this.nPath(did), { force: true }); rmSync(this.cPath(did), { force: true }); }

  /** Subscribe to everything: trust and the journals of active nodes (when the agent starts). */
  async start(): Promise<void> {
    if (!this.list().length) return;
    await this.trustFeed();
    this.revalidate();
    await Promise.all(this.list().filter(n => !n.dropped).map(n => this.follow(n.did)));
  }
  stop() { for (const d of [...this.subs.keys()]) this.unfollow(d); this.trust?.stop(); this.trust = null; }

  private ingest(did: Did, records: SignedRecord[], head: LogHead | null) {
    const n = this.get(did);
    if (!n) return;
    const schemas = new Map(this.schemas().map(s => [s.id, s.body]));
    let add = '';
    for (const r of records) {
      if (r.visibility !== 'public' || r.schema === null) continue;
      const s = schemas.get(r.schema as RecordId);
      if (!s) continue;
      const copy: Copy = { record: r, id: recordId(r), schema: r.schema as RecordId, key: recordKey(s, r.type, r.body) };
      add += JSON.stringify(copy) + '\n';
    }
    if (add) appendFileSync(this.cPath(did), add, { mode: 0o600 });
    if (head) this.save({ ...n, head });
    if (records.length) for (const fn of this.changeListeners) { try { fn(did); } catch { /* */ } }
  }

  private async follow(did: Did): Promise<void> {
    const n = this.get(did);
    if (!n || n.dropped || this.subs.has(did)) return;
    const sub = subscribeLog(n.url, this.keys, did, {
      keep: 'always',
      ...(n.head ? { anchor: n.head } : {}),
      onRecords: recs => { if (recs.length) this.ingest(did, recs, sub.head()); },
      // only another history is a reason to drop the node; after a broken or expired message the subscription is made again on the next use
      onError: e => { if (/does not continue the known history|foreign records/.test(e.message)) this.drop(did, `journal history diverged: ${e.message}`); },
      onClose: () => this.subs.delete(did),
    });
    this.subs.set(did, sub);
    await sub.ready.catch(() => {});
  }
  private unfollow(did: Did) { this.subs.get(did)?.close(); this.subs.delete(did); }

  private drop(did: Did, reason: string) {
    const n = this.get(did);
    if (!n || n.dropped) return;
    this.save({ ...n, dropped: reason });
    this.unfollow(did);
    for (const fn of this.droppedListeners) { try { fn(did, reason); } catch { /* */ } }
  }

  /** Check node passports against the trust view on every trust event, without polling. */
  private revalidate() {
    if (!this.trust) return;
    for (const n of this.list()) {
      if (n.dropped) continue;
      const why = this.trust.credentialProblem(n.credential as never);
      if (why) this.drop(n.did, why);
    }
  }

  private readonly read = new Map<Did, { stamp: string; copies: Copy[] }>();
  /** Current records of the node: for types with a key, the latest per key. */
  current(did: Did): Copy[] {
    const f = this.cPath(did);
    if (!existsSync(f)) return [];
    const stampOf = () => { const s = statSync(f); return `${s.size} ${s.mtimeMs}`; };
    const stamp = stampOf(), have = this.read.get(did);
    if (have?.stamp === stamp) return have.copies;
    const latest = new Map<string, Copy>(), lines = readFileSync(f, 'utf8').split('\n').filter(l => l);
    for (const l of lines) { const c = JSON.parse(l) as Copy; latest.set(c.key === null ? c.id : `${c.record.type} ${c.key}`, c); }
    const copies = [...latest.values()].sort((a, b) => a.record.seq - b.record.seq);
    // superseded copies are of no use: once they are most of the file, it is rewritten
    const compact = lines.length > 200 && lines.length > 2 * copies.length;
    if (compact) writeFileAtomic(f, copies.map(c => JSON.stringify(c) + '\n').join(''));
    this.read.set(did, { stamp: compact ? stampOf() : stamp, copies });
    return copies;
  }

  /** Search the own list with the same matching used to verify indexer responses. source — the agent's did. */
  search(t: QueryTemplate, source: Did): SearchOutcome | null {
    const schema = this.schema(t.schema);
    if (!schema) return null;
    const query = { ...t, v: 0, schema: schema.id } as SearchQuery;
    const e = queryErrors(schema.body, query);
    if (e.length) throw new Error(`the query does not fit schema ${schema.name}: ${e.join('; ')}`);
    const hits: Hit[] = [];
    for (const n of this.list()) {
      // without the trust feed revocations are not visible, but the term of the passport is
      if (n.dropped || (this.trust ? this.trust.credentialProblem(n.credential as never) : !((parseTime(n.credential.expires_at) ?? 0) > Date.now()))) continue;
      if (this.trust && !this.subs.has(n.did)) void this.follow(n.did);
      const cur = this.current(n.did).filter(c => c.schema === schema.id).map(c => c.record);
      const byAuthor = authorDistance(schema.body, query, cur);
      if (query.near && query.near.on !== 'record' && !inZone(query, byAuthor)) continue;
      const context = cur.filter(r => r.type !== query.type);
      for (const r of cur) {
        if (r.type !== query.type) continue;
        const m = matchRecord(schema.body, query, r);
        if (!m) continue;
        const dist = query.near?.on === 'record' ? hitDistance(schema.body, query, r, cur) : byAuthor;
        if (!inZone(query, dist)) continue;
        const base = { author: n.did, record: r, id: recordId(r), distance_m: dist, context, claims: n.claims, url: n.url, mirrors: [], indexer: source, schema, own: true };
        if (query.group === 'variant' && m.variants.length) for (const v of m.variants) hits.push({ ...base, variants: [v] });
        else hits.push({ ...base, variants: m.variants });
      }
    }
    hits.sort((a, b) => (a.distance_m ?? 0) - (b.distance_m ?? 0));
    return { indexer: source, query, total: hits.length, hits, errors: [], own: true };
  }
}
