// Свой список узлов: магазины, службы доставки и другие узлы, которых человек добавил сам — без индексатора.
// Агент сам проверяет паспорт узла, сам подписан на его журнал и на журналы доверия (отзыв паспорта — сразу),
// и сам ищет по копиям записей тем же сопоставлением, которым проверяет ответы индексаторов. spec: 03, 09
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  discover, fetchLog, subscribeLog, requestPresentation, fetchParticipantSchemas, TrustFeed, matchRecord, authorDistance, hitDistance, inZone, queryErrors, recordKey, recordId,
  type Channel, type Did, type Json, type KeyPair, type LogHead, type LogSubscription, type IndexerSchema, type SearchQuery, type SignedRecord, type RecordId,
} from 'accord-core';
import type { Hit, QueryTemplate, SearchOutcome } from './agent.ts';

/** Что агент показывает о себе узлу по умолчанию — ничего; что спрашивает у узла: */
export const OWN_NODE_CLAIMS = ['organization', 'legal_name'];

export interface OwnNode {
  did: Did; url: string; name: string; role: string;
  /** Раскрытые узлом утверждения паспорта. */
  claims: Record<string, Json>;
  credential: { id: string; issuer: Did; kind: string; issued_at: string; expires_at: string };
  /** Почему узел выпал (паспорт отозван, история журнала разошлась). null — действует. */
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
  private save(n: OwnNode) { writeFileSync(this.nPath(n.did), JSON.stringify(n, null, 2) + '\n'); }

  schemas(): IndexerSchema[] { return existsSync(this.p.schemas) ? JSON.parse(readFileSync(this.p.schemas, 'utf8')) as IndexerSchema[] : []; }
  private addSchemas(list: IndexerSchema[]) {
    const all = this.schemas();
    for (const s of list) if (!all.some(x => x.id === s.id)) all.push(s);
    writeFileSync(this.p.schemas, JSON.stringify(all, null, 2) + '\n');
  }
  /** Схема по id или по имени (последняя добавленная с этим именем). */
  schema(ref: string): IndexerSchema | null { const l = this.schemas(); return l.find(s => s.id === ref) ?? l.filter(s => s.name === ref).at(-1) ?? null; }

  /** Узел выпал из списка: паспорт отозван, аккредитация его верификатора отозвана, история журнала разошлась. */
  onDropped(fn: (did: Did, reason: string) => void): () => void { this.droppedListeners.add(fn); return () => this.droppedListeners.delete(fn); }
  /** У узла новые записи (каталог, карточка). */
  onChange(fn: (did: Did) => void): () => void { this.changeListeners.add(fn); return () => this.changeListeners.delete(fn); }

  /** Картина доверия: журналы доверенных аккредиторов и их верификаторов, по подписке. */
  async trustFeed(): Promise<TrustFeed> {
    if (this.trust) return this.trust;
    const acc = this.accreditors();
    if (!Object.keys(acc).length) throw new Error('не задан ни один доверенный аккредитор: без него паспорт узла проверить нечем');
    const f = new TrustFeed(this.keys, acc, { verifiers: true });
    await f.start();
    f.onChange(() => this.revalidate());
    this.trust = f;
    return f;
  }

  /**
   * Добавить узел по ссылке: карточка участника, паспорт организации (проверка по своей картине доверия),
   * схемы, журнал целиком; дальше — подписка на журнал. Узел без действующего паспорта не добавляется.
   */
  async add(url: string): Promise<OwnNode> {
    const info = await discover(url);
    if (info.role === 'indexer') throw new Error('по ссылке индексатор — его добавляют как индексатор');
    const view = (await this.trustFeed()).view;
    const pres = await requestPresentation(this.channel(url), this.keys, info.did, OWN_NODE_CLAIMS, view);
    if (!pres.ok) throw new Error(`паспорт узла не принят: ${pres.errors.join('; ')}`);
    if (pres.credential.kind !== 'organization') throw new Error('у узла не паспорт организации');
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

  /** Подписаться на всё: доверие и журналы действующих узлов (при запуске агента). */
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
    for (const r of records) {
      if (r.visibility !== 'public' || r.schema === null) continue;
      const s = schemas.get(r.schema as RecordId);
      if (!s) continue;
      const copy: Copy = { record: r, id: recordId(r), schema: r.schema as RecordId, key: recordKey(s, r.type, r.body) };
      appendFileSync(this.cPath(did), JSON.stringify(copy) + '\n');
    }
    if (head) this.save({ ...n, head });
    if (records.length) for (const fn of this.changeListeners) { try { fn(did); } catch { /* */ } }
  }

  private async follow(did: Did): Promise<void> {
    const n = this.get(did);
    if (!n || n.dropped || this.subs.has(did)) return;
    const sub = subscribeLog(n.url, this.keys, did, {
      ...(n.head ? { anchor: n.head } : {}),
      onRecords: recs => { if (recs.length) this.ingest(did, recs, sub.head()); },
      onError: e => this.drop(did, `история журнала разошлась: ${e.message}`),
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

  /** Сверить паспорта узлов с картиной доверия — на каждое событие доверия, без опроса. */
  private revalidate() {
    if (!this.trust) return;
    for (const n of this.list()) {
      if (n.dropped) continue;
      const why = this.trust.credentialProblem(n.credential as never);
      if (why) this.drop(n.did, why);
    }
  }

  /** Действующие записи узла: для типов с ключом — последняя по ключу. */
  current(did: Did): Copy[] {
    if (!existsSync(this.cPath(did))) return [];
    const byKey = new Map<string, Copy>(), out: Copy[] = [];
    for (const l of readFileSync(this.cPath(did), 'utf8').split('\n')) {
      if (!l) continue;
      const c = JSON.parse(l) as Copy;
      if (c.key === null) out.push(c); else byKey.set(`${c.record.type} ${c.key}`, c);
    }
    return [...out, ...byKey.values()].sort((a, b) => a.record.seq - b.record.seq);
  }

  /** Поиск по своему списку — тем же сопоставлением, что и проверка ответов индексаторов. source — did агента. */
  search(t: QueryTemplate, source: Did): SearchOutcome | null {
    const schema = this.schema(t.schema);
    if (!schema) return null;
    const query = { ...t, v: 0, schema: schema.id } as SearchQuery;
    const e = queryErrors(schema.body, query);
    if (e.length) throw new Error(`запрос не подходит под схему ${schema.name}: ${e.join('; ')}`);
    const hits: Hit[] = [];
    for (const n of this.list()) {
      if (n.dropped || (this.trust && this.trust.credentialProblem(n.credential as never))) continue;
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
