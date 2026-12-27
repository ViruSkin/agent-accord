// Правила приёма записей (spec 03 §Правила приёма, ADR 0054) — общий механизм против спама и мусора для любого
// индексатора: правила публичны (запись accord.admission в журнале индексатора), индексатор принимает по ним, автор и его
// агент видят их заранее. Цена спама — люди, а не аккаунты: лимиты считаются по якорю человека, не по did.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CredentialKind, Json, SignedRecord, MessageHandler, Did } from 'accord-core';
import { replyTo, recordId } from 'accord-core';
import type { Indexer, IndexerPolicy, Participant, StoredCopy } from './indexer.ts';

export const RT_ADMISSION = 'accord.admission';
export const MT_INDEXER_ADMISSION = 'indexer.admission';
export const MT_INDEXER_ADMISSION_RULES = 'indexer.admission_rules';
export interface Money { amount: number; currency: string }

/** Правила приёма одного типа записей. Все лимиты — на человека (якорь), сколько бы аккаунтов у него ни было. */
export interface AdmissionRules {
  type: string;
  /** Чьи паспорта принимаются. */
  who?: CredentialKind[];
  /** Сфера якоря человека: утверждение anchor_<сфера> (ADR 0012); организация — по регистрационному номеру. */
  anchor?: string;
  /** Поле, по которому запись обновляется (одна и та же запись — не новая). */
  key?: string;
  /** Действующих записей на человека. */
  active?: number;
  /** Новых записей в час на человека. */
  per_hour?: number;
  /** Поле: у человека одна действующая запись с таким значением (одна вещь — одно объявление, одна реакция на запись). */
  unique?: string;
  /** Залог за запись (bond/v0): id сделки — в поле field; без заблокированного залога запись не принимается и не видна. */
  bond?: { field: string; deposit: Money };
}

/** Что знает только сфера: действует ли запись, снимает ли она прежнюю; как проверить залог. */
export interface AdmissionHooks {
  live?(r: SignedRecord): boolean;
  closing?(r: SignedRecord): boolean;
  bonds?: { wait(id: string, author: Did): Promise<boolean>; ok(id: string, author: Did): boolean };
}

/** Якорь человека: сколько бы аккаунтов у человека ни было — один якорь. null — якоря нет. */
export function anchorOf(p: Participant, sphere: string): string | null {
  const a = p.claims[`anchor_${sphere}`];
  if (typeof a === 'string' && a) return a;
  if (p.credential?.kind === 'organization') return `org:${String(p.claims.registration_number ?? p.did)}`;
  return null;
}

const field = (r: SignedRecord, f: string) => (r.body as Record<string, Json> | null)?.[f];

/** Политика индексатора по правилам приёма. */
export function admissionPolicy(ix: Indexer, rules: AdmissionRules[], hooks: AdmissionHooks = {}): IndexerPolicy {
  const byType = new Map(rules.map(r => [r.type, r]));
  const logOf = (type: string) => join(ix.dir, `admitted-${type.replace(/[^a-z0-9._-]/gi, '_')}.jsonl`);
  const live = (rule: AdmissionRules, c: StoredCopy) => (hooks.live?.(c.record) ?? true)
    && (!rule.bond || !!hooks.bonds?.ok(String(field(c.record, rule.bond.field) ?? ''), c.record.author));
  const recent = (type: string, anchor: string) => {
    if (!existsSync(logOf(type))) return 0;
    const since = Date.now() - 3_600_000;
    return readFileSync(logOf(type), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x) as { anchor: string; at: number }).filter(x => x.anchor === anchor && x.at > since).length;
  };
  // Места под лимит, занятые записями, которые уже прошли проверку, но копия ещё не записана (между admit и записью
  // в ingest есть await). Без них параллельные приёмы с разных аккаунтов одного человека обходили лимит. Проверка
  // лимитов и резерв — в одном синхронном шаге (после всех await в admit); снимает резерв settle.
  const pending = new Map<string, { anchor: string; author: Did; copy: StoredCopy }>();
  return {
    settle: r => { pending.delete(recordId(r)); },
    admit: async (p, r) => {
      const rule = byType.get(r.type);
      if (!rule) return [];
      if (hooks.closing?.(r)) return [];                                           // снять запись можно всегда
      if (rule.who && !(p.credential && rule.who.includes(p.credential.kind))) return [`принимаются записи только с паспортом: ${rule.who.join(', ')}`];
      const anchor = rule.anchor ? anchorOf(p, rule.anchor) : p.did;
      if (!anchor) return [`нужен паспорт человека с якорем anchor_${rule.anchor} или паспорт организации`];
      if (rule.bond) {
        const id = String(field(r, rule.bond.field) ?? '');
        if (!id || !hooks.bonds || !(await hooks.bonds.wait(id, p.did))) return [`нет залога ${rule.bond.deposit.amount} ${rule.bond.deposit.currency} (bond/v0) по сделке с индексатором`];
      }
      // ниже до return — без await: проверка лимитов и резерв места атомарны
      const k = rule.key ? field(r, rule.key) : undefined;
      const same = (c: StoredCopy) => c.record.author === p.did && rule.key !== undefined && field(c.record, rule.key) === k;
      const isNew = !ix.current(p.did).some(c => c.record.type === r.type && same(c));
      // действующие записи этого человека со всех его аккаунтов, кроме прежней версии этой же записи
      const mine: StoredCopy[] = [];
      for (const q of ix.participants()) {
        if ((rule.anchor ? anchorOf(q, rule.anchor) : q.did) !== anchor) continue;
        for (const c of ix.current(q.did)) if (c.record.type === r.type && !same(c) && live(rule, c)) mine.push(c);
      }
      for (const x of pending.values()) if (x.anchor === anchor && x.copy.record.type === r.type && !same(x.copy) && !mine.some(c => c.id === x.copy.id)) mine.push(x.copy);
      const myId = recordId(r);
      if (isNew && rule.active !== undefined && mine.length >= rule.active) return [`не больше ${rule.active} действующих записей ${r.type} на человека`];
      if (isNew && rule.per_hour !== undefined && recent(r.type, anchor) >= rule.per_hour) return [`не больше ${rule.per_hour} новых записей ${r.type} в час на человека`];
      if (rule.unique) { const v = field(r, rule.unique); if (v !== undefined && mine.some(c => field(c.record, rule.unique!) === v)) return [`у этого человека уже есть действующая запись с тем же ${rule.unique}`]; }
      if (isNew) appendFileSync(logOf(r.type), JSON.stringify({ anchor, at: Date.now() }) + '\n');
      pending.set(myId, { anchor, author: p.did, copy: { record: r, id: myId, schema: r.schema as StoredCopy['schema'], key: k === undefined ? null : String(k) } });
      return [];
    },
    visible: (_p, c) => { const rule = byType.get(c.record.type); return !rule || live(rule, c); },
  };
}

/** Опубликовать правила в журнале индексатора (если изменились) и принимать по ним. */
export async function useAdmission(ix: Indexer, rules: AdmissionRules[], hooks: AdmissionHooks = {}): Promise<void> {
  const now = await publishedAdmission(ix);
  if (JSON.stringify(now) !== JSON.stringify(rules)) await ix.log.append({ type: RT_ADMISSION, body: { rules } as unknown as Json });
  ix.usePolicy(admissionPolicy(ix, rules, hooks));
}
/** Действующие правила — последняя запись accord.admission в журнале индексатора. */
export async function publishedAdmission(ix: Indexer): Promise<AdmissionRules[] | null> {
  const last = (await ix.log.list()).filter(r => r.type === RT_ADMISSION).at(-1);
  return last ? (last.body as unknown as { rules: AdmissionRules[] }).rules : null;
}
/** Правила по запросу: автор видит их до публикации. */
export const admissionHandlers = (ix: Indexer): Record<string, MessageHandler> => ({
  [MT_INDEXER_ADMISSION]: async env => replyTo(ix.keys, env, { type: MT_INDEXER_ADMISSION_RULES, body: { rules: (await publishedAdmission(ix)) as unknown as Json } }),
});
