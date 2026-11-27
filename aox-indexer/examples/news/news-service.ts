// Пример: индексатор новостей (ADR 0020) — схемы news и стандартная схема откликов ядра, плюс свои правила поверх них:
//   — отклик только о записи, которая есть у этого индексатора, и с верным автором той записи;
//   — ответ — только на комментарий о той же записи;
//   — комментарии: лимит в час на человека (по якорю, а не по аккаунту);
//   — реакция и проверка: одна от человека на запись, сколько бы аккаунтов у него ни было (свою можно заменить);
//   — реакции — из словаря индексатора.
// Чему верить и что показывать, решает агент человека; индексатор только не пускает мусор и накрутку.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESPONSES_SCHEMA, RT_COMMENT, RT_REACTION, RT_CHECK, type SchemaBody, type RecordId, type Did } from 'aox-core';
import { Indexer, type IndexerConfig, type IndexerPolicy, type Participant, type StoredCopy } from '../../src/index.ts';
import { anchorOf, type NewsRules } from '../../../aox-agent/examples/news/profile.ts';

export interface NewsFile { name: string; rules: NewsRules }
const HOUR = 3_600_000;

export const newsSchemas = (): SchemaBody[] => [JSON.parse(readFileSync(new URL('./schema.json', import.meta.url), 'utf8')) as SchemaBody, RESPONSES_SCHEMA];

/** Создать индексатор новостей: обе схемы. Паспорт нужен всем — и источникам, и тем, кто откликается. */
export const initNewsIndexer = (dir: string, config: Partial<IndexerConfig>) =>
  Indexer.init(dir, newsSchemas(), { require_credential: ['person', 'organization'], required_claims: [], ...config });

export class NewsDesk {
  constructor(readonly ix: Indexer, readonly rules: NewsRules) {}

  private find(id: RecordId): StoredCopy | null {
    for (const p of this.ix.participants()) { const c = this.ix.copies(p.did).find(x => x.id === id); if (c) return c; }
    return null;
  }
  /** Действующие отклики этого типа о записи — со всех аккаунтов. */
  private responses(type: string, about: RecordId): { p: Participant; c: StoredCopy }[] {
    const out: { p: Participant; c: StoredCopy }[] = [];
    for (const p of this.ix.participants()) for (const c of this.ix.current(p.did)) if (c.record.type === type && (c.record.body as { about?: string }).about === about) out.push({ p, c });
    return out;
  }
  private admittedFile() { return join(this.ix.dir, 'news-comments.jsonl'); }
  private recentComments(anchor: string): number {
    if (!existsSync(this.admittedFile())) return 0;
    const since = Date.now() - HOUR;
    return readFileSync(this.admittedFile(), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x) as { anchor: string; at: number }).filter(x => x.anchor === anchor && x.at > since).length;
  }

  policy(): IndexerPolicy {
    return {
      admit: (p, r) => {
        if (![RT_COMMENT, RT_REACTION, RT_CHECK].includes(r.type)) return [];
        const b = r.body as { about: RecordId; about_author: Did; parent?: RecordId; value?: string };
        const target = this.find(b.about);
        if (!target) return ['отклик о записи, которой у этого индексатора нет'];
        if (target.record.author !== b.about_author) return ['about_author — не автор этой записи'];
        if ([RT_COMMENT, RT_REACTION, RT_CHECK].includes(target.record.type) && r.type !== RT_COMMENT) return ['реакция и проверка — о записи, а не об отклике'];
        const anchor = anchorOf(p.claims, p.did);
        if (anchor.startsWith('did:')) return ['нужен якорь человека (anchor_news) или паспорт организации с регистрационным номером'];
        if (r.type === RT_COMMENT) {
          if (b.parent) { const par = this.find(b.parent); if (!par || par.record.type !== RT_COMMENT || (par.record.body as { about?: string }).about !== b.about) return ['ответ — только на комментарий о той же записи']; }
          if (this.recentComments(anchor) >= this.rules.comments_per_hour) return [`не больше ${this.rules.comments_per_hour} комментариев в час на человека`];
          appendFileSync(this.admittedFile(), JSON.stringify({ anchor, at: Date.now() }) + '\n');
          return [];
        }
        if (r.type === RT_REACTION && !this.rules.reactions.includes(String(b.value))) return [`реакции: ${this.rules.reactions.join(', ')}`];
        // одна реакция (проверка) на запись от человека: своя же — заменить можно, с другого аккаунта — нет
        if (this.responses(r.type, b.about).some(x => x.p.did !== p.did && anchorOf(x.p.claims, x.p.did) === anchor)) return ['у этого человека уже есть такой отклик на эту запись с другого аккаунта'];
        return [];
      },
    };
  }
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { startServer } = await import('../../src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, file: { type: 'string' } } });
  if (!o.data) { console.error('нужен --data <папка индексатора> [--file news.json]'); process.exit(2); }
  const f = JSON.parse(readFileSync(o.file ?? new URL('./news.json', import.meta.url).pathname, 'utf8')) as NewsFile;
  const ix = await Indexer.open(o.data);
  ix.usePolicy(new NewsDesk(ix, f.rules).policy());
  const s = await startServer(ix, Number(o.port ?? 7370), o.host ?? '127.0.0.1');
  console.log(`${f.name} (${ix.did}) слушает http://${s.hostname}:${s.port}`);
}
