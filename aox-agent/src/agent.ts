// Фреймворк агента человека: паспорт, индексаторы, поиск с проверкой, сравнение индексаторов. spec: 03, 09
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, HttpChannel, Log, FileLogStorage, writeReview, sendReview, fetchReviews, computeReputation, rolesOf,
  type Closure, type Reputation, type TrustedChain, type HashId, type SignedRecord, request, createEnvelope, fetchIndexerSchemas, verifySearchResults, queryErrors,
  applyForCredential, awaitCredential as awaitVerifierDecision, queryHash, discover, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS, toHex, signMeeting, meetingToQr,
  type KeyPair, type Did, type RecordId, type Json, type SchemaBody, type SearchQuery, type VerifiedHit, type SearchResponse,
  type IndexerSchema, type Channel, type Credential, type Disclosure,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, isSealed, unseal, type HeldDocument, verifyDocument, holdingTag, documentDigest, signHolderProof, holderProofToQr,
} from 'aox-core';

import { Party, ChainClient, documentHolding, type ShieldedAddress } from '../../aox-chain/src/index.ts';
import { AgentDeals } from './deals.ts';
import { OwnNodes } from './own.ts';
import { DocumentWallet } from './documents.ts';

export interface IndexerEntry { did: Did; url: string; schemas: IndexerSchema[]; added_at: string }

/** Запрос без привязки к конкретному индексатору: схема указывается по имени. */
export type QueryTemplate = Omit<SearchQuery, 'schema' | 'v'> & { v?: 0; schema: string };

/** Находка. indexer — кто её выдал; у находок из своего списка узлов это сам агент (own). */
export interface Hit extends VerifiedHit { indexer: Did; schema: IndexerSchema; own?: boolean }

export interface SearchOutcome {
  indexer: Did;
  query: SearchQuery;
  total: number;
  hits: Hit[];
  /** Ошибки проверки ответа: индексатор ответил неправильно — ответу не доверяем. */
  errors: string[];
  /** Выдача своего списка узлов (не индексатора). */
  own?: boolean;
}

export interface PersonCredentialState {
  verifier: Did; verifier_url: string; application_id: string; status: string;
  credential: Credential | null; disclosures: Disclosure[] | null;
}

export type ChannelFactory = (url: string) => Channel;
const fileOf = (did: Did) => did.slice('did:key:'.length);

export class Agent {
  /** Сторона в сети AOX: закрытый кошелёк, ключи сделок, свои строки эскроу. */
  party: Party | null = null;
  private constructor(readonly dir: string, readonly keys: KeyPair, private readonly channel: ChannelFactory, readonly log: Log) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), trust: join(dir, 'trust.json'), own: join(dir, 'own'), indexers: join(dir, 'indexers'), evidence: join(dir, 'evidence'), credential: join(dir, 'credential.json'), documents: join(dir, 'documents.json'), log: join(dir, 'log.jsonl'), closures: join(dir, 'closures') };
  }
  static async init(dir: string): Promise<Agent> { createKeyFile(Agent.paths(dir).keys); return Agent.open(dir); }
  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Agent> {
    const p = Agent.paths(dir);
    const keys = loadKeyFile(p.keys);
    for (const d of [p.indexers, p.evidence, p.closures]) mkdirSync(d, { recursive: true });
    return new Agent(dir, keys, channel, await Log.open(keys, new FileLogStorage(p.log)));
  }
  get did(): Did { return this.keys.did; }

  // ---------- документы у владельца (ADR 0014) ----------
  /** Документы, выданные человеку: записи медкарты, рецепты и т. п. Формат — у выдавшего. */
  get documents(): DocumentWallet { return new DocumentWallet(Agent.paths(this.dir).documents, () => new Set([this.did, ...Object.values(this.docKeys()).map(r => this.party?.dealKey(r).did).filter((d): d is Did => !!d)])); }

  // ---------- передаваемые документы (ADR 0016): билеты и т. п. ----------
  private docKeysFile() { return join(this.dir, 'document-keys.json'); }
  /** Одноразовые ключи владельца: ref ключа → did (для своих передаваемых документов). */
  private docKeys(): Record<string, string> { return existsSync(this.docKeysFile()) ? JSON.parse(readFileSync(this.docKeysFile(), 'utf8')) as Record<string, string> : {}; }
  /** Новый одноразовый ключ, на который выдадут или передадут документ (билет). Ни с кем, кроме него, не связан. */
  holderKey(ref: string): Did {
    if (!this.party) throw new Error('агент не подключён к сети');
    const did = this.party.dealKey(ref).did;
    const all = this.docKeys(); if (!all[did]) { all[did] = ref; writeFileSync(this.docKeysFile(), JSON.stringify(all)); }
    return did;
  }
  private keyFor(holder: string): KeyPair {
    const ref = this.docKeys()[holder];
    if (!ref || !this.party) throw new Error('у нас нет ключа этого документа');
    return this.party.dealKey(ref);
  }
  private async chainOf(): Promise<{ url: string; chain: string }> {
    if (!this.party) throw new Error('агент не подключён к сети');
    return { url: this.party.client.url, chain: this.party.client.chain };
  }
  /** Кто держит документ сейчас (по сети). */
  async documentHolder(id: string): Promise<Did | null> {
    const h = this.documents.get(id); if (!h) throw new Error('нет такого документа');
    return (await documentHolding((await this.chainOf()).url, h.document))?.holder ?? null;
  }
  /**
   * Передать документ (подарить билет): операцию подписывает наш одноразовый ключ, сеть проверит, что держим его мы и что
   * передавать ещё можно. Возвращает пакет для получателя (документ и поля); без ключа получателя он никому не нужен.
   */
  async giveDocument(id: string, to: Did): Promise<HeldDocument> {
    const h = this.documents.get(id); if (!h) throw new Error('нет такого документа');
    const holder = await this.documentHolder(id);
    if (!holder) throw new Error('документ не передаваемый или не зарегистрирован');
    const c = await this.chainOf();
    const client = await ChainClient.connect(c.url, this.keyFor(holder), c.chain);
    try {
      const r = await client.send('document.transfer', { tag: holdingTag(h.document), to });
      if (!r.ok) throw new Error(`сеть не приняла передачу: ${r.error}`);
    } finally { client.close(); }
    this.documents.remove(id);
    return h;
  }
  /** Принять переданный документ: он наш, только если в сети его держит наш ключ. */
  async acceptDocument(h: HeldDocument): Promise<void> {
    const v = verifyDocument(h.document);
    if (!v.ok) throw new Error(`документ: ${v.errors.join('; ')}`);
    const holder = (await documentHolding((await this.chainOf()).url, h.document))?.holder;
    if (!holder || !this.docKeys()[holder]) throw new Error('в сети этот документ держим не мы');
    this.documents.add([h], { transferred: true });
    const all = this.heldBy(); all[h.document.id] = holder; writeFileSync(join(this.dir, 'document-holders.json'), JSON.stringify(all));
  }
  /** Открыть данные, запечатанные для нашего одноразового ключа владельца (например, ключ периода канала). */
  async unsealForHolder(s: unknown, holder: string): Promise<Json> {
    if (!isSealed(s)) throw new Error('ожидались запечатанные данные');
    return unseal(s, holder === this.did ? this.keys : this.keyFor(holder));
  }
  /** Каким нашим ключом держим полученные документы (выданные нам — ключом из самого документа). */
  private heldBy(): Record<string, string> { const f = join(this.dir, 'document-holders.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Record<string, string> : {}; }
  /** Код владения для входа (QR): свежая подпись нашего ключа, которым держим документ. Показывает человек. */
  holderCode(id: string, forDid?: Did): string {
    const h = this.documents.get(id); if (!h) throw new Error('нет такого документа');
    const holder = this.heldBy()[id] ?? h.document.holder;
    const keys = holder === this.did ? this.keys : this.keyFor(holder);
    return holderProofToQr(signHolderProof(keys, h.document.transfers > 0 ? holdingTag(h.document) : documentDigest(h.document), new Date(), forDid));
  }

  /** Забрать свои документы у выдавшего (клиники): ответ запечатан для нас. Возвращает, сколько новых. */
  async fetchDocuments(issuer: Did, url: string): Promise<number> {
    const res = await request(this.channel(url), this.keys, createEnvelope(this.keys, { to: issuer, type: MT_DOCUMENT_FETCH, body: {} }), MT_DOCUMENTS);
    if (res.from !== issuer) throw new Error('ответил не тот участник');
    const sealed = (res.body as { sealed?: unknown } | null)?.sealed;
    if (!isSealed(sealed)) throw new Error('документы должны быть запечатаны для нас');
    const open = await unseal(sealed, this.keys) as { documents?: HeldDocument[] };
    return this.documents.add(open.documents ?? []);
  }

  // ---------- доверие и свой список узлов ----------

  /** Доверенные аккредиторы человека: по их журналам агент сам проверяет паспорта узлов из своего списка. */
  accreditors(): Record<Did, string> { const p = Agent.paths(this.dir).trust; return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { accreditors: Record<Did, string> }).accreditors : {}; }
  addAccreditor(did: Did, url: string) { writeFileSync(Agent.paths(this.dir).trust, JSON.stringify({ accreditors: { ...this.accreditors(), [did]: url } }, null, 2) + '\n'); }

  private own: OwnNodes | null = null;
  /** Свой список узлов: магазины и доставка, найденные без индексатора. */
  get nodes(): OwnNodes { return this.own ??= new OwnNodes(Agent.paths(this.dir).own, this.keys, this.channel, () => this.accreditors()); }
  /** Живая картина доверия по аккредиторам человека: паспорта и их отзывы — по подписке. */
  trust() { return this.nodes.trustFeed(); }

  /** Сделки: котировки, соглашения, оплата через сеть. */
  get deals(): AgentDeals { return new AgentDeals(this.dir, this.keys, this.channel, this.party); }

  /** Подключиться к сети AOX. Справки о закрытии сделок сохраняются сами (для отзывов). */
  async connectChain(o: { url: string; chain: string }): Promise<Party> {
    if (this.party) return this.party;
    const p = await Party.open({ dir: join(this.dir, 'chain'), keys: this.keys, url: o.url, chain: o.chain });
    this.party = p;
    p.on(e => { if (e.kind === 'closed' && e.change.closure) this.saveClosure(e.change.closure as unknown as Closure); });
    return p;
  }
  /** Закрытый адрес для выплат и возвратов. */
  payTo(): ShieldedAddress { if (!this.party) throw new Error('агент не подключён к сети AOX'); return this.party.address; }
  /** Одноразовый ключ сделки по ссылке. */
  dealKey(ref: string): Did { if (!this.party) throw new Error('агент не подключён к сети AOX'); return this.party.dealKey(ref).did; }
  disconnectChain() { this.party?.close(); this.party = null; }
  /**
   * Код встречи по сделке (ADR 0012): подпись ключом нашей роли в этой сделке. Человек показывает его другой стороне
   * при встрече — курьеру при получении, водителю при посадке. Свежий при каждом вызове, живёт несколько минут.
   */
  meetingCode(agreement: string, about?: string): string {
    if (!this.party) throw new Error('агент не подключён к сети AOX');
    const a = this.deals.agreement(agreement as HashId);
    const role = a ? rolesOf(a.offer, this.did)[0] : undefined;
    if (!role) throw new Error('мы не сторона этой сделки');
    return meetingToQr(signMeeting(this.party.keyFor(agreement), { role, escrow: agreement, ...(about ? { about } : {}) }));
  }
  /** Закрыть все подписки агента: сеть, свой список узлов. */
  close() { this.disconnectChain(); this.own?.stop(); }

  // ---------- отзывы и репутация ----------

  saveClosure(c: Closure) { writeFileSync(join(Agent.paths(this.dir).closures, `${c.agreement.replace(':', '-')}.json`), JSON.stringify(c, null, 2) + '\n'); }
  closure(agreement: string): Closure | null {
    const p = join(Agent.paths(this.dir).closures, `${agreement.replace(':', '-')}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Closure : null;
  }

  /**
   * Отзыв о стороне закрытой сделки: справка сети (закрытие, подписанное валидаторами), связь стороны
   * с ключом её роли (её котировка или предложение) и наша подпись ключом своей роли. Запись — в свой
   * журнал, копия — всем подключённым индексаторам.
   */
  async review(input: { agreement: string; role: string; rating: number; text: string }): Promise<{ record: SignedRecord; sent: Did[] }> {
    if (!this.party) throw new Error('агент не подключён к сети AOX');
    const a = this.deals.agreement(input.agreement as HashId);
    if (!a) throw new Error('нет такой сделки');
    const cert = await this.party.closureCert(input.agreement);
    const subject = a.offer.roles[input.role];
    if (!subject) throw new Error(`в сделке нет роли ${input.role}`);
    const link = a.offer.quotes.find(q => q.issuer === subject && (q.terms as { deal_key?: unknown } | null)?.deal_key) ?? (a.offer.author === subject ? a.offer : null);
    if (!link) throw new Error('нечем связать сторону с ключом её роли');
    const mine = rolesOf(a.offer, this.did).filter(r => r !== input.role);
    if (!mine.length) throw new Error('мы не сторона этой сделки');
    const record = await writeReview(this.log, { cert, role: input.role, subject, rating: input.rating, text: input.text, link, author: { role: mine[0]!, key: this.party.keyFor(input.agreement) } });
    const sent: Did[] = [];
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), this.keys, ix.did, record); sent.push(ix.did); } catch { /* индексатор не принял */ } }
    return { record, sent };
  }

  /** Репутация участника — считает сам агент по отзывам со всех индексаторов (дубли убираются). */
  async reputation(subject: Did, trustedChains: TrustedChain[]): Promise<Reputation> {
    const all = new Map<string, SignedRecord>();
    for (const ix of this.indexers()) { try { for (const r of await fetchReviews(this.channel(ix.url), this.keys, ix.did, subject)) all.set(r.sig, r); } catch { /* */ } }
    return computeReputation(subject, [...all.values()], { trustedChains });
  }

  // ---------- паспорт человека ----------

  credentialState(): PersonCredentialState | null {
    const p = Agent.paths(this.dir).credential;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as PersonCredentialState : null;
  }
  private saveCredential(s: PersonCredentialState) { writeFileSync(Agent.paths(this.dir).credential, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 }); }

  async applyCredential(verifier: Did, url: string, claims: Record<string, Json>): Promise<PersonCredentialState> {
    const a = await applyForCredential(this.channel(url), this.keys, verifier, { kind: 'person', claims });
    const s: PersonCredentialState = { verifier, verifier_url: url, application_id: a.id, status: a.status, credential: null, disclosures: null };
    this.saveCredential(s);
    return s;
  }
  /** Дождаться решения верификатора: паспорт приходит по подписке в момент одобрения. */
  async awaitCredential(): Promise<PersonCredentialState> {
    const cur = this.credentialState();
    if (!cur) throw new Error('заявка на паспорт не подавалась');
    const a = await awaitVerifierDecision(cur.verifier_url, this.keys, cur.verifier, cur.application_id);
    const s: PersonCredentialState = { ...cur, status: a.status, credential: a.credential ?? null, disclosures: a.disclosures ?? null };
    this.saveCredential(s);
    return s;
  }

  // ---------- индексаторы ----------

  private iPath(did: Did) { return join(Agent.paths(this.dir).indexers, `${fileOf(did)}.json`); }
  indexers(): IndexerEntry[] {
    const d = Agent.paths(this.dir).indexers;
    return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as IndexerEntry);
  }
  indexer(did: Did): IndexerEntry {
    if (!existsSync(this.iPath(did))) throw new Error(`индексатор ${did} не добавлен`);
    return JSON.parse(readFileSync(this.iPath(did), 'utf8')) as IndexerEntry;
  }
  /** Добавить индексатор по ссылке (или обновить его схемы). did узнаётся из подписанной карточки участника. */
  async addIndexer(didOrUrl: Did | string, maybeUrl?: string): Promise<IndexerEntry> {
    let did: Did, url: string;
    if (maybeUrl) { did = didOrUrl as Did; url = maybeUrl; }
    else { url = didOrUrl; const info = await discover(url); if (info.role !== 'indexer') throw new Error(`по ссылке не индексатор, а ${info.role}`); did = info.did; }
    const e: IndexerEntry = { did, url, schemas: await fetchIndexerSchemas(this.channel(url), this.keys, did), added_at: new Date().toISOString() };
    writeFileSync(this.iPath(did), JSON.stringify(e, null, 2) + '\n');
    return e;
  }

  /** Схема индексатора по id или имени (последняя версия). */
  schema(indexer: Did, ref: string): IndexerSchema | null {
    const list = this.indexer(indexer).schemas;
    return list.find(s => s.id === ref) ?? list.filter(s => s.name === ref).at(-1) ?? null;
  }

  /** Превратить шаблон в запрос к конкретному индексатору. null — у индексатора нет такой схемы. */
  bind(indexer: Did, t: QueryTemplate): { query: SearchQuery; schema: IndexerSchema } | null {
    const schema = this.schema(indexer, t.schema);
    if (!schema) return null;
    const query = { ...t, v: 0, schema: schema.id } as SearchQuery;
    const e = queryErrors(schema.body, query);
    if (e.length) throw new Error(`запрос не подходит под схему ${schema.name} индексатора ${indexer}: ${e.join('; ')}`);
    return { query, schema };
  }

  // ---------- поиск ----------

  /** Поиск у одного индексатора. Ответ проверяется целиком; подписанный ответ сохраняется как доказательство. */
  async search(indexer: Did, query: SearchQuery, schema: IndexerSchema): Promise<SearchOutcome> {
    const ix = this.indexer(indexer);
    const res = await request(this.channel(ix.url), this.keys, createEnvelope(this.keys, { to: indexer, type: MT_INDEXER_SEARCH, body: query as unknown as Json }), MT_INDEXER_RESULTS);
    const v = verifySearchResults(res.body, { indexer, query, schema: schema.body });
    if (!v.ok) return { indexer, query, total: 0, hits: [], errors: v.errors };
    this.saveEvidence(v.response, query);
    return { indexer, query, total: v.response.total, hits: v.hits.map(h => ({ ...h, indexer, schema })), errors: [] };
  }

  /** Все страницы выдачи. */
  async searchAllPages(indexer: Did, query: SearchQuery, schema: IndexerSchema, maxPages = 20): Promise<SearchOutcome> {
    const out: SearchOutcome = { indexer, query, total: 0, hits: [], errors: [] };
    let offset = query.offset ?? 0;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.search(indexer, { ...query, offset }, schema);
      out.total = page.total; out.hits.push(...page.hits); out.errors.push(...page.errors);
      if (page.errors.length || out.hits.length >= page.total || page.hits.length === 0) break;
      offset += page.hits.length;
    }
    return out;
  }

  /** Поиск по шаблону в своём списке узлов и у всех добавленных индексаторов, где есть такая схема. Совпадающие записи объединяются. */
  async searchEverywhere(t: QueryTemplate): Promise<{ outcomes: SearchOutcome[]; hits: Hit[] }> {
    const outcomes: SearchOutcome[] = [];
    const own = this.nodes.search(t, this.did);
    if (own) outcomes.push(own);
    for (const ix of this.indexers()) {
      const b = this.bind(ix.did, t);
      if (!b) continue;
      try { outcomes.push(await this.searchAllPages(ix.did, b.query, b.schema)); }
      catch (e) { outcomes.push({ indexer: ix.did, query: b.query, total: 0, hits: [], errors: [(e as Error).message] }); }
    }
    const seen = new Map<string, Hit>();
    for (const o of outcomes) for (const h of o.hits) { const k = `${h.id} ${h.variants.join(',')}`; if (!seen.has(k)) seen.set(k, h); }
    return { outcomes, hits: [...seen.values()] };
  }

  /**
   * Сравнить выдачи индексаторов с одной и той же схемой: что один показал, а другой нет.
   * Это сигнал о неполноте одного из них (или о разной свежести копий).
   */
  static compare(outcomes: SearchOutcome[]): { indexer: Did; missing: RecordId[] }[] {
    const bySchema = new Map<RecordId, SearchOutcome[]>();
    for (const o of outcomes) if (!o.errors.length && !o.own) { const l = bySchema.get(o.query.schema) ?? []; l.push(o); bySchema.set(o.query.schema, l); }
    const report: { indexer: Did; missing: RecordId[] }[] = [];
    for (const group of bySchema.values()) {
      if (group.length < 2) continue;
      const all = new Set(group.flatMap(o => o.hits.map(h => h.id)));
      for (const o of group) {
        const mine = new Set(o.hits.map(h => h.id));
        const missing = [...all].filter(id => !mine.has(id));
        if (missing.length) report.push({ indexer: o.indexer, missing });
      }
    }
    return report;
  }

  private saveEvidence(r: SearchResponse, q: SearchQuery) {
    const name = `${r.at.replace(/[:.]/g, '-')}-${toHex(new TextEncoder().encode(queryHash(q))).slice(-12)}.json`;
    writeFileSync(join(Agent.paths(this.dir).evidence, name), JSON.stringify({ query: q, response: r }, null, 2) + '\n');
  }
}

export type { SchemaBody };
