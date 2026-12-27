// Отклик: запись участника о чужой записи. spec: 02 §Отклик; ADR 0020
// Комментарий (и ответ на комментарий — дерево обсуждения), реакция, проверка с доказательствами — один механизм для любых
// записей: новости, объявления, посты, карточки. Отклик лежит в журнале того, кто его написал; удалить его никто другой
// не может. Что показывать — решают индексатор (по своим правилам), источник (у себя) и агент человека (по его вкусу).
import type { SchemaBody } from './schema.ts';
import type { Did } from './identity.ts';
import type { RecordId } from './record.ts';

export const RESPONSES_SCHEMA_NAME = 'accord.responses';
export const RT_COMMENT = 'response.comment';
export const RT_REACTION = 'response.reaction';
export const RT_CHECK = 'response.check';
export const RESPONSE_TYPES = [RT_COMMENT, RT_REACTION, RT_CHECK] as const;
/** Вывод проверки: подтверждено, оспорено, вводит в заблуждение (верно, но без контекста), проверить нельзя. */
export const CHECK_VERDICTS = ['confirmed', 'disputed', 'misleading', 'unverifiable'] as const;
export type CheckVerdict = typeof CHECK_VERDICTS[number];

/** Общее у всех откликов: о какой записи и чья она. */
interface About { about: RecordId; about_author: Did }
/** parent — ответ на другой комментарий (тот же about). */
export interface CommentBody extends About { text: string; parent?: RecordId }
/** Реакция одна на запись от автора: новая заменяет прежнюю (ключ — about). value задаёт индексатор или сфера. */
export interface ReactionBody extends About { value: string }
/** Проверка одна на запись от автора: новая заменяет прежнюю. evidence — записи (sha256:…) и ссылки, на которых вывод основан. */
export interface CheckBody extends About { verdict: CheckVerdict; text: string; evidence: string[] }

const about = {
  about: { type: 'ref', required: true, filter: true, description: 'запись, о которой отклик' },
  about_author: { type: 'did', required: true, filter: true, description: 'автор той записи' },
} as const;

/**
 * Стандартная схема откликов. Индексатор публикует её рядом со своими схемами — и отклики о записях его сферы
 * ищутся тем же поиском (filter about = id записи). Ограничения (лимиты, кто может откликаться) — правила индексатора.
 */
export const RESPONSES_SCHEMA: SchemaBody = {
  v: 0, name: RESPONSES_SCHEMA_NAME, version: '0.1',
  description: 'Отклики о чужих записях: комментарии и ответы, реакции, проверки с доказательствами (ADR 0020).',
  record_types: {
    [RT_COMMENT]: { description: 'Комментарий; parent — ответ на другой комментарий', fields: {
      ...about,
      text: { type: 'text', required: true, search: true, min: 1, max: 4000 },
      parent: { type: 'ref', filter: true },
    } },
    [RT_REACTION]: { description: 'Реакция: одна на запись от автора, новая заменяет прежнюю', key: 'about', fields: {
      ...about,
      value: { type: 'string', required: true, filter: true, min: 1, max: 40 },
    } },
    [RT_CHECK]: { description: 'Проверка: вывод и доказательства; одна на запись от автора', key: 'about', fields: {
      ...about,
      verdict: { type: 'enum', values: [...CHECK_VERDICTS], required: true, filter: true },
      text: { type: 'text', required: true, search: true, min: 1, max: 4000 },
      evidence: { type: 'array', required: true, min: 1, max: 20, items: { type: 'string', min: 1, max: 500 } },
    } },
  },
} as unknown as SchemaBody;
