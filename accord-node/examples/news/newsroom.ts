// Пример: источник новостей на узле организации (ADR 0020) — редакция, пресс-служба, городская служба. Факты и материалы —
// записи журнала узла по схеме news индексатора. Правка — новая запись с тем же code (старая остаётся в журнале и видна),
// отзыв — запись со статусом withdrawn и причиной. Подписчики получают всё сразу: индексатор и агенты подписаны на журнал.
// Источник видит отклики о своих записях (подписка на запрос у индексатора) и отвечает от своего имени; партнёрам
// отдаёт записи заранее под эмбарго.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  RESPONSES_SCHEMA_NAME, RT_COMMENT, RT_REACTION, RT_CHECK, MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, subscribeStream, verifyQueryMatch,
  createEnvelope, request, replyTo, seal, unseal, isSealed, fetchLog, verifyRecord, recordId, HttpChannel, AccordError,
  type Did, type Json, type RecordId, type SignedRecord, type SearchQuery, type MessageHandler, type StreamSubscription, type Sealed,
} from 'accord-core';
import type { Node } from '../../src/index.ts';
import { SCHEMA, FACT, STORY, SOURCE, TRANSLATION, type Fact, type Story, type SourceCard, type Translation } from '../../../accord-agent/examples/news/profile.ts';
import type { MediaService } from '../media/media-service.ts';

type Partner = { did: Did; url: string };
type Scheduled = { at: string; kind: 'fact' | 'story'; body: Fact | Story; partners?: Partner[] };

/** Эмбарго: источник заранее отдаёт партнёру запись, запечатанную для него, со сроком; в срок — запись в журнале и весть партнёрам. */
export const MT_NEWS_EMBARGO = 'news.embargo';
export const MT_NEWS_EMBARGO_LIFTED = 'news.embargo.lifted';
export const MT_NEWS_ACK = 'news.ack';
/** Что лежит у партнёра до срока. */
export interface Embargoed { from: Did; code: string; kind: 'fact' | 'story'; at: string; body: Fact | Story; got_at: string }
/** Отклик о записи источника — как его видит сам источник. */
export interface ResponseSeen { id: RecordId; type: string; author: Did; claims: Record<string, Json>; body: Record<string, Json>; at: string }

/** Что раскрывает редакция индексатору: организация, название и номер (по номеру — одна редакция, сколько бы узлов ни было). */
export const NEWSROOM_DISCLOSE = ['organization', 'legal_name', 'registration_number'];

export class Newsroom {
  /** shop — продажа платных материалов: та же покупка навсегда, что у цифровых сервисов (ADR 0017). */
  constructor(readonly node: Node, readonly indexer: Did, readonly shop?: MediaService) {}

  private async latest(type: string, code: string): Promise<SignedRecord | null> {
    return (await this.node.log.list()).filter(r => r.type === type && (r.body as { code?: string }).code === code).at(-1) ?? null;
  }
  /** Карточка источника (одна, code 'card'): с неё начинается журнал, по ней источник находят. */
  card(c: Omit<SourceCard, 'code'>) { return this.put(SOURCE, { code: 'card', ...c }); }

  private async put(type: string, body: Fact | Story | SourceCard | Translation) { return this.node.publish(this.indexer, SCHEMA, type, body as never); }

  /** Сообщить факт. happened_at по умолчанию — сейчас. */
  report(f: Omit<Fact, 'status' | 'happened_at'> & { happened_at?: string }) {
    return this.put(FACT, { ...f, happened_at: f.happened_at ?? new Date().toISOString(), status: 'published' } as Fact);
  }
  /** Материал: подача фактов (репортаж, разбор, мнение) со ссылками на них. */
  publishStory(s: Omit<Story, 'status'>) { return this.put(STORY, { ...s, status: 'published' }); }

  /**
   * Платный материал: в журнал — вступление и цена, полный текст продаёт источник. Купивший получает именной доступ
   * навсегда; текст — по свежему коду владения (пересланный чужой код не сработает).
   */
  publishPaid(s: Omit<Story, 'status' | 'price'> & { price: { amount: number; currency: string }; full: string }) {
    if (!this.shop) throw new Error('у источника нет продажи материалов');
    const { full, ...story } = s;
    this.shop.data.items = [...this.shop.data.items.filter(i => i.code !== s.code), { code: s.code, title: s.title, kind: 'article', price: s.price, rental_hours: null, in_subscription: true, content: full }];
    return this.put(STORY, { ...story, status: 'published' });
  }

  /** Перевод записи (своей или чужой): переводчик подписывает свой текст. */
  translate(t: Translation) { return this.put(TRANSLATION, t); }

  // ---------- отложенная публикация: разовый триггер ровно в срок ----------
  private sPath() { return join(this.node.dir, 'news-scheduled.json'); }
  private scheduled(): Scheduled[] { return existsSync(this.sPath()) ? JSON.parse(readFileSync(this.sPath(), 'utf8')) as Scheduled[] : []; }
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private published = new Set<(r: SignedRecord) => void>();
  /** Узнать, что отложенная запись вышла. */
  onPublished(fn: (r: SignedRecord) => void): () => void { this.published.add(fn); return () => this.published.delete(fn); }
  /** Опубликовать не раньше at: запись ложится в журнал в этот момент, не раньше (до срока её нет нигде). */
  schedule(at: string, kind: 'fact' | 'story', body: Omit<Fact, 'status'> | Omit<Story, 'status'>, partners: Partner[] = []) {
    const s: Scheduled = { at, kind, body: { ...body, status: 'published' } as Fact | Story, ...(partners.length ? { partners } : {}) };
    writeFileSync(this.sPath(), JSON.stringify([...this.scheduled(), s], null, 2));
    this.arm(s);
  }
  /** После запуска узла: снова поставить триггеры (просроченные — выйдут сразу). */
  resume() { for (const s of this.scheduled()) this.arm(s); }
  stop() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); for (const w of this.watches) w.close(); this.watches = []; }
  private arm(s: Scheduled) {
    const MAX = 2 ** 31 - 1, left = Date.parse(s.at) - Date.now();
    const t = setTimeout(() => { this.timers.delete(t); if (left > MAX) this.arm(s); else void this.fire(s); }, Math.max(0, Math.min(left, MAX)));
    this.timers.add(t);
  }
  private async fire(s: Scheduled) {
    const rest = this.scheduled().filter(x => !(x.at === s.at && x.body.code === s.body.code));
    writeFileSync(this.sPath(), JSON.stringify(rest, null, 2));
    const r = await this.put(s.kind === 'fact' ? FACT : STORY, s.kind === 'fact' ? { ...(s.body as Fact), happened_at: (s.body as Fact).happened_at ?? new Date().toISOString() } : s.body);
    for (const fn of this.published) { try { fn(r); } catch { /* */ } }
    for (const p of s.partners ?? []) {
      try { await request(new HttpChannel(p.url), this.node.keys, createEnvelope(this.node.keys, { to: p.did, type: MT_NEWS_EMBARGO_LIFTED, body: { record: r } as unknown as Json }), MT_NEWS_ACK); }
      catch (e) { console.error(`партнёр ${p.did} не получил весть о выходе: ${(e as Error).message}`); }
    }
  }

  // ---------- эмбарго: партнёры получают запись заранее ----------
  /**
   * Отложенная публикация, но партнёры (другие редакции, переводчики) получают запись сейчас — запечатанной каждому
   * отдельно и подписанной источником: успеют подготовить перевод или свой материал. В срок запись выходит в журнале,
   * и каждому партнёру приходит весть с самой подписанной записью — он публикует подготовленное в ту же секунду.
   * Эмбарго — договорённость: кому отдано, источник знает точно, копия у партнёра подписана и запечатана только для него.
   */
  async embargo(at: string, kind: 'fact' | 'story', body: Omit<Fact, 'status'> | Omit<Story, 'status'>, partners: Partner[]) {
    const out: { partner: Did; ok: boolean; error?: string }[] = [];
    const full = { ...body, status: 'published' } as Fact | Story;
    for (const p of partners) {
      try {
        await fetchLog(new HttpChannel(p.url), this.node.keys, p.did);          // журнал партнёра: подписи — и его ключи шифрования
        const sealed = await seal({ code: body.code, kind, at, body: full } as unknown as Json, [p.did]);
        await request(new HttpChannel(p.url), this.node.keys, createEnvelope(this.node.keys, { to: p.did, type: MT_NEWS_EMBARGO, body: { sealed } as unknown as Json }), MT_NEWS_ACK);
        out.push({ partner: p.did, ok: true });
      } catch (e) { out.push({ partner: p.did, ok: false, error: (e as Error).message }); }
    }
    this.schedule(at, kind, body, partners.filter(p => out.find(x => x.partner === p.did)?.ok));
    return out;
  }

  private ePath() { return join(this.node.dir, 'news-embargoed.json'); }
  private pPath() { return join(this.node.dir, 'news-prepared.json'); }
  /** Что лежит у нас под эмбарго других источников. */
  embargoed(): Embargoed[] { return existsSync(this.ePath()) ? JSON.parse(readFileSync(this.ePath(), 'utf8')) as Embargoed[] : []; }
  private prepared(): { from: Did; code: string; t: Omit<Translation, 'of'> }[] { return existsSync(this.pPath()) ? JSON.parse(readFileSync(this.pPath(), 'utf8')) : []; }
  private embargoListeners = new Set<(e: Embargoed) => void>();
  onEmbargo(fn: (e: Embargoed) => void): () => void { this.embargoListeners.add(fn); return () => this.embargoListeners.delete(fn); }
  private liftedListeners = new Set<(x: { from: Did; code: string; record: SignedRecord; published: SignedRecord[] }) => void>();
  /** Источник опубликовал запись под эмбарго; published — что мы выпустили следом (подготовленные переводы). */
  onLifted(fn: (x: { from: Did; code: string; record: SignedRecord; published: SignedRecord[] }) => void): () => void { this.liftedListeners.add(fn); return () => this.liftedListeners.delete(fn); }
  /** Подготовить перевод записи под эмбарго: выйдет сам, как только источник опубликует оригинал (по его вести, не по таймеру). */
  prepareTranslation(from: Did, code: string, t: Omit<Translation, 'of'>) {
    if (!this.embargoed().some(e => e.from === from && e.code === code)) throw new Error('такой записи под эмбарго у нас нет');
    writeFileSync(this.pPath(), JSON.stringify([...this.prepared(), { from, code, t }], null, 2));
  }

  /** Сообщения партнёру: запись под эмбарго и весть о выходе. Подключаются к серверу узла рядом с остальными. */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_NEWS_EMBARGO]: async env => {
        const s = (env.body as { sealed?: unknown } | null)?.sealed;
        if (!isSealed(s)) throw new AccordError('bad_request', 'sealed: запечатанная запись');
        const x = await unseal(s as Sealed, this.node.keys) as unknown as { code: string; kind: 'fact' | 'story'; at: string; body: Fact | Story };
        if (typeof x?.code !== 'string' || x.body?.code !== x.code || Number.isNaN(Date.parse(x.at))) throw new AccordError('bad_request', 'запись под эмбарго: { code, kind, at, body }');
        const e: Embargoed = { from: env.from, code: x.code, kind: x.kind, at: x.at, body: x.body, got_at: new Date().toISOString() };
        writeFileSync(this.ePath(), JSON.stringify([...this.embargoed().filter(y => !(y.from === e.from && y.code === e.code)), e], null, 2));
        for (const fn of this.embargoListeners) { try { fn(e); } catch { /* */ } }
        return replyTo(this.node.keys, env, { type: MT_NEWS_ACK, body: { ok: true } });
      },
      [MT_NEWS_EMBARGO_LIFTED]: async env => {
        const r = (env.body as { record?: SignedRecord } | null)?.record;
        const v = verifyRecord(r);
        if (!v.ok || r!.author !== env.from) throw new AccordError('bad_request', 'весть о выходе: подписанная запись самого источника');
        const code = (r!.body as { code?: string }).code;
        const e = this.embargoed().find(y => y.from === env.from && y.code === code);
        if (!e) return replyTo(this.node.keys, env, { type: MT_NEWS_ACK, body: { ok: true } });
        writeFileSync(this.ePath(), JSON.stringify(this.embargoed().filter(y => y !== e && !(y.from === e.from && y.code === e.code)), null, 2));
        const mine = this.prepared().filter(p => p.from === env.from && p.code === code);
        writeFileSync(this.pPath(), JSON.stringify(this.prepared().filter(p => !mine.includes(p) && !(p.from === env.from && p.code === code)), null, 2));
        const published: SignedRecord[] = [];
        for (const p of mine) published.push(await this.translate({ ...p.t, of: recordId(r!) }));
        for (const fn of this.liftedListeners) { try { fn({ from: env.from, code: code!, record: r!, published }); } catch { /* */ } }
        return replyTo(this.node.keys, env, { type: MT_NEWS_ACK, body: { ok: true } });
      },
    };
  }

  // ---------- отклики о своих записях ----------
  private watches: StreamSubscription[] = [];
  private rPath() { return join(this.node.dir, 'news-responses.jsonl'); }
  /** Отклики о записях источника, которые уже пришли (хранит сам источник — показать у себя на сайте, ответить). */
  responses(about?: RecordId): ResponseSeen[] {
    if (!existsSync(this.rPath())) return [];
    const all = readFileSync(this.rPath(), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x) as ResponseSeen);
    return about ? all.filter(x => x.body.about === about) : all;
  }
  /**
   * Подписка на отклики о своих записях у индексатора: комментарии, реакции, проверки приходят в момент приёма.
   * Каждый отклик источник проверяет сам (подпись, что подходит под запрос) и складывает к себе.
   */
  async watchResponses(fn?: (r: ResponseSeen) => void): Promise<void> {
    const ix = this.node.indexer(this.indexer);
    const schema = this.node.schema(this.indexer, RESPONSES_SCHEMA_NAME);
    const ready: Promise<void>[] = [];
    for (const type of [RT_COMMENT, RT_REACTION, RT_CHECK]) {
      const query: SearchQuery = { v: 0, schema: schema.id, type, filters: [{ path: 'about_author', op: 'eq', value: this.node.keys.did }] };
      const sub = subscribeStream(ix.url, this.node.keys, this.indexer, MT_INDEXER_QUERY_WATCH, query as unknown as Json, { onEvent: env => {
        if (env.type !== MT_INDEXER_QUERY_MATCH) return;
        const v = verifyQueryMatch(env.body, { query, schema: schema.body });
        if (!v.ok || this.responses().some(x => x.id === v.hit.id)) return;
        const seen: ResponseSeen = { id: v.hit.id, type, author: v.hit.author, claims: v.hit.claims, body: v.hit.record.body as Record<string, Json>, at: v.hit.record.created_at };
        writeFileSync(this.rPath(), JSON.stringify(seen) + '\n', { flag: 'a' });
        if (fn) { try { fn(seen); } catch { /* */ } }
      } });
      this.watches.push(sub);
      ready.push(sub.ready);
    }
    await Promise.all(ready);
  }
  /** Ответ редакции на комментарий о её записи — обычный комментарий от имени источника (агент покажет «от источника»). */
  reply(to: ResponseSeen, text: string) {
    if (to.type !== RT_COMMENT || to.body.about_author !== this.node.keys.did) throw new Error('отвечать — на комментарий о своей записи');
    return this.node.publish(this.indexer, RESPONSES_SCHEMA_NAME, RT_COMMENT, { about: to.body.about, about_author: this.node.keys.did, text, parent: to.id } as unknown as Json);
  }

  /** Исправить: новая версия с пометкой, что изменено. */
  async correct(type: typeof FACT | typeof STORY, code: string, patch: Partial<Fact & Story>, note: string) {
    const last = await this.latest(type, code);
    if (!last) throw new Error(`нет записи ${code}`);
    return this.put(type, { ...(last.body as unknown as Fact & Story), ...patch, status: 'published', note });
  }
  /** Отозвать: запись остаётся в истории, но помечена отозванной с причиной. */
  async withdraw(type: typeof FACT | typeof STORY, code: string, reason: string) {
    const last = await this.latest(type, code);
    if (!last) throw new Error(`нет записи ${code}`);
    return this.put(type, { ...(last.body as unknown as Fact & Story), status: 'withdrawn', note: reason });
  }
}
