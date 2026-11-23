// Фреймворк узла организации: журнал, паспорт организации, схемы индексаторов, регистрация. spec: 02, 03, 09
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, HttpChannel, request, createEnvelope, verifyReceipt,
  validateBySchema, selectDisclosures, fetchIndexerSchemas, MT_LOG_GET, MT_INDEXER_REGISTER, MT_INDEXER_WATCH, subscribeStream, awaitCredential as awaitVerifierDecision, type Envelope, signFact, submitFact, depositToEscrow, rolesOf,
  writeReview, sendReview, type Closure,
  type EscrowPlan, type EscrowView, type HashId, watchEscrows, type EscrowUpdate, type StreamSubscription, MT_INDEXER_RECEIPT, recordId,
  type KeyPair, type MessageHandler, type Did, type RecordId, type Json, type SchemaBody, type SignedRecord, type Receipt,
  type Credential, type Disclosure, type Channel, type Visibility,
} from 'aox-core';

import { Deals, type DealBehavior } from './deals.ts';

// сообщения верификатора (aox-verifier)
export const MT_VERIFIER_APPLY = 'verifier.apply';
export const MT_VERIFIER_APPLICATION = 'verifier.application';

export interface NodeConfig { public_url: string | null; name?: string }

export interface CredentialState {
  verifier: Did; verifier_url: string; application_id: string; status: string;
  credential: Credential | null; disclosures: Disclosure[] | null;
}

export interface IndexerState {
  did: Did; url: string;
  schemas: { id: RecordId; name: string; version: string; body: SchemaBody }[];
  registered_at: string | null;
  last_receipt: Receipt | null;
  /** Какие утверждения паспорта раскрыты этому индексатору. */
  disclose?: string[];
}

export type ChannelFactory = (url: string) => Channel;
const fileOf = (did: Did) => did.slice('did:key:'.length);

export class Node {
  private ledgerSubs = new Map<Did, StreamSubscription>();
  private escrowListeners = new Set<(u: EscrowUpdate) => void>();
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly log: Log, private readonly channel: ChannelFactory) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), log: join(dir, 'log.jsonl'), config: join(dir, 'config.json'),
      credential: join(dir, 'credential.json'), indexers: join(dir, 'indexers') };
  }

  static async init(dir: string, config: Partial<NodeConfig> = {}): Promise<Node> {
    const p = Node.paths(dir);
    createKeyFile(p.keys);
    writeFileSync(p.config, JSON.stringify({ public_url: null, ...config }, null, 2) + '\n');
    return Node.open(dir);
  }

  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Node> {
    const p = Node.paths(dir);
    const keys = loadKeyFile(p.keys);
    mkdirSync(p.indexers, { recursive: true });
    return new Node(dir, keys, await Log.open(keys, new FileLogStorage(p.log)), channel);
  }

  get did(): Did { return this.keys.did; }

  config(): NodeConfig {
    const p = Node.paths(this.dir).config;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as NodeConfig : { public_url: null };
  }
  setConfig(c: Partial<NodeConfig>) { writeFileSync(Node.paths(this.dir).config, JSON.stringify({ ...this.config(), ...c }, null, 2) + '\n'); }

  // ---------- паспорт организации ----------

  credentialState(): CredentialState | null {
    const p = Node.paths(this.dir).credential;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as CredentialState : null;
  }
  private saveCredential(s: CredentialState) { writeFileSync(Node.paths(this.dir).credential, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 }); }

  /** Подать заявку верификатору на паспорт организации. claims — что организация сообщает о себе. */
  async applyCredential(verifier: Did, verifierUrl: string, claims: Record<string, Json>): Promise<CredentialState> {
    const res = await request(this.channel(verifierUrl), this.keys,
      createEnvelope(this.keys, { to: verifier, type: MT_VERIFIER_APPLY, body: { kind: 'organization', claims } }), MT_VERIFIER_APPLICATION);
    const b = res.body as { id: string; status: string };
    const s: CredentialState = { verifier, verifier_url: verifierUrl, application_id: b.id, status: b.status, credential: null, disclosures: null };
    this.saveCredential(s);
    return s;
  }

  /** Дождаться решения верификатора: паспорт приходит по подписке в момент одобрения. */
  async awaitCredential(): Promise<CredentialState> {
    const cur = this.credentialState();
    if (!cur) throw new Error('заявка на паспорт не подавалась');
    const b = await awaitVerifierDecision(cur.verifier_url, this.keys, cur.verifier, cur.application_id);
    const s: CredentialState = { ...cur, status: b.status, credential: b.credential ?? null, disclosures: b.disclosures ?? null };
    this.saveCredential(s);
    return s;
  }

  // ---------- индексаторы ----------

  private iPath(did: Did) { return join(Node.paths(this.dir).indexers, `${fileOf(did)}.json`); }
  indexer(did: Did): IndexerState {
    if (!existsSync(this.iPath(did))) throw new Error(`индексатор ${did} неизвестен — сначала получите его схемы`);
    return JSON.parse(readFileSync(this.iPath(did), 'utf8')) as IndexerState;
  }
  indexers(): IndexerState[] {
    const d = Node.paths(this.dir).indexers;
    return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as IndexerState);
  }
  private saveIndexer(s: IndexerState) { writeFileSync(this.iPath(s.did), JSON.stringify(s, null, 2) + '\n'); }

  /** Получить схемы индексатора и запомнить их. */
  async fetchSchemas(indexer: Did, url: string): Promise<IndexerState> {
    const schemas = await fetchIndexerSchemas(this.channel(url), this.keys, indexer);
    let prev: IndexerState | null = null;
    try { prev = this.indexer(indexer); } catch { /* новый */ }
    const s: IndexerState = { did: indexer, url, schemas, registered_at: prev?.registered_at ?? null, last_receipt: prev?.last_receipt ?? null };
    this.saveIndexer(s);
    return s;
  }

  /** Найти схему индексатора: по id или по имени (последняя версия с этим именем). */
  schema(indexer: Did, ref: string): IndexerState['schemas'][number] {
    const list = this.indexer(indexer).schemas;
    const s = list.find(x => x.id === ref) ?? list.filter(x => x.name === ref).at(-1);
    if (!s) throw new Error(`у индексатора нет схемы ${ref}`);
    return s;
  }

  /** Опубликовать запись по схеме индексатора. Запись проверяется до подписи. */
  async publish(indexer: Did, schemaRef: string, type: string, body: Json, visibility: Visibility = 'public'): Promise<SignedRecord> {
    const s = this.schema(indexer, schemaRef);
    const errors = validateBySchema(s.body, type, body);
    if (errors.length) throw new Error(`запись не подходит под схему ${s.name}: ${errors.join('; ')}`);
    return this.log.append({ type, schema: s.id, body, visibility });
  }

  /** Запись без схемы (служебная, не для индексаторов). */
  note(type: string, body: Json, visibility: Visibility = 'public'): Promise<SignedRecord> {
    return this.log.append({ type, body, visibility });
  }

  /** Зарегистрироваться у индексатора: адрес узла и паспорт с раскрытыми утверждениями. */
  async register(indexer: Did, disclose: string[]): Promise<Receipt> {
    const ix = this.indexer(indexer);
    const url = this.config().public_url;
    if (!url) throw new Error('не задан public_url — адрес, по которому индексатор заберёт журнал');
    const cred = this.credentialState();
    const body: Record<string, Json> = { url };
    if (cred?.credential && cred.disclosures) {
      body.credential = cred.credential as unknown as Json;
      body.disclosures = selectDisclosures(cred.disclosures, disclose) as unknown as Json;
    }
    const r = await this.receive(ix, await request(this.channel(ix.url), this.keys, createEnvelope(this.keys, { to: indexer, type: MT_INDEXER_REGISTER, body, ttlMs: 60_000 }), MT_INDEXER_RECEIPT));
    this.saveIndexer({ ...this.indexer(indexer), registered_at: new Date().toISOString(), last_receipt: r, disclose });
    await this.watchIndexer(indexer);
    return r;
  }

  private indexerSubs = new Map<Did, StreamSubscription>();
  private receiptListeners = new Set<(r: Receipt) => void>();

  /** Квитанции индексаторов в момент выдачи: индексатор сам забирает новые записи узла по подписке. */
  onReceipt(fn: (r: Receipt) => void): () => void { this.receiptListeners.add(fn); return () => this.receiptListeners.delete(fn); }

  /** Получать квитанции индексатора сразу (WebSocket). */
  async watchIndexer(indexer: Did): Promise<void> {
    if (this.indexerSubs.has(indexer)) return;
    const ix = this.indexer(indexer);
    const sub = subscribeStream(ix.url, this.keys, indexer, MT_INDEXER_WATCH, null, {
      onEvent: async (env: Envelope) => {
        if (env.type !== MT_INDEXER_RECEIPT || env.body === null) return;
        try {
          const r = await this.receive(this.indexer(indexer), env);
          this.saveIndexer({ ...this.indexer(indexer), last_receipt: r });
          for (const fn of this.receiptListeners) { try { fn(r); } catch { /* */ } }
        } catch (e) { console.error(`квитанция индексатора не принята: ${(e as Error).message}`); }
      },
      onClose: () => this.indexerSubs.delete(indexer),
      onError: () => this.indexerSubs.delete(indexer),
    });
    this.indexerSubs.set(indexer, sub);
    await sub.ready.catch(() => {});
  }

  /** При запуске узла: снова представиться индексаторам, у которых узел зарегистрирован, — они переподпишутся на журнал. */
  async reconnectIndexers(disclose: string[] = ['organization']): Promise<void> {
    for (const ix of this.indexers()) if (ix.registered_at) await this.register(ix.did, ix.disclose ?? disclose).catch(e => console.error(`индексатор ${ix.did}: ${(e as Error).message}`));
  }

  stopIndexers(): void { for (const s of this.indexerSubs.values()) s.close(); this.indexerSubs.clear(); }

  private async receive(ix: IndexerState, env: { body: Json }): Promise<Receipt> {
    const v = verifyReceipt(env.body);
    if (!v.ok) throw new Error(`квитанция не прошла проверку: ${v.errors.join('; ')}`);
    const r = v.receipt;
    const head = await this.log.head();
    if (r.indexer !== ix.did || r.author !== this.did) throw new Error('квитанция не о нас или не от этого индексатора');
    if (!head || r.seq > head.seq) throw new Error('квитанция на записи, которых у нас нет');
    const mine = await this.log.get(r.seq);
    if (!mine || recordId(mine) !== r.head) throw new Error('индексатор видит другую историю журнала');
    return r;
  }

  // ---------- сообщения ----------

  saveClosure(c: Closure) { mkdirSync(join(this.dir, 'closures'), { recursive: true }); writeFileSync(join(this.dir, 'closures', `${c.agreement.replace(':', '-')}.json`), JSON.stringify(c, null, 2) + '\n'); }
  closure(agreement: string): Closure | null {
    const p = join(this.dir, 'closures', `${agreement.replace(':', '-')}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Closure : null;
  }

  /** Отзыв о стороне закрытой сделки (например, об арбитре или покупателе): запись в журнал и копия индексаторам. */
  async review(input: { agreement: string; role: string; rating: number; text: string }) {
    const c = this.closure(input.agreement);
    if (!c) throw new Error('сделка ещё не закрыта (нет справки леджера)');
    const record = await writeReview(this.log, c, input);
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), this.keys, ix.did, record); } catch { /* */ } }
    return record;
  }

  /** Внести залог в сделку (например, плату арбитру, чтобы оспорить претензию). */
  async deposit(agreementId: HashId, amount: number, role?: string): Promise<EscrowView> {
    const d = this.deals().deal(agreementId);
    const plan = (d?.agreement.offer.terms as { payment?: EscrowPlan } | null)?.payment;
    if (!d || !plan?.ledger_url) throw new Error('нет соглашения с леджером');
    return depositToEscrow(this.channel(plan.ledger_url), this.keys, plan.ledger, agreementId, amount, role);
  }

  /** Изменения оплаты по нашим сделкам — в момент, когда они произошли в леджере. */
  onEscrow(fn: (u: EscrowUpdate) => void): () => void { this.escrowListeners.add(fn); return () => this.escrowListeners.delete(fn); }

  /** Подписаться на леджер (один раз на леджер). Изменения по нашим сделкам приходят сразу. */
  async watchLedger(ledger: Did, url: string): Promise<void> {
    if (this.ledgerSubs.has(ledger)) return;
    const sub = watchEscrows(url, this.keys, ledger, u => {
      if (u.escrow?.closure) this.saveClosure(u.escrow.closure);   // справка о закрытии — для отзыва
      for (const fn of this.escrowListeners) { try { fn(u); } catch { /* */ } }
    },
      { onClose: () => this.ledgerSubs.delete(ledger), onError: () => this.ledgerSubs.delete(ledger) });
    this.ledgerSubs.set(ledger, sub);
    await sub.ready;
  }

  /** Подписаться на леджеры всех заключённых сделок (например, после перезапуска узла). */
  async watchLedgersOfDeals(): Promise<void> {
    for (const d of this.deals().deals()) {
      const plan = (d.agreement.offer.terms as { payment?: EscrowPlan } | null)?.payment;
      if (d.status === 'concluded' && plan?.ledger_url) await this.watchLedger(plan.ledger, plan.ledger_url).catch(() => {});
    }
  }

  stopWatching(): void { for (const s of this.ledgerSubs.values()) s.close(); this.ledgerSubs.clear(); }

  /** Сообщить леджеру факт исполнения по заключённому соглашению. */
  async fact(agreementId: HashId, event: string, data: Json = null, role?: string): Promise<EscrowView> {
    const d = this.deals().deal(agreementId);
    if (!d || d.status !== 'concluded') throw new Error('нет заключённого соглашения с таким id');
    const offer = d.agreement.offer;
    const my = rolesOf(offer, this.did);
    const r = role ?? (my.length === 1 ? my[0]! : undefined);
    if (!r || !my.includes(r)) throw new Error(`укажите роль: ${my.join(', ')}`);
    const plan = (offer.terms as { payment?: EscrowPlan } | null)?.payment;
    if (!plan?.ledger_url) throw new Error('в соглашении нет леджера');
    return submitFact(this.channel(plan.ledger_url), this.keys, plan.ledger, signFact(this.keys, { agreement: agreementId, role: r, event, data }));
  }

  /** Сделки узла: котировки и соглашения с поведением конкретного узла. */
  deals(behavior: DealBehavior = {}): Deals {
    // после заключения — подписка на леджер из плана оплаты, чтобы узнавать об оплате и фактах сразу
    const withWatch: DealBehavior = { ...behavior, concluded: async a => {
      const plan = (a.offer.terms as { payment?: EscrowPlan } | null)?.payment;
      if (plan?.ledger_url) await this.watchLedger(plan.ledger, plan.ledger_url).catch(() => {});
      if (behavior.concluded) await behavior.concluded(a);
    } };
    return new Deals(this.dir, this.keys, withWatch);
  }

  handlers(behavior?: DealBehavior): Record<string, MessageHandler> {
    // В v0 узел отдаёт журнал целиком; закрытые данные сделок хранятся не в журнале, а в data/agreements (spec 02, 04).
    return { [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env), ...(behavior ? this.deals(behavior).handlers() : {}) };
  }
}
