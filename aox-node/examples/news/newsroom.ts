// Пример: источник новостей на узле организации (ADR 0020) — редакция, пресс-служба, городская служба. Факты и материалы —
// записи журнала узла по схеме news индексатора. Правка — новая запись с тем же code (старая остаётся в журнале и видна),
// отзыв — запись со статусом withdrawn и причиной. Подписчики получают всё сразу: индексатор и агенты подписаны на журнал.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did, RecordId, SignedRecord } from 'aox-core';
import type { Node } from '../../src/index.ts';
import { SCHEMA, FACT, STORY, SOURCE, TRANSLATION, type Fact, type Story, type SourceCard, type Translation } from '../../../aox-agent/examples/news/profile.ts';
import type { MediaService } from '../media/media-service.ts';

type Scheduled = { at: string; kind: 'fact' | 'story'; body: Fact | Story };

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
  schedule(at: string, kind: 'fact' | 'story', body: Omit<Fact, 'status'> | Omit<Story, 'status'>) {
    const s: Scheduled = { at, kind, body: { ...body, status: 'published' } as Fact | Story };
    writeFileSync(this.sPath(), JSON.stringify([...this.scheduled(), s], null, 2));
    this.arm(s);
  }
  /** После запуска узла: снова поставить триггеры (просроченные — выйдут сразу). */
  resume() { for (const s of this.scheduled()) this.arm(s); }
  stop() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); }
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
