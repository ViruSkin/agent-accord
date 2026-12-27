// Пример: индексатор новостей (ADR 0020) — схемы news и стандартная схема откликов ядра, плюс свои правила поверх них:
//   — отклик только о записи, которая есть у этого индексатора, и с верным автором той записи;
//   — ответ — только на комментарий о той же записи;
//   — комментарии: лимит в час на человека (по якорю, а не по аккаунту);
//   — реакция и проверка: одна от человека на запись, сколько бы аккаунтов у него ни было (свою можно заменить);
//   — реакции — из словаря индексатора;
//   — человек без паспорта организации — очевидец: сообщает факты (с местом и хотя бы одним доказательством, не больше
//     witness_facts_per_hour новых в час на якорь) и переводы; материалы и карточки источника — у организаций;
//   — свидетельство съёмки в факте (captures) должно проверяться: подпись устройства, паспорт устройства от
//     аккредитованного верификатора; снимок — среди evidence. Поддельное не принимается ни от кого;
//   — залог очевидца по выбору (bond/v0): с залогом лимит фактов выше; на факт жалуются индексатору, спор решает
//     арбитр — неправ очевидец, залог у индексатора, его факты под этим залогом больше не показываются.
// Чему верить и что показывать, решает агент человека; индексатор только не пускает мусор и накрутку.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESPONSES_SCHEMA, RT_COMMENT, RT_REACTION, RT_CHECK, parseCaptureToken, verifyCapture, recordId, type SchemaBody, type RecordId, type Did, type Json } from 'accord-core';
import { Indexer, type IndexerConfig, type IndexerPolicy, type Participant, type StoredCopy } from '../../src/index.ts';
import { anchorOf, FACT, STORY, SOURCE, type Fact, type NewsRules } from '../../../accord-agent/examples/news/profile.ts';
import type { Party } from '../../../accord-chain/src/index.ts';
import type { MessageHandler } from 'accord-core';
import { BondDesk } from '../bond/bond-desk.ts';

export interface NewsFile { name: string; rules: NewsRules }
const HOUR = 3_600_000;

export const newsSchemas = (): SchemaBody[] => [JSON.parse(readFileSync(new URL('./schema.json', import.meta.url), 'utf8')) as SchemaBody, RESPONSES_SCHEMA];

/** Создать индексатор новостей: обе схемы. Паспорт нужен всем — и источникам, и тем, кто откликается. */
export const initNewsIndexer = (dir: string, config: Partial<IndexerConfig>) =>
  Indexer.init(dir, newsSchemas(), { require_credential: ['person', 'organization'], required_claims: [], ...config });

export class NewsDesk {
  /** Залоги очевидцев — если в правилах есть witness_bond и индексатор подключён к сети. */
  readonly bonds: BondDesk | null = null;
  constructor(readonly ix: Indexer, readonly rules: NewsRules, o: { party?: Party; chains?: Did[] } = {}) {
    const wb = rules.witness_bond;
    if (wb && o.party) this.bonds = new BondDesk(ix, o.party, { deposit: wb.deposit, term_ms: wb.term_ms, arbiter_fee_max: wb.arbiter_fee_max }, {
      chains: o.chains ?? [], name: 'news-bond', rules: wb as unknown as Json,
      what: w => (w as { witness?: unknown } | null)?.witness === true ? null : 'what: { witness: true }',
      bondOf: about => { const c = this.find(about as RecordId); return c?.record.type === FACT ? (c.record.body as unknown as Fact).bond ?? null : null; },
    });
  }
  handlers(): Record<string, MessageHandler> { return this.bonds?.handlers() ?? {}; }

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
  /**
   * Реакции и проверки, которые прошли admit, но копия ещё не записана (между admit и записью в ingest — граница
   * await). Без них две реакции одного человека с двух аккаунтов, принятые одновременно, обе прошли бы проверку
   * «одна от человека». Проверка и резерв — в одном синхронном шаге; снимает резерв settle (spec 03 §Правила приёма).
   */
  private pending = new Map<RecordId, { did: Did; anchor: string; type: string; about: RecordId }>();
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
  private async witness(p: Participant, r: { type: string; body: unknown }): Promise<string[]> {
    if (r.type === STORY || r.type === SOURCE) return ['материалы и карточку источника публикуют организации; человек сообщает факты как очевидец'];
    if (r.type !== FACT) return [];
    const f = r.body as Fact;
    const anchor = anchorOf(p.claims, p.did);
    if (anchor.startsWith('did:')) return ['очевидцу нужен якорь человека (anchor_news)'];
    if (!f.zone || !f.evidence?.length) return ['очевидец сообщает факт с местом (zone) и хотя бы одним доказательством (evidence)'];
    const isNew = !this.ix.current(p.did).some(c => c.record.type === FACT && (c.record.body as unknown as Fact).code === f.code);
    if (!isNew || f.status === 'withdrawn') return [];
    let limit = this.rules.witness_facts_per_hour;
    if (f.bond) {
      if (!this.bonds || !(await this.bonds.wait(f.bond, p.did))) return ['залог очевидца не найден: нет действующей сделки залога с этим индексатором'];
      limit = this.rules.witness_bond!.facts_per_hour;
    }
    if (this.recentWitness(anchor) >= limit) return [`не больше ${limit} новых фактов в час от очевидца${f.bond ? ' с залогом' : ''}`];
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
      // факты под залогом, который очевидец потерял по решению арбитра, не показываются
      visible: (_p, c) => !(c.record.type === FACT && (c.record.body as unknown as Fact).bond && this.bonds?.isForfeited((c.record.body as unknown as Fact).bond!)),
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
        if (this.responses(r.type, b.about).some(x => x.p.did !== p.did && anchorOf(x.p.claims, x.p.did) === anchor)
          || [...this.pending.values()].some(x => x.did !== p.did && x.anchor === anchor && x.type === r.type && x.about === b.about)) return ['у этого человека уже есть такой отклик на эту запись с другого аккаунта'];
        this.pending.set(recordId(r), { did: p.did, anchor, type: r.type, about: b.about });
        return [];
      },
      settle: r => { this.pending.delete(recordId(r)); },
    };
  }
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { startServer } = await import('../../src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, file: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' } } });
  if (!o.data) { console.error('нужен --data <папка индексатора> [--file news.json]'); process.exit(2); }
  const f = JSON.parse(readFileSync(o.file ?? new URL('./news.json', import.meta.url).pathname, 'utf8')) as NewsFile;
  const ix = await Indexer.open(o.data);
  // залог очевидцев — только с сетью: --chain <did>=<url> --chain-id <имя>
  let party: Party | undefined, chains: Did[] = [];
  if (o.chain?.includes('=') && o['chain-id']) {
    const { Party: P } = await import('../../../accord-chain/src/index.ts');
    party = await P.open({ dir: join(o.data, 'chain'), keys: ix.keys, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
    chains = [o.chain.slice(0, o.chain.indexOf('=')) as Did];
  }
  const desk = new NewsDesk(ix, f.rules, { ...(party ? { party } : {}), chains });
  ix.usePolicy(desk.policy());
  const s = await startServer(ix, Number(o.port ?? 7370), o.host ?? '127.0.0.1', { extra: desk.handlers() });
  console.log(`${f.name} (${ix.did}) слушает http://${s.hostname}:${s.port}`);
}
