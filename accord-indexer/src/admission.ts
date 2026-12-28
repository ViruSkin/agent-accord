// Record admission rules (spec 03 §Admission rules, ADR 0054) — a general mechanism against spam and junk for any
// indexer: the rules are public (an accord.admission record in the indexer's journal), the indexer admits by them, and the author and their
// agent see them in advance. The cost of spam is people, not accounts: limits are counted by a person's anchor, not by did.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CredentialKind, Json, SignedRecord, MessageHandler, Did } from 'accord-core';
import { replyTo, recordId } from 'accord-core';
import type { Indexer, IndexerPolicy, Participant, StoredCopy } from './indexer.ts';

export const RT_ADMISSION = 'accord.admission';
export const MT_INDEXER_ADMISSION = 'indexer.admission';
export const MT_INDEXER_ADMISSION_RULES = 'indexer.admission_rules';
export interface Money { amount: number; currency: string }

/** Admission rules for one record type. All limits are per person (anchor), however many accounts they have. */
export interface AdmissionRules {
  type: string;
  /** Whose passports are accepted. */
  who?: CredentialKind[];
  /** Sphere of the person's anchor: the claim anchor_<sphere> (ADR 0012); an organization — by registration number. */
  anchor?: string;
  /** The field by which a record is updated (the same record is not a new one). */
  key?: string;
  /** Active records per person. */
  active?: number;
  /** New records per hour per person. */
  per_hour?: number;
  /** Field: a person has one active record with this value (one item — one listing, one reaction per record). */
  unique?: string;
  /** Bond for a record (bond/v0): the deal id is in the field named by field; without a locked bond the record is neither accepted nor visible. */
  bond?: { field: string; deposit: Money };
}

/** What only the sphere knows: whether a record is active, whether it withdraws the previous one; how to check the bond. */
export interface AdmissionHooks {
  live?(r: SignedRecord): boolean;
  closing?(r: SignedRecord): boolean;
  bonds?: { wait(id: string, author: Did): Promise<boolean>; ok(id: string, author: Did): boolean };
}

/** A person's anchor: however many accounts a person has, there is one anchor. null — no anchor. */
export function anchorOf(p: Participant, sphere: string): string | null {
  const a = p.claims[`anchor_${sphere}`];
  if (typeof a === 'string' && a) return a;
  if (p.credential?.kind === 'organization') return `org:${String(p.claims.registration_number ?? p.did)}`;
  return null;
}

const field = (r: SignedRecord, f: string) => (r.body as Record<string, Json> | null)?.[f];

/** Indexer policy based on admission rules. */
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
  // Places under the limit taken by records that have already passed the check but whose copy is not written yet (there is an await between
  // admit and the write in ingest). Without them, parallel admissions from different accounts of one person bypassed the limit. Checking
  // the limits and reserving are one synchronous step (after every await in admit); settle releases the reservation.
  const pending = new Map<string, { anchor: string; author: Did; copy: StoredCopy }>();
  return {
    settle: r => { pending.delete(recordId(r)); },
    admit: async (p, r) => {
      const rule = byType.get(r.type);
      if (!rule) return [];
      if (hooks.closing?.(r)) return [];                                           // a record can always be withdrawn
      if (rule.who && !(p.credential && rule.who.includes(p.credential.kind))) return [`records are accepted only with a passport: ${rule.who.join(', ')}`];
      const anchor = rule.anchor ? anchorOf(p, rule.anchor) : p.did;
      if (!anchor) return [`a person passport with the anchor anchor_${rule.anchor} or an organization passport is required`];
      if (rule.bond) {
        const id = String(field(r, rule.bond.field) ?? '');
        if (!id || !hooks.bonds || !(await hooks.bonds.wait(id, p.did))) return [`no bond of ${rule.bond.deposit.amount} ${rule.bond.deposit.currency} (bond/v0) under a deal with the indexer`];
      }
      // from here to return there is no await: checking the limits and reserving a place are atomic
      const k = rule.key ? field(r, rule.key) : undefined;
      const same = (c: StoredCopy) => c.record.author === p.did && rule.key !== undefined && field(c.record, rule.key) === k;
      const isNew = !ix.current(p.did).some(c => c.record.type === r.type && same(c));
      // this person's active records from all their accounts, except the previous version of this same record
      const mine: StoredCopy[] = [];
      for (const q of ix.participants()) {
        if ((rule.anchor ? anchorOf(q, rule.anchor) : q.did) !== anchor) continue;
        for (const c of ix.current(q.did)) if (c.record.type === r.type && !same(c) && live(rule, c)) mine.push(c);
      }
      for (const x of pending.values()) if (x.anchor === anchor && x.copy.record.type === r.type && !same(x.copy) && !mine.some(c => c.id === x.copy.id)) mine.push(x.copy);
      const myId = recordId(r);
      if (isNew && rule.active !== undefined && mine.length >= rule.active) return [`at most ${rule.active} active ${r.type} records per person`];
      if (isNew && rule.per_hour !== undefined && recent(r.type, anchor) >= rule.per_hour) return [`at most ${rule.per_hour} new ${r.type} records per hour per person`];
      if (rule.unique) { const v = field(r, rule.unique); if (v !== undefined && mine.some(c => field(c.record, rule.unique!) === v)) return [`this person already has an active record with the same ${rule.unique}`]; }
      if (isNew) appendFileSync(logOf(r.type), JSON.stringify({ anchor, at: Date.now() }) + '\n');
      pending.set(myId, { anchor, author: p.did, copy: { record: r, id: myId, schema: r.schema as StoredCopy['schema'], key: k === undefined ? null : String(k) } });
      return [];
    },
    visible: (_p, c) => { const rule = byType.get(c.record.type); return !rule || live(rule, c); },
  };
}

/** Publish the rules in the indexer's journal (if they changed) and admit by them. */
export async function useAdmission(ix: Indexer, rules: AdmissionRules[], hooks: AdmissionHooks = {}): Promise<void> {
  const now = await publishedAdmission(ix);
  if (JSON.stringify(now) !== JSON.stringify(rules)) await ix.log.append({ type: RT_ADMISSION, body: { rules } as unknown as Json });
  ix.usePolicy(admissionPolicy(ix, rules, hooks));
}
/** The rules in force — the latest accord.admission record in the indexer's journal. */
export async function publishedAdmission(ix: Indexer): Promise<AdmissionRules[] | null> {
  const last = (await ix.log.list()).filter(r => r.type === RT_ADMISSION).at(-1);
  return last ? (last.body as unknown as { rules: AdmissionRules[] }).rules : null;
}
/** The rules on request: the author sees them before publishing. */
export const admissionHandlers = (ix: Indexer): Record<string, MessageHandler> => ({
  [MT_INDEXER_ADMISSION]: async env => replyTo(ix.keys, env, { type: MT_INDEXER_ADMISSION_RULES, body: { rules: (await publishedAdmission(ix)) as unknown as Json } }),
});
