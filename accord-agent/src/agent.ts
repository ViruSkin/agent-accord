// Фреймворк агента человека: паспорт, индексаторы, поиск с проверкой, сравнение индексаторов. spec: 03, 09
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createKeyFile, loadKeyFile, rotateParticipantKeys, type KeyRotation, HttpChannel, Log, FileLogStorage, writeReview, signAnonReview, verifyReview, RT_REVIEW_HIDDEN, dealKeyBinding, generateKeyPair,
  requestCredentialCopies, requestUserCredential, createPresentation, keyPairFromSeed, fromB64u, toB64u as b64u, type Envelope as CopyEnvelope, reviewClaim, verifyReviewClaim, RT_REVIEW_CLAIM, subscribeLog, watchReviews, sendReview, fetchReviews, computeReputation, rolesOf,
  type Closure, type Reputation, type TrustedChain, type HashId, type SignedRecord, request, createEnvelope, fetchIndexerSchemas, verifySearchResults, queryErrors, nextPageQuery, seamErrors, hitSortKey, compareHits, type SortValue,
  applyForCredential, awaitCredential as awaitVerifierDecision, queryHash, discover, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS, toHex, requestMeeting, answerMeeting, askMirror, keepMirror, mirrorsOf, fetchLogAny, RT_STORAGE, type StorageReceipt, mirrorClosedRecords, sendSealedCopies, type Requester, answerEntry, type EntryTicket, type EntryRequest, type HolderProof, type SearchPass, type MeetingDeal, type MeetingRequest, type MeetingToken, type ProximityLink,
  type KeyPair, type Did, type RecordId, type Json, type SchemaBody, type SearchQuery, type VerifiedHit, type SearchResponse, type ForkProof, reportFork,
  type IndexerSchema, type Channel, type Credential, type Disclosure,
  issuePower, presentPower, powerCovers, hashId, statusTag, type PowerCheck, POWER_TYPE, type PowerScope, type PowerFields, type DocumentPresentation, type Offer,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, isSealed, unseal, type HeldDocument, verifyDocument, holdingTag, documentDigest, signHolderProof, holderProofToQr,
  ProviderDeals, handleLogGet, verifyReceipt, subscribeStream, recordId, MT_INDEXER_WATCH, validateBySchema, selectDisclosures, MT_LOG_GET, MT_INDEXER_REGISTER, MT_INDEXER_RECEIPT,
  type DealBehavior, type MessageHandler, type Receipt, type Visibility,
} from 'accord-core';

import { payFromAccount, cashOut, fundFromAccount, type IssuerRef } from '../../accord-issuer/src/index.ts';
import { Party, ChainClient, documentHolding, documentRevokeBody, documentRevocation, type PlanPublic, verifyReviewPerson, verifyHiddenReview, type ShieldedAddress } from '../../accord-chain/src/index.ts';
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
  /** Подписанный ответ последней страницы (у своего списка узлов — нет). */
  response?: SearchResponse;
  /** Доказательства развилки журналов авторов, чьи записи подошли бы (02 §Развилка): таким авторам не верить. */
  forks?: ForkProof[];
  /** Выдача своего списка узлов (не индексатора). */
  own?: boolean;
}

export interface PersonCredentialState {
  verifier: Did; verifier_url: string; application_id: string; status: string;
  credential: Credential | null; disclosures: Disclosure[] | null;
}

export type ChannelFactory = (url: string) => Channel;
const fileOf = (did: Did) => did.slice(did.lastIndexOf(':') + 1);

/** Человек из круга доверия: did и адрес, где читать его журнал (шлюз или зеркало). */
export interface CircleMember { did: Did; url: string; name?: string }

export class Agent {
  /** Сторона в сети Accord: закрытый кошелёк, ключи сделок, свои строки эскроу. */
  party: Party | null = null;
  private constructor(readonly dir: string, readonly keys: KeyPair, private readonly channel: ChannelFactory, readonly log: Log) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), next: join(dir, 'next-key.json'), trust: join(dir, 'trust.json'), own: join(dir, 'own'), indexers: join(dir, 'indexers'), evidence: join(dir, 'evidence'), credential: join(dir, 'credential.json'), copies: join(dir, 'credential-copies.json'), documents: join(dir, 'documents.json'), log: join(dir, 'log.jsonl'), closures: join(dir, 'closures'), circle: join(dir, 'circle.json'), bank: join(dir, 'bank.json') };
  }
  /** Новый агент. Запасной секрет (следующий набор ключей) — отдельным файлом next-key.json: его СЛЕДУЕТ унести с машины. */
  static async init(dir: string): Promise<Agent> { createKeyFile(Agent.paths(dir).keys, { nextPath: Agent.paths(dir).next }); return Agent.open(dir); }
  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Agent> {
    const p = Agent.paths(dir);
    const keys = loadKeyFile(p.keys);
    for (const d of [p.indexers, p.evidence, p.closures]) mkdirSync(d, { recursive: true });
    return new Agent(dir, keys, channel, await Log.open(keys, new FileLogStorage(p.log)));
  }
  get did(): Did { return this.keys.did; }

  /**
   * Сменить ключи (spec 01 §Смена ключей): на набор, объявленный заранее, — нужен запасной секрет (nextPath, по
   * умолчанию next-key.json; новый запасной секрет пишется туда же). did, паспорт, журнал, репутация и кошелёк — те же.
   * Запись о смене — в свой журнал: подписчики (индексаторы, стороны сделок) узнают сразу, и подписи прежними ключами,
   * сделанные позже, у них больше не пройдут.
   */
  async rotateKeys(o: { nextPath?: string; afterPath?: string } = {}): Promise<{ rotation: KeyRotation; record: SignedRecord }> {
    const p = Agent.paths(this.dir);
    const party = this.party;
    return rotateParticipantKeys(p.keys, this.keys, this.log, { nextPath: o.nextPath ?? p.next, ...(o.afterPath ? { afterPath: o.afterPath } : {}),
      // сеть узнаёт о смене из подписи новым набором: дальше операции прежним набором не принимаются (spec 12 §Смена ключей)
      ...(party ? { announce: () => party.client.send('keys.rotate', {}) } : {}) });
  }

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
  /** Ключ владельца (одноразовый): подписать им запрос — например, поиск по пропуску. */
  holderKeys(holder: Did): KeyPair { return this.keyFor(holder); }
  private passesFile() { return join(this.dir, 'search-passes.json'); }
  /** Пропуски на поиск по индексаторам (spec 03 §Подписка на поиск). */
  searchPasses(): Record<string, SearchPass> { return existsSync(this.passesFile()) ? JSON.parse(readFileSync(this.passesFile(), 'utf8')) as Record<string, SearchPass> : {}; }
  /** Искать у индексатора по этому пропуску (подписывать поиск его ключом). */
  useSearchPass(p: SearchPass) { writeFileSync(this.passesFile(), JSON.stringify({ ...this.searchPasses(), [p.issuer]: p })); }
  /** Каким ключом подписывать поиск: действующий пропуск — его ключом, иначе своим did. */
  private searchKeys(indexer: Did): KeyPair {
    const p = this.searchPasses()[indexer];
    return p && Date.now() >= Date.parse(p.from) && Date.now() < Date.parse(p.until) ? this.keyFor(p.holder) : this.keys;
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
    return (await documentHolding((await this.chainOf()).url, h.document, h.document.sigs[0]!.by))?.holder ?? null;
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
      const r = await client.send('document.transfer', { tag: holdingTag(h.document), issuer: h.document.sigs[0]!.by, to });
      if (!r.ok) throw new Error(`сеть не приняла передачу: ${r.error}`);
    } finally { client.close(); }
    this.documents.remove(id);
    return h;
  }
  /** Принять переданный документ: он наш, только если в сети его держит наш ключ. */
  async acceptDocument(h: HeldDocument): Promise<void> {
    const v = verifyDocument(h.document);
    if (!v.ok) throw new Error(`документ: ${v.errors.join('; ')}`);
    const holder = (await documentHolding((await this.chainOf()).url, h.document, h.document.sigs[0]!.by))?.holder;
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
  /** Ключ, которым держим документ (выданный нам — ключ из самого документа, подаренный — одноразовый). */
  private holdingKeys(id: string): KeyPair {
    const h = this.documents.get(id); if (!h) throw new Error('нет такого документа');
    const holder = this.heldBy()[id] ?? h.document.holder;
    return holder === this.did ? this.keys : this.keyFor(holder);
  }
  /** Код владения для предъявления по сети (for — кому): свежая подпись нашего ключа, которым держим документ. */
  holderCode(id: string, forDid?: Did, challenge?: string): string {
    const h = this.documents.get(id); if (!h) throw new Error('нет такого документа');
    return holderProofToQr(signHolderProof(this.holdingKeys(id), h.document.transfers > 0 ? holdingTag(h.document) : documentDigest(h.document), new Date(), forDid, challenge));
  }
  /** Документы, по которым устройство человека может пройти на входе по ближнему каналу (ADR 0027). */
  entryTickets(): EntryTicket[] {
    const now = Date.now();
    // пройти можно у любого, кто подписал документ (выдавший); у документа с несколькими подписями — у каждого из них
    return this.documents.list().filter(h => Date.parse(h.document.expires_at) > now).flatMap(h => [...new Set(h.document.sigs.map(s => s.by))].map(issuer => ({
      tag: h.document.transfers > 0 ? holdingTag(h.document) : documentDigest(h.document), issuer, key: this.holdingKeys(h.document.id), id: h.document.id })));
  }
  /**
   * Ответить на вызов входа по ближнему каналу: проверить подпись выдавшего, спросить человека, по какому документу
   * пройти (confirm возвращает метку или null), подписать доказательство владения на этот вызов. null — отказ.
   */
  answerEntry(link: ProximityLink, confirm: (r: EntryRequest) => HashId | null | Promise<HashId | null>): Promise<HolderProof | null> {
    return answerEntry(link, { tickets: this.entryTickets(), confirm });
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

  // ---------- доверенность (spec 04 §Сделка по доверенности, ADR 0096) ----------

  /**
   * Выдать доверенность представителю: от нашего имени, в пределах scope, на срок. Подписываем сами и прикладываем
   * свой паспорт (disclose — какие утверждения показать сторонам). Документ отдать представителю (acceptPower у него).
   */
  grantPower(representative: Did, scope: PowerScope, o: { ttlMs: number; disclose?: string[] }): HeldDocument {
    const c = this.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('доверенность подписывается с паспортом: паспорта нет');
    const h = issuePower(this.keys, { representative, scope, ttlMs: o.ttlMs, signer: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, o.disclose ?? []) } });
    const f = join(this.dir, 'powers-granted.json');
    writeFileSync(f, JSON.stringify([...this.powersGranted(), h]), { mode: 0o600 });
    return h;
  }
  /** Доверенности, которые мы выдали (чтобы отозвать). */
  powersGranted(): HeldDocument[] { const f = join(this.dir, 'powers-granted.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as HeldDocument[] : []; }
  /** Отозвать выданную доверенность: операция сети, каждая сторона узнаёт в момент проверки; заключённые сделки остаются. */
  async revokePower(id: string) {
    const h = this.powersGranted().find(x => x.document.id === id);
    if (!h) throw new Error('такой доверенности мы не выдавали');
    if (!this.party) throw new Error('агент не подключён к сети');
    return this.party.client.send('document.revoke', documentRevokeBody(h.document));
  }
  /**
   * Доверенность вместе с тем, что представителю нужно для дела: адрес доверителя для выплат (продажа за него) и
   * одноразовые ключи владельца, на которые выдадут документы покупок за него (по одному на покупку).
   */
  grantPowerKit(representative: Did, scope: PowerScope, o: { ttlMs: number; disclose?: string[]; holders?: number }): PowerKit {
    if (!this.party) throw new Error('агент не подключён к сети');
    const power = this.grantPower(representative, scope, o);
    const holders = Array.from({ length: o.holders ?? 5 }, (_, i) => this.holderKey(`power:${power.document.id}:${i}`));
    return { power, pay_to: this.payTo(), holders };
  }
  /** Принять доверенность (мы — представитель): только выданную нам и именно доверенность; с набором — и адрес, и ключи. */
  acceptPower(x: HeldDocument | PowerKit): boolean {
    const h = 'power' in x ? x.power : x;
    if (h.document.type !== POWER_TYPE || h.document.holder !== this.did) return false;
    this.documents.add([h]);
    if (!this.documents.get(h.document.id)) return false;
    if ('power' in x) {
      const principal = (h.disclosures.find(d => d.name === 'principal')?.value) as Did;
      const all = this.kits(), k = all[principal] ?? { pay_to: x.pay_to, holders: [] };
      all[principal] = { pay_to: x.pay_to, holders: [...k.holders, ...x.holders.filter(d => !k.holders.includes(d))] };
      writeFileSync(this.kitsFile(), JSON.stringify(all), { mode: 0o600 });
    }
    return true;
  }
  private kitsFile() { return join(this.dir, 'power-kits.json'); }
  private kits(): Record<string, { pay_to: ShieldedAddress; holders: Did[] }> { return existsSync(this.kitsFile()) ? JSON.parse(readFileSync(this.kitsFile(), 'utf8')) : {}; }
  /** Адрес доверителя для выплат (из его набора) или null. */
  principalPayTo(principal: Did): ShieldedAddress | null { return this.kits()[principal]?.pay_to ?? null; }
  /** Взять один ключ владельца доверителя под покупку за него; кончились — ошибка (попросить новый набор). */
  takeHolderFor(principal: Did): Did {
    const all = this.kits(), k = all[principal];
    const d = k?.holders[0];
    if (!d) throw new Error('ключей владельца от доверителя не осталось — попросите у него новый набор');
    all[principal] = { ...k!, holders: k!.holders.slice(1) };
    writeFileSync(this.kitsFile(), JSON.stringify(all), { mode: 0o600 });
    return d;
  }
  /** Доверенности, которые держим мы (представитель): от кого, на что, до какого числа. */
  powersHeld(): { id: string; principal: Did; basis: string; profiles: string[]; roles: string[]; expires_at: string; pay_to_known: boolean; holders_left: number }[] {
    const k = this.kits();
    return this.documents.list(POWER_TYPE).filter(h => h.document.holder === this.did).map(h => {
      const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as PowerFields;
      return { id: h.document.id, principal: f.principal, basis: f.basis, profiles: f.profiles, roles: f.roles, expires_at: h.document.expires_at, pay_to_known: !!k[f.principal], holders_left: k[f.principal]?.holders.length ?? 0 };
    });
  }
  /** Доверенность от principal на сделку этого профиля в этой роли — для предложения; null — нет действующей. */
  powerFor(principal: Did, profile: string, role: string): DocumentPresentation | null {
    const now = Date.now();
    for (const h of this.documents.list(POWER_TYPE)) {
      const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as PowerFields;
      if (f.principal === principal && Date.parse(h.document.expires_at) > now && powerCovers(f, profile, role)) return presentPower(h);
    }
    return null;
  }
  /**
   * Как агент проверяет доверенности других сторон (отвечают за доверителя): паспорта подписавших — по нашей картине
   * доверия, отзыв — разовым запросом к сети в момент сделки. Отдать в propose (powers).
   */
  async powerCheck(): Promise<PowerCheck> {
    const f = await this.trust();
    return { view: () => f.view, revoked: async doc => {
      if (!this.party) throw new Error('агент не подключён к сети: отзыв доверенности не проверить');
      return !!(await documentRevocation(this.party.client.url, doc));
    } };
  }
  /** Поле principals предложения: наша роль role — за principal. Нет доверенности — ошибка. */
  actingFor(principal: Did, profile: string, role: string): NonNullable<Offer['principals']> {
    const power = this.powerFor(principal, profile, role);
    if (!power) throw new Error(`нет действующей доверенности от ${principal.slice(0, 24)}… на ${profile} в роли ${role}`);
    return { [role]: { principal, power } };
  }

  // ---------- средства по доверенности (ADR 0097) ----------
  // Доверитель кладёт сумму в сделку сети на имя представителя; тот тратит её только переносом в сделки (покупки за
  // доверителя), а не в кошелёк. Сумму и срок держит сеть; возвраты по сделкам и остаток — доверителю.

  /** План средств: представитель тратит после своего факта spend; доверитель закрывает (close) — остаток назад. */
  static allowancePlan(): PlanPublic {
    return { payer: 'principal', payouts: [{ to: 'representative', release: { fact: 'give', by: 'principal' }, move: { fact: 'spend', by: 'representative', delegate: true } }],
      refund_all: { fact: 'close', by: 'principal' } };
  }
  /** Представитель: ключ и адрес, на которые доверитель откроет средства (отдать доверителю вместе с согласием). */
  allowanceKey(ref: string): { key: Did; pay_to: ShieldedAddress } { return { key: this.dealKey(`allowance:${ref}`), pay_to: this.payTo() }; }
  /** Доверитель: открыть средства на имя представителя. Возвращает id сделки средств — отдать представителю. */
  /**
   * power — доверенность, под которую открыты средства: отзовёт её любой подписавший — средства закроются сами
   * (событие отзыва в сети), остаток вернётся.
   */
  async openAllowance(rep: { key: Did; pay_to: ShieldedAddress }, o: { amount: number; currency: string; power?: HeldDocument }): Promise<string> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const escrow = hashId({ allowance: crypto.randomUUID() } as unknown as Json);
    this.party.bind(`allowance:${escrow}`, escrow);
    const r = await this.party.lock(escrow, { plan: Agent.allowancePlan(), keys: { principal: this.party.dealKey(`allowance:${escrow}`).did, representative: rep.key }, currency: o.currency, lines: [{ cap: o.amount, to: rep.pay_to }] });
    if (!r.ok) throw new Error(`средства не открыты: ${r.error}`);
    this.saveAllowances({ ...this.allowances(), [escrow]: o.power ? { tag: statusTag(o.power.document), signers: o.power.document.sigs.map(s => s.by), power: o.power.document, closed: false } : { closed: false } });
    return escrow;
  }
  private allowancesFile() { return join(this.dir, 'allowances.json'); }
  /** Открытые нами средства, привязанные к доверенности: метка статуса доверенности и кто вправе её отозвать. */
  private allowances(): Record<string, { tag?: string; signers?: Did[]; power?: HeldDocument['document']; closed: boolean }> {
    return existsSync(this.allowancesFile()) ? JSON.parse(readFileSync(this.allowancesFile(), 'utf8')) : {};
  }
  private saveAllowances(a: ReturnType<Agent['allowances']>) { writeFileSync(this.allowancesFile(), JSON.stringify(a), { mode: 0o600 }); }
  /** Доверенность отозвана (отзыв — от одного из подписавших): закрыть средства под неё, один раз. */
  private async closeOnRevoke(tag: string, by: Did) {
    const all = this.allowances();
    for (const [escrow, a] of Object.entries(all)) {
      if (a.closed || !a.tag || a.tag !== tag || !a.signers?.includes(by)) continue;
      all[escrow] = { ...a, closed: true }; this.saveAllowances(all);
      const r = await this.closeAllowance(escrow).catch(e => ({ ok: false, error: (e as Error).message }));
      if (!r.ok && !/закрыт|решен/.test(r.error ?? '')) { const x = this.allowances(); x[escrow] = { ...a, closed: false }; this.saveAllowances(x); }
    }
  }
  /** После запуска: доверенности, отозванные, пока агента не было на связи, — разовый запрос к сети. */
  private async recoverRevoked() {
    if (!this.party) return;
    for (const [, a] of Object.entries(this.allowances())) {
      if (a.closed || !a.power || !a.tag) continue;
      const r = await documentRevocation(this.party.client.url, a.power).catch(() => null);
      if (r) await this.closeOnRevoke(a.tag, r.by);
    }
  }
  /** Доверитель: закрыть средства — остаток возвращается сразу; уже сделанные траты остаются в своих сделках. */
  async closeAllowance(escrow: string) {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    return this.party.fact(escrow, 'principal', 'close');
  }
  /** Представитель: принять средства (ключ — из allowanceKey с тем же ref). */
  acceptAllowance(escrow: string, ref: string, principal?: Did) {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    this.party.bind(`allowance:${ref}`, escrow);
    const all = this.allowancesHeldRaw(); all[escrow] = { ref, ...(principal ? { principal } : {}) };
    writeFileSync(join(this.dir, 'allowances-held.json'), JSON.stringify(all), { mode: 0o600 });
  }
  private allowancesHeldRaw(): Record<string, { ref: string; principal?: Did }> { const f = join(this.dir, 'allowances-held.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  /** Средства, которые доверители открыли нам: сколько осталось. */
  allowancesHeld(): { escrow: string; principal: Did | null; left: number }[] {
    return Object.entries(this.allowancesHeldRaw()).map(([escrow, a]) => ({ escrow, principal: a.principal ?? null, left: this.allowanceLeft(escrow) }));
  }
  /** Средства, которые открыли мы (доверитель), и закрыты ли они. */
  allowancesOpened(): { escrow: string; power: string | null; closed: boolean }[] {
    return Object.entries(this.allowances()).map(([escrow, a]) => ({ escrow, power: a.power?.id ?? null, closed: a.closed || !!this.party?.deal(escrow)?.closed }));
  }
  /** Сколько осталось в средствах (по открытой строке, которую видит представитель). */
  allowanceLeft(escrow: string): number {
    const l = this.party?.deal(escrow)?.lines.filter(x => x?.state === 'locked' && x.opening).at(-1);
    return l?.opening?.cap ?? 0;
  }
  /**
   * Представитель: оплатить сделку из средств доверителя — вместо блокировки своих денег. Сделка — наша, по соглашению
   * с оплатой через сеть; строки — её выплаты плательщика. Факт spend называет сделку и хеш её плана и ключей.
   */
  async payFromAllowance(escrow: string, deal: HashId, lines: { payout: number; cap: number; to: ShieldedAddress }[]) {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const a = this.deals.agreement(deal);
    const p = (a?.offer.terms as { payment?: { plan: PlanPublic; keys: Record<string, Did> } } | null)?.payment;
    if (!p) throw new Error('в соглашении нет оплаты через сеть');
    const d = this.party.deal(escrow);
    const idx = d?.lines.findIndex(x => x?.state === 'locked' && !!x.opening && x.opening.recipient.owner === this.party!.address.owner) ?? -1;
    if (idx < 0) throw new Error('в средствах нет открытой строки на нас');
    const left = d!.lines[idx]!.opening!.cap, need = lines.reduce((s, l) => s + l.cap, 0);
    if (need > left) throw new Error(`в средствах осталось ${left}, нужно ${need}`);
    const f = await this.party.fact(escrow, 'representative', 'spend', { moves: [{ escrow: deal, terms: hashId({ plan: p.plan, keys: p.keys } as unknown as Json) }] });
    if (!f.ok) throw new Error(`факт траты не принят: ${f.error}`);
    return this.party.spend({ escrow, line: idx }, { escrow: deal, plan: p.plan, keys: p.keys }, lines);
  }

  // ---------- тайное голосование (ADR 0100) ----------

  /** Внести свой паспорт в анонимный список сети: без этого голосовать нельзя. Повтор безвреден. */
  async enrollPassport(): Promise<void> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    if (this.party.wallet.anonymous) return;
    const c = this.credentialState();
    if (!c?.credential) throw new Error('паспорта нет');
    const r = await this.party.wallet.enroll({ credential: c.credential, disclosures: c.disclosures ?? [] });
    if (!r.ok) throw new Error(`паспорт не внесён в список сети: ${r.error}`);
  }
  /** Открыть голосование: вопрос, варианты, срок. Возвращает id — его рассылают голосующим. */
  async openBallot(o: { title: string; options: string[]; closeAt: number }): Promise<string> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const ballot = hashId({ ballot: crypto.randomUUID() } as unknown as Json);
    const r = await this.party.client.send('vote.open', { ballot, title: o.title, options: o.options, close_at: o.closeAt });
    if (!r.ok) throw new Error(`голосование не открыто: ${r.error}`);
    return ballot;
  }
  /** Проголосовать: голос от одноразового ключа с меткой паспорта — кто голосовал, не видно; второй раз нельзя. */
  async vote(ballot: string, choice: number) {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    await this.enrollPassport();
    return this.party.vote(ballot, choice);
  }
  /** Голосование: вопрос, варианты, голоса, закрыто ли (разовый запрос). */
  async ballot(ballot: string): Promise<{ title: string; options: string[]; tally: number[]; closed: boolean; close_at: number; voted: number } | null> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const u = new URL('/ballot', this.party.client.url); u.searchParams.set('id', ballot);
    return (await fetch(u)).json() as never;
  }
  /** Итог голосования — в момент срока, событием сети. */
  onBallotClosed(fn: (e: { ballot: string; title: string; options: string[]; tally: number[] }) => void): () => void {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    return this.party.client.on(e => { if (e.kind === 'ballot') fn(e as never); }) as unknown as () => void;
  }

  // ---------- доверие и свой список узлов ----------

  /** Доверенные аккредиторы человека: по их журналам агент сам проверяет паспорта узлов из своего списка. */
  /** Счёт человека в банке-эмитенте (spec 12 §Счёт у эмитента, ADR 0102): с него платим в момент сделки, на него выводим. */
  bankAccount(): IssuerRef | null { const p = Agent.paths(this.dir).bank; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as IssuerRef : null; }
  /** Платить со счёта в банке: чего не хватает в кошельке для оплаты сделки, банк выпускает в момент блокировки. */
  setBankAccount(bank: IssuerRef) {
    writeFileSync(Agent.paths(this.dir).bank, JSON.stringify(bank, null, 2) + '\n', { mode: 0o600 });
    if (this.party) payFromAccount(this.party, bank);
  }
  /** Пополнить кошелёк со счёта в банке вручную (обычно не нужно: при оплате недостающее выпускается само). */
  async fundFromBank(amount: number, currency: string): Promise<{ tx: string }> {
    const bank = this.bankAccount();
    if (!bank) throw new Error('счёт в банке не задан');
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const r = await fundFromAccount(this.party, bank, amount, currency);
    await this.party.wallet.waitBalance(currency, amount);
    return r;
  }
  /** Вывести деньги из кошелька на счёт в банке. */
  async cashOut(amount: number, currency: string): Promise<{ amount: number; currency: string }> {
    const bank = this.bankAccount();
    if (!bank) throw new Error('счёт в банке не задан');
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    return cashOut(this.party, bank, amount, currency);
  }
  accreditors(): Record<Did, string> { const p = Agent.paths(this.dir).trust; return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { accreditors: Record<Did, string> }).accreditors : {}; }
  addAccreditor(did: Did, url: string) { writeFileSync(Agent.paths(this.dir).trust, JSON.stringify({ accreditors: { ...this.accreditors(), [did]: url } }, null, 2) + '\n'); }

  private own: OwnNodes | null = null;
  /** Свой список узлов: магазины и доставка, найденные без индексатора. */
  get nodes(): OwnNodes { return this.own ??= new OwnNodes(Agent.paths(this.dir).own, this.keys, this.channel, () => this.accreditors()); }
  /** Живая картина доверия по аккредиторам человека: паспорта и их отзывы — по подписке. */
  trust() { return this.nodes.trustFeed(); }

  /** Сделки: котировки, соглашения, оплата через сеть. */
  get deals(): AgentDeals { return new AgentDeals(this.dir, this.keys, this.channel, this.party); }

  // ---------- человек — исполнитель (продаёт, сдаёт, оказывает услугу) ----------
  // Те же котировки и соглашения, что у узла организации (spec 04), — из шлюза человека: своего узла ему не нужно.

  /** Сделки, где человек — исполнитель: котировки по запросу и согласие на предложения по его правилам. */
  provided(behavior: DealBehavior<unknown> = {}): ProviderDeals { return new ProviderDeals(join(this.dir, 'provided'), this.keys, behavior, () => this.party); }
  /** Обработчики сообщений агента-исполнителя: свой журнал (его забирают индексаторы) и сделки. */
  handlers(behavior?: DealBehavior<unknown>): Record<string, MessageHandler> {
    return { [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env), ...(behavior ? this.provided(behavior).handlers() : {}) };
  }
  /** Опубликовать запись по схеме индексатора в свой журнал (индексатор заберёт её по подписке). */
  async publish(indexer: Did, schemaRef: string, type: string, body: Json, visibility: Visibility = 'public'): Promise<SignedRecord> {
    const s = this.schema(indexer, schemaRef);
    if (!s) throw new Error(`у индексатора нет схемы ${schemaRef}`);
    const errors = validateBySchema(s.body, type, body);
    if (errors.length) throw new Error(`запись не подходит под схему ${s.name}: ${errors.join('; ')}`);
    return this.log.append({ type, schema: s.id, body, visibility });
  }
  /**
   * Опубликовать запись для индексатора и узнать, принял ли он её: квитанция именно на эту запись (её номер — в принятых
   * или в отказах с причинами). Индексатор забирает запись по подписке на журнал или при регистрации — квитанция
   * приходит потоком indexer.watch в момент выдачи, без опроса.
   */
  async publishTo(indexer: Did, schemaRef: string, type: string, body: Json, o: { publicUrl: string; disclose: string[]; timeoutMs?: number }): Promise<{ record: SignedRecord; accepted: boolean; errors: string[] }> {
    const ix = this.indexer(indexer);
    type Verdict = { accepted: boolean; errors: string[] };
    const verdict = (r: Receipt, id: RecordId): Verdict | null => { const no = r.rejected.find(x => x.id === id); return r.accepted.includes(id) || no ? { accepted: !no, errors: no?.errors ?? [] } : null; };
    const seen: Receipt[] = [];
    let wanted: RecordId | null = null;
    let done: ((v: Verdict) => void) | null = null;
    const sub = subscribeStream(ix.url, this.keys, indexer, MT_INDEXER_WATCH, null, { onEvent: env => {
      if (env.type !== MT_INDEXER_RECEIPT || env.body === null) return;
      const v = verifyReceipt(env.body);
      if (!v.ok || v.receipt.indexer !== indexer || v.receipt.author !== this.did) return;
      if (!wanted) { seen.push(v.receipt); return; }
      const x = verdict(v.receipt, wanted); if (x && done) done(x);
    } });
    const watching = await sub.ready.then(() => true, () => false);      // ещё не зарегистрированы — квитанцию даст регистрация
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const record = await this.publish(indexer, schemaRef, type, body);
      wanted = recordId(record);
      const fromStream = new Promise<Verdict>((res, rej) => {
        done = res;
        for (const r of seen.splice(0)) { const x = verdict(r, wanted!); if (x) res(x); }
        timer = setTimeout(() => rej(new Error('индексатор не прислал квитанцию на запись')), o.timeoutMs ?? 30_000);   // разовый срок ожидания
      });
      fromStream.catch(() => {});
      const direct = verdict(await this.registerAt(indexer, o.publicUrl, o.disclose), wanted);
      return { record, ...(direct ?? (watching ? await fromStream : { accepted: false, errors: ['индексатор не принял запись'] })) };
    } finally { clearTimeout(timer); sub.close(); }
  }

  /**
   * Зарегистрироваться у индексатора как автор записей: адрес, по которому он заберёт журнал, и паспорт человека
   * с раскрытыми утверждениями (например, якорь сферы). Квитанция проверяется.
   */
  async registerAt(indexer: Did, publicUrl: string, disclose: string[]): Promise<Receipt> {
    const ix = this.indexer(indexer);
    const cred = this.credentialState();
    const body: Record<string, Json> = { url: publicUrl };
    if (cred?.credential && cred.disclosures) { body.credential = cred.credential as unknown as Json; body.disclosures = selectDisclosures(cred.disclosures, disclose) as unknown as Json; }
    const res = await request(this.channel(ix.url), this.keys, createEnvelope(this.keys, { to: indexer, type: MT_INDEXER_REGISTER, body, ttlMs: 60_000 }), MT_INDEXER_RECEIPT);
    const v = verifyReceipt(res.body);
    if (!v.ok || v.receipt.indexer !== indexer || v.receipt.author !== this.did) throw new Error(`квитанция не прошла проверку${v.ok ? '' : ': ' + v.errors.join('; ')}`);
    return v.receipt;
  }

  /** Подключиться к сети Accord. Справки о закрытии сделок сохраняются сами (для отзывов). */
  async connectChain(o: { url: string; chain: string }): Promise<Party> {
    if (this.party) return this.party;
    // сделки, принятые без связи с сетью, — ключи наших ролей и их условия: до снимка, чтобы чужой план не прошёл
    const p = await Party.open({ dir: join(this.dir, 'chain'), keys: this.keys, url: o.url, chain: o.chain, prepare: x => this.provided().bindAll(x) });
    this.party = p;
    const bank = this.bankAccount();
    if (bank) payFromAccount(p, bank);
    p.on(e => {
      if (e.kind === 'closed' && e.change.closure) this.saveClosure(e.change.closure as unknown as Closure);
      for (const fn of this.dealListeners.keys()) { try { fn(e); } catch { /* */ } }
    });
    // пропущенное — тем, кто переносит повтор
    for (const [fn, o] of this.dealListeners) if (o.replay) p.replay(fn);
    // средства по доверенности закрываются в момент отзыва доверенности — по событию сети; что отозвали, пока нас не было, — разовой проверкой
    p.client.on(e => { if (e.kind === 'document' && e.state === 'revoked') void this.closeOnRevoke(e.tag as string, e.by as Did); });
    await this.recoverRevoked();
    return p;
  }
  private dealListeners = new Map<DealListener, { replay: boolean }>();
  /**
   * События своих сделок в сети — переживают переподключение. replay — сразу и при каждом подключении получить снимок
   * открытых сделок (что произошло, пока агента не было на связи); обработчик должен переносить повтор.
   */
  onDeals(fn: DealListener, o: { replay?: boolean } = {}): () => void {
    this.dealListeners.set(fn, { replay: !!o.replay });
    if (o.replay) this.party?.replay(fn);
    return () => { this.dealListeners.delete(fn); };
  }
  /** Закрытый адрес для выплат и возвратов. */
  payTo(): ShieldedAddress { if (!this.party) throw new Error('агент не подключён к сети Accord'); return this.party.address; }
  /** Одноразовый ключ сделки по ссылке. */
  dealKey(ref: string): Did { if (!this.party) throw new Error('агент не подключён к сети Accord'); return this.party.dealKey(ref).did; }
  disconnectChain() { this.party?.close(); this.party = null; }
  /**
   * Вызвать встречу по ближнему каналу (ADR 0026) со своей стороны: так человек-исполнитель (продавец на доске
   * объявлений) получает подтверждение другой стороны для своего факта. with — роль, чьё подтверждение нужно;
   * about — что именно она подтверждает (хеш акта).
   */
  async meet(agreement: HashId, link: ProximityLink, opts: { with: string; role?: string; about?: string }): Promise<MeetingToken> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const offer = this.deals.agreement(agreement)?.offer ?? this.provided().deal(agreement)?.agreement.offer;
    if (!offer) throw new Error('нет такой сделки');
    const my = rolesOf(offer, this.did);
    const role = opts.role ?? (my.length === 1 ? my[0]! : undefined);
    if (!role || !my.includes(role)) throw new Error(`укажите роль: ${my.join(', ')}`);
    const peerKey = ((offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys ?? {})[opts.with];
    if (!peerKey) throw new Error(`в сделке нет ключа роли ${opts.with}`);
    const { token } = await requestMeeting(link, { key: this.party.keyFor(agreement), role, with: opts.with, escrow: agreement, peerKey, ...(opts.about !== undefined ? { about: opts.about } : {}) });
    return token;
  }
  /** Открытые сделки, по которым устройство человека готово подтвердить встречу по ближнему каналу (ADR 0026). */
  meetingDeals(): MeetingDeal[] {
    const p = this.party;
    if (!p) return [];
    return this.deals.agreements().flatMap(d => {
      const s = p.deal(d.id);
      const role = rolesOf(d.agreement.offer, this.did)[0];
      const peers = ((d.agreement.offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
      return s && !s.closed && role ? [{ escrow: d.id, role, key: p.keyFor(d.id), peers }] : [];
    });
  }
  /**
   * Ответить на вызов встречи по ближнему каналу (Bluetooth LE, NFC): найти сделку, проверить, что вызывает её сторона и
   * что она рядом, спросить человека (confirm) и подписать подтверждение на этот вызов. null — отказ.
   */
  answerMeeting(link: ProximityLink, confirm: (r: MeetingRequest) => boolean | Promise<boolean>): Promise<MeetingToken | null> {
    return answerMeeting(link, { deals: this.meetingDeals(), confirm });
  }
  /**
   * Завести зеркало своего журнала в хранилище (spec 13): журнал человека раздаёт хранилище, когда шлюз или
   * устройство не на связи. publicUrl — где хранилище заберёт журнал (адрес шлюза).
   */
  async useStorage(storage: Did, url: string, publicUrl: string): Promise<StorageReceipt> {
    const r = await askMirror(new HttpChannel(url), this.keys, storage, publicUrl);
    // продлевать до срока, пока агент работает (разовый триггер, не опрос)
    this.mirrorKeepers.get(storage)?.stop();
    this.mirrorKeepers.set(storage, keepMirror(new HttpChannel(url), this.keys, storage, publicUrl, r));
    const known = mirrorsOf(await this.log.list());
    if (!known.some(m => m.did === storage && m.url === url)) await this.log.append({ type: RT_STORAGE, body: { mirrors: [...known.filter(m => m.did !== storage), { did: storage, url }] } as unknown as Json });
    await this.syncClosed(storage, new HttpChannel(url));
    return r;
  }

  /** Зеркала, которым уходят запечатанные копии закрытых записей человека: адресаты прочтут их, пока шлюз выключен. spec 13 */
  private storageMirrors: { did: Did; channel: Requester }[] = [];
  private closedSync: { stop(): void } | null = null;
  private async syncClosed(storage: Did, channel: Requester) {
    this.storageMirrors = [...this.storageMirrors.filter(m => m.did !== storage), { did: storage, channel }];
    if (!this.closedSync) { const s = mirrorClosedRecords(this.log, this.keys, () => this.storageMirrors); this.closedSync = s; await s.ready; }
    else await sendSealedCopies(channel, this.keys, storage, await this.log.list());
  }
  /**
   * Прочитать журнал участника: у него самого и у его зеркал, берётся самая длинная проверенная цепочка. Так
   * магазин или канал с миллионом читателей не держит нагрузку сам, а выключенный узел не теряет витрину.
   */
  readLog(author: Did, where: { url?: string | null; mirrors?: { did: Did; url: string }[] }) {
    return fetchLogAny(this.keys, author, { ...(where.url ? { author: new HttpChannel(where.url) } : {}), mirrors: (where.mirrors ?? []).map(m => ({ did: m.did, channel: new HttpChannel(m.url) })) });
  }
  /** Закрыть все подписки агента: сеть, свой список узлов. */
  private mirrorKeepers = new Map<Did, { stop(): void }>();
  close() { this.disconnectChain(); this.own?.stop(); this.closedSync?.stop(); this.closedSync = null; for (const k of this.mirrorKeepers.values()) k.stop(); this.mirrorKeepers.clear(); }

  // ---------- отзывы и репутация ----------

  /** Круг доверия (spec 07 §Круг доверия): люди, которых выбрал сам человек. Хранится только у агента. */
  circle(): CircleMember[] { const p = Agent.paths(this.dir).circle; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as CircleMember[] : []; }
  addToCircle(m: CircleMember) { writeFileSync(Agent.paths(this.dir).circle, JSON.stringify([...this.circle().filter(x => x.did !== m.did), m], null, 2) + '\n', { mode: 0o600 }); }
  removeFromCircle(did: Did) { writeFileSync(Agent.paths(this.dir).circle, JSON.stringify(this.circle().filter(x => x.did !== did), null, 2) + '\n', { mode: 0o600 }); }
  /** Отметки «анонимный отзыв мой» из журналов круга, проверенные против самих отзывов: подпись отзыва → did. */
  private circleClaims(claims: { by: Did; body: unknown }[], reviews: Map<string, SignedRecord>): Record<string, Did> {
    const out: Record<string, Did> = {};
    for (const c of claims) { const r = reviews.get((c.body as { review?: string } | null)?.review ?? ''); if (r && verifyReviewClaim(c.body, c.by, r)) out[r.sig] = c.by; }
    return out;
  }
  private static claimsOf(by: Did, subject: Did, recs: SignedRecord[]) {
    return recs.filter(r => r.type === RT_REVIEW_CLAIM && (r.body as { subject?: unknown } | null)?.subject === subject).map(r => ({ by, body: r.body }));
  }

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
  /** anonymous — подписать одноразовым ключом своей роли, не своим did, и не писать в свой журнал (spec 07 §Анонимный отзыв). */
  /** person — приложить метку человека (spec 07 §Голос человека): нужен паспорт, внесённый в список сети. */
  /** tellCircle — анонимный отзыв отметить для круга доверия закрытой записью в своём журнале (по умолчанию да). */
  async review(input: { agreement: string; role: string; rating: number; text: string; anonymous?: boolean; person?: boolean; tellCircle?: boolean }): Promise<{ record: SignedRecord; sent: Did[] }> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const a = this.deals.agreement(input.agreement as HashId);
    if (!a) throw new Error('нет такой сделки');
    const cert = await this.party.closureCert(input.agreement);
    const subject = a.offer.roles[input.role];
    if (!subject) throw new Error(`в сделке нет роли ${input.role}`);
    const link = a.offer.quotes.find(q => q.issuer === subject && (q.terms as { deal_key?: unknown } | null)?.deal_key) ?? (a.offer.author === subject ? a.offer : null);
    if (!link) throw new Error('нечем связать сторону с ключом её роли');
    const mine = rolesOf(a.offer, this.did).filter(r => r !== input.role);
    if (!mine.length) throw new Error('мы не сторона этой сделки');
    const roleKey = this.party.keyFor(input.agreement);
    const author = { role: mine[0]!, key: roleKey };
    const person = input.person ? await this.party.wallet.personProof({ subject, agreement: input.agreement, role: input.role, by: author.role }) as unknown as Json : undefined;
    const extra = person ? { person } : {};
    const record = input.anonymous ? signAnonReview({ cert, role: input.role, subject, rating: input.rating, text: input.text, link, author, ...extra })
      : await writeReview(this.log, { cert, role: input.role, subject, rating: input.rating, text: input.text, link, author, ...extra });
    // анонимный отзыв индексатору присылает тот же одноразовый ключ: наш did индексатор не видит
    const sender = input.anonymous ? roleKey : this.keys;
    const sent: Did[] = [];
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), sender, ix.did, record); sent.push(ix.did); } catch { /* индексатор не принял */ } }
    // круг доверия узнаёт, что анонимный отзыв наш: закрытая запись только для них; остальные видят лишь заглушку
    const circle = this.circle().map(m => m.did);
    if (input.anonymous && input.tellCircle !== false && circle.length)
      await this.log.append({ type: RT_REVIEW_CLAIM, body: reviewClaim(record, roleKey, this.did) as unknown as Json, visibility: { to: circle } });
    return { record, sent };
  }

  // ---------- скрытый отзыв (spec 07 §Скрытый отзыв, ADR 0064) ----------

  /**
   * Билет скрытого отзыва по закрытой сделке о стороне role: лист в дереве этого участника в сети. Вносить при
   * закрытии сделки, а отзыв писать позже — тогда тот, о ком отзыв, не угадает автора по времени.
   */
  async ticket(agreement: string, role: string) {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const a = this.deals.agreement(agreement as HashId);
    if (!a) throw new Error('нет такой сделки');
    const subject = a.offer.roles[role];
    if (!subject) throw new Error(`в сделке нет роли ${role}`);
    const q = a.offer.quotes.find(x => x.issuer === subject && (x.terms as { deal_key?: unknown } | null)?.deal_key);
    // в сеть — только привязка ключа сделки: котировка называет нас
    const link = q ? dealKeyBinding(q) : null;
    if (!link) throw new Error('нет привязки ключа сделки той стороны (котировка с deal_key_proof)');
    const mine = rolesOf(a.offer, this.did).filter(r => r !== role);
    if (!mine.length) throw new Error('мы не сторона этой сделки');
    const r = await this.party.ticket(agreement, { role: mine[0]!, subjectRole: role, subject, link: link as unknown as Json });
    if (!r.ok) throw new Error(`билет не принят: ${r.error}`);
    return r;
  }

  /**
   * Скрытый отзыв: подписан свежим ключом, доказывает билет в дереве участника и не называет сделку — автора не знает
   * и тот, о ком отзыв. Индексатору его присылает тот же свежий ключ. minSet — сколько билетов должно быть в дереве.
   */
  async hiddenReview(input: { agreement: string; rating: number; text: string; minSet?: number }): Promise<{ record: SignedRecord; sent: Did[] }> {
    if (!this.party) throw new Error('агент не подключён к сети Accord');
    const key = generateKeyPair();
    const record = await this.party.hiddenReview(input.agreement, { rating: input.rating, text: input.text, key, ...(input.minSet !== undefined ? { minSet: input.minSet } : {}) });
    const sent: Did[] = [];
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), key, ix.did, record); sent.push(ix.did); } catch { /* индексатор не принял */ } }
    return { record, sent };
  }

  /** Проверенные скрытые отзывы: подпись записи → метка билета. */
  private static async hiddenNfs(recs: Iterable<SignedRecord>, trustedChains: TrustedChain[], into: Record<string, string>) {
    for (const r of recs) {
      if (r.type !== RT_REVIEW_HIDDEN || into[r.sig]) continue;
      const v = await verifyHiddenReview(r, trustedChains);
      if (v.ok) into[r.sig] = v.nf;
    }
  }

  /**
   * Следить за репутацией участника: подписка на отзывы у всех своих индексаторов; репутация пересчитывается в момент,
   * когда индексатор принял новый отзыв (не опросом). Вернёт функцию отписки.
   */
  watchReputation(subject: Did, trustedChains: TrustedChain[], onChange: (r: Reputation) => void): () => void {
    const all = new Map<string, SignedRecord>(), persons: Record<string, string> = {}, hidden: Record<string, string> = {}, circle = this.circle(), claims: { by: Did; body: unknown }[] = [];
    let chain = Promise.resolve(), told = false;
    const report = () => onChange(computeReputation(subject, [...all.values()], { trustedChains, persons, hidden, ...(circle.length ? { circle: { members: circle.map(m => m.did), claims: this.circleClaims(claims, all) } } : {}) }));
    const update = (recs: SignedRecord[]) => { chain = chain.then(async () => {
      let fresh = false;
      for (const r of recs) {
        if (all.has(r.sig)) continue;
        all.set(r.sig, r); fresh = true;
        const v = verifyReview(r, trustedChains);
        if (v.ok && v.body.person) { const t = trustedChains.find(c => c.chain === v.closure.chain); const p = t ? await verifyReviewPerson(v.body, t.validators) : null; if (p && 'nf' in p) persons[r.sig] = p.nf; }
      }
      await Agent.hiddenNfs(recs, trustedChains, hidden);
      // первый снимок сообщаем всегда (даже пустой), дальше — только когда пришло новое
      if (fresh || !told) { told = true; report(); }
    }).catch(() => {}); };
    const subs = this.indexers().map(ix => watchReviews(ix.url, this.keys, ix.did, subject, update));
    // журналы круга — подпиской: отметка пришла — пересчёт в тот же момент
    const logs = circle.map(m => subscribeLog(m.url, this.keys, m.did, { onRecords: recs => {
      const got = Agent.claimsOf(m.did, subject, recs);
      if (got.length) chain = chain.then(() => { claims.push(...got); if (told) report(); }).catch(() => {});
    } }));
    return () => { subs.forEach(s => s.close()); logs.forEach(s => s.close()); };
  }

  /** Репутация участника — считает сам агент по отзывам со всех индексаторов (дубли убираются). */
  async reputation(subject: Did, trustedChains: TrustedChain[]): Promise<Reputation> {
    const all = new Map<string, SignedRecord>();
    for (const ix of this.indexers()) { try { for (const r of await fetchReviews(this.channel(ix.url), this.keys, ix.did, subject)) all.set(r.sig, r); } catch { /* */ } }
    // метки человека проверяются по сети (доказательство и список участников): один человек — один голос
    const persons: Record<string, string> = {};
    for (const r of all.values()) {
      const v = verifyReview(r, trustedChains);
      if (!v.ok || !v.body.person) continue;
      const t = trustedChains.find(c => c.chain === v.closure.chain);
      const p = t ? await verifyReviewPerson(v.body, t.validators) : null;
      if (p && 'nf' in p) persons[r.sig] = p.nf;
    }
    // скрытые отзывы: доказательство билета проверяется по сети
    const hidden: Record<string, string> = {};
    await Agent.hiddenNfs(all.values(), trustedChains, hidden);
    // круг доверия: именные отзывы — по автору, анонимные — по отметкам из журналов круга (закрытые записи для нас)
    const circle = this.circle(), claims: { by: Did; body: unknown }[] = [];
    for (const m of circle) { try { claims.push(...Agent.claimsOf(m.did, subject, (await this.readLog(m.did, { url: m.url })).records)); } catch { /* не на связи и без зеркал */ } }
    return computeReputation(subject, [...all.values()], { trustedChains, persons, hidden, ...(circle.length ? { circle: { members: circle.map(m => m.did), claims: this.circleClaims(claims, all) } } : {}) });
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

  // ---------- пачка копий паспорта (spec 09 §Пачка копий паспорта, ADR 0065) ----------

  /** Копии паспорта: секрет одноразового ключа, копия, утверждения; used — кому уже показана (одна копия — один проверяющий). */
  credentialCopies(): { seed: string; credential: Credential; disclosures: Disclosure[]; used: Did | null }[] {
    const p = Agent.paths(this.dir).copies;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : [];
  }
  private saveCopies(c: ReturnType<Agent['credentialCopies']>) { writeFileSync(Agent.paths(this.dir).copies, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 }); }

  /**
   * Взять у верификатора n копий своего паспорта на новые одноразовые ключи. claims — какие утверждения перенести в
   * копии (по умолчанию все): чего нет в копии, того по ней не раскрыть.
   */
  async requestCredentialCopies(n = 5, claims?: string[]): Promise<number> {
    const cur = this.credentialState();
    if (!cur?.credential || !cur.disclosures) throw new Error('паспорта нет');
    const seeds = Array.from({ length: n }, () => crypto.getRandomValues(new Uint8Array(32)));
    const keys = seeds.map(s => keyPairFromSeed(s).did);
    const disclosures = claims ? selectDisclosures(cur.disclosures, claims) : cur.disclosures;
    const got = await requestCredentialCopies(this.channel(cur.verifier_url), this.keys, cur.verifier, { credential: cur.credential, disclosures, keys });
    this.saveCopies([...this.credentialCopies(), ...got.map((c, i) => ({ seed: b64u(seeds[i]!), credential: c.credential, disclosures: c.disclosures, used: null }))]);
    return got.length;
  }

  /**
   * Удостоверение человека на ключ его устройства (spec 14 §Мандаты от удостоверения человека, ADR 0069): по нему
   * устройство подписывает мандаты AP2. Просит владелец паспорта у верификатора, который паспорт выдал.
   */
  async requestUserCredential(device: Did): Promise<string> {
    const cur = this.credentialState();
    if (!cur?.credential) throw new Error('паспорта нет');
    return requestUserCredential(this.channel(cur.verifier_url), this.keys, cur.verifier, { credential: cur.credential, device }, Object.keys(this.accreditors()).length ? (await this.trust()).view : undefined);
  }

  /**
   * Предъявить паспорт проверяющему без связи с другими предъявлениями: своя копия на свой одноразовый ключ (тому же
   * проверяющему — та же копия). Конверт подписан ключом копии; did агента в нём нет. Копии кончились — ошибка.
   */
  presentCopy(to: Did, claims: string[]): CopyEnvelope {
    const all = this.credentialCopies(), now = Date.now();
    const live = (c: (typeof all)[number]) => Date.parse(c.credential.expires_at) > now;
    const i = all.findIndex(c => c.used === to && live(c));
    const j = i >= 0 ? i : all.findIndex(c => c.used === null && live(c));
    if (j < 0) throw new Error('копии паспорта кончились: requestCredentialCopies');
    const c = all[j]!;
    if (c.used !== to) { all[j] = { ...c, used: to }; this.saveCopies(all); }
    return createPresentation(keyPairFromSeed(fromB64u(c.seed)), { to, credential: c.credential, disclosures: selectDisclosures(c.disclosures, claims) });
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
    const k = this.searchKeys(indexer);
    const res = await request(this.channel(ix.url), k, createEnvelope(k, { to: indexer, type: MT_INDEXER_SEARCH, body: query as unknown as Json }), MT_INDEXER_RESULTS);
    const v = verifySearchResults(res.body, { indexer, query, schema: schema.body });
    if (!v.ok) return { indexer, query, total: 0, hits: [], errors: v.errors };
    this.saveEvidence(v.response, query);
    return { indexer, query, total: v.response.total, hits: v.hits.map(h => ({ ...h, indexer, schema })), errors: [], response: v.response, ...(v.forks.length ? { forks: v.forks } : {}) };
  }

  /**
   * Все страницы выдачи по курсору (spec 03 §Порядок выдачи): следующая запрашивается строго после последней строки
   * прежней, курсор входит в подписанный запрос. Каждый стык проверяется; подписанный ответ каждой страницы сохраняется
   * как доказательство — строку, выброшенную на стыке, можно доказать.
   */
  async searchAllPages(indexer: Did, query: SearchQuery, schema: IndexerSchema, maxPages = 20): Promise<SearchOutcome> {
    const out: SearchOutcome = { indexer, query, total: 0, hits: [], errors: [] };
    let q: SearchQuery | null = query, prevQ: SearchQuery | null = null;
    for (let i = 0; i < maxPages && q; i++) {
      const page = await this.search(indexer, q, schema);
      if (prevQ && out.response && page.response) page.errors.push(...seamErrors(prevQ, out.response, q, page.response));
      if (page.response) out.response = page.response;
      out.total = page.total; out.hits.push(...page.hits); out.errors.push(...page.errors);
      if (page.forks?.length) out.forks = [...(out.forks ?? []), ...page.forks.filter(f => !out.forks?.some(x => x.author === f.author))];
      if (page.errors.length || !page.response) break;
      prevQ = q;
      q = nextPageQuery(q, page.response);
    }
    return out;
  }

  /** Поиск по шаблону в своём списке узлов и у всех добавленных индексаторов, где есть такая схема. Совпадающие записи объединяются. */
  async searchEverywhere(t: QueryTemplate): Promise<{ outcomes: SearchOutcome[]; hits: Hit[]; forks?: ForkProof[] }> {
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
    const keyed = new Map<Hit, SortValue[]>();
    for (const o of outcomes) for (const h of o.hits) { const k = `${h.id} ${h.variants.join(',')}`; if (!seen.has(k)) { seen.set(k, h); keyed.set(h, hitSortKey(h.schema.body, o.query, h.record, h.variants, h.distance_m)); } }
    // развилка, доказанная хоть одним индексатором, — записям автора не верим ни у кого; доказательство — тем, кто ещё его выдаёт
    const forks = new Map<Did, ForkProof>();
    for (const o of outcomes) for (const f of o.forks ?? []) forks.set(f.author, f);
    for (const o of outcomes) for (const a of new Set(o.hits.map(h => h.author))) {
      const f = forks.get(a), ix = o.own ? null : this.indexers().find(x => x.did === o.indexer);
      if (f && ix) void reportFork(this.channel(ix.url), this.keys, ix.did, f).catch(() => {});
    }
    const hits = [...seen.values()].filter(h => !forks.has(h.author));
    // свой порядок — общий для всех источников: тот же ключ, что проверялся у каждого индексатора
    if (t.sort) { const o0 = outcomes[0]!.query; hits.sort((a, b) => compareHits(o0, { ...a, key: keyed.get(a)! }, { ...b, key: keyed.get(b)! })); }
    return { outcomes, hits, ...(forks.size ? { forks: [...forks.values()] } : {}) };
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

/** Обработчик событий своих сделок в сети. */
export type DealListener = Parameters<Party['on']>[0];
/** Доверенность с тем, что нужно представителю: адрес доверителя для выплат и одноразовые ключи владельца для покупок за него. */
export interface PowerKit { power: HeldDocument; pay_to: ShieldedAddress; holders: Did[] }
