// Пример: источник новостей на узле организации (ADR 0020) — редакция, пресс-служба, городская служба. Факты и материалы —
// записи журнала узла по схеме news индексатора. Правка — новая запись с тем же code (старая остаётся в журнале и видна),
// отзыв — запись со статусом withdrawn и причиной. Подписчики получают всё сразу: индексатор и агенты подписаны на журнал.
import type { Did, SignedRecord } from 'aox-core';
import type { Node } from '../../src/index.ts';
import { SCHEMA, FACT, STORY, SOURCE, type Fact, type Story, type SourceCard } from '../../../aox-agent/examples/news/profile.ts';

/** Что раскрывает редакция индексатору: организация, название и номер (по номеру — одна редакция, сколько бы узлов ни было). */
export const NEWSROOM_DISCLOSE = ['organization', 'legal_name', 'registration_number'];

export class Newsroom {
  constructor(readonly node: Node, readonly indexer: Did) {}

  private async latest(type: string, code: string): Promise<SignedRecord | null> {
    return (await this.node.log.list()).filter(r => r.type === type && (r.body as { code?: string }).code === code).at(-1) ?? null;
  }
  /** Карточка источника (одна, code 'card'): с неё начинается журнал, по ней источник находят. */
  card(c: Omit<SourceCard, 'code'>) { return this.put(SOURCE, { code: 'card', ...c }); }

  private async put(type: string, body: Fact | Story | SourceCard) { return this.node.publish(this.indexer, SCHEMA, type, body as never); }

  /** Сообщить факт. happened_at по умолчанию — сейчас. */
  report(f: Omit<Fact, 'status' | 'happened_at'> & { happened_at?: string }) {
    return this.put(FACT, { ...f, happened_at: f.happened_at ?? new Date().toISOString(), status: 'published' } as Fact);
  }
  /** Материал: подача фактов (репортаж, разбор, мнение) со ссылками на них. */
  publishStory(s: Omit<Story, 'status'>) { return this.put(STORY, { ...s, status: 'published' }); }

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
