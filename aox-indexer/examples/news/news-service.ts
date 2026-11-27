// Пример: индексатор новостей (ADR 0020) — схемы news и стандартная схема откликов ядра, плюс свои правила поверх них:
//   — отклик только о записи, которая есть у этого индексатора, и с верным автором той записи;
//   — ответ — только на комментарий о той же записи;
//   — комментарии: лимит в час на человека (по якорю, а не по аккаунту);
//   — реакция и проверка: одна от человека на запись, сколько бы аккаунтов у него ни было (свою можно заменить);
//   — реакции — из словаря индексатора;
//   — человек без паспорта организации — очевидец: сообщает факты (с местом и хотя бы одним доказательством, не больше
//     witness_facts_per_hour новых в час на якорь) и переводы; материалы и карточки источника — у организаций;
//   — свидетельство съёмки в факте (captures) должно проверяться: подпись устройства, паспорт устройства от
//     аккредитованного верификатора; снимок — среди evidence. Поддельное не принимается ни от кого.
// Чему верить и что показывать, решает агент человека; индексатор только не пускает мусор и накрутку.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESPONSES_SCHEMA, RT_COMMENT, RT_REACTION, RT_CHECK, parseCaptureToken, verifyCapture, type SchemaBody, type RecordId, type Did } from 'aox-core';
import { Indexer, type IndexerConfig, type IndexerPolicy, type Participant, type StoredCopy } from '../../src/index.ts';
import { anchorOf, FACT, STORY, SOURCE, type Fact, type NewsRules } from '../../../aox-agent/examples/news/profile.ts';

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

  private witnessFile() { return join(this.ix.dir, 'news-witness.jsonl'); }
  private recentWitness(anchor: string): number {
    if (!existsSync(this.witnessFile())) return 0;
    const since = Date.now() - HOUR;
    return readFileSync(this.witnessFile(), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x) as { anchor: string; at: number }).filter(x => x.anchor === anchor && x.at > since).length;
  }
  /** Очевидец: человек сообщает факт с места. */
  private witness(p: Participant, r: { type: string; body: unknown }): string[] {
    if (r.type === STORY || r.type === SOURCE) return ['материалы и карточку источника публикуют организации; человек сообщает факты как очевидец'];
    if (r.type !== FACT) return [];
    const f = r.body as Fact;
    const anchor = anchorOf(p.claims, p.did);
    if (anchor.startsWith('did:')) return ['очевидцу нужен якорь человека (anchor_news)'];
    if (!f.zone || !f.evidence?.length) return ['очевидец сообщает факт с местом (zone) и хотя бы одним доказательством (evidence)'];
    const isNew = !this.ix.current(p.did).some(c => c.record.type === FACT && (c.record.body as unknown as Fact).code === f.code);
    if (!isNew || f.status === 'withdrawn') return [];
    if (this.recentWitness(anchor) >= this.rules.witness_facts_per_hour) return [`не больше ${this.rules.witness_facts_per_hour} новых фактов в час от очевидца`];
    appendFileSync(this.witnessFile(), JSON.stringify({ anchor, at: Date.now() }) + '\n');
    return [];
  }

  /** Свидетельства съёмки факта: каждое проверяется, снятый файл — среди доказательств. */
  private async captures(r: { type: string; body: unknown }): Promise<string[]> {
    if (r.type !== FACT) return [];
    const f = r.body as Fact;
    if (!f.captures?.length) return [];
    const view = await this.ix.trustView();
    for (const t of f.captures) {
      const c = parseCaptureToken(t);
      if (!c) return ['captures: не свидетельство съёмки'];
      const v = verifyCapture(c, view);
      if (!v.ok) return [`свидетельство съёмки не проверяется: ${v.errors.join('; ')}`];
      if (!(f.evidence ?? []).includes(c.hash)) return ['снимок из свидетельства съёмки должен быть среди evidence'];
    }
    return [];
  }

  policy(): IndexerPolicy {
    return {
      admit: async (p, r) => {
        const bad = await this.captures(r);
        if (bad.length) return bad;
        if (p.credential?.kind === 'person' && ![RT_COMMENT, RT_REACTION, RT_CHECK].includes(r.type)) return this.witness(p, r);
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
