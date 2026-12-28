// Example: a news indexer (ADR 0020) — the news schemas and the core's standard response schema, plus its own rules on top:
//   — a response only to a record this indexer has, and with the correct author of that record;
//   — a reply only to a comment about the same record;
//   — comments: an hourly limit per person (by anchor, not by account);
//   — reaction and check: one per person per record, however many accounts they have (their own can be replaced);
//   — reactions come from the indexer's vocabulary;
//   — a person without an organization passport is an eyewitness: they report facts (with a place and at least one piece of evidence, at most
//     witness_facts_per_hour new ones per hour per anchor) and translations; stories and source profiles are for organizations;
//   — a capture proof in a fact (captures) must verify: the device's signature, a device passport from
//     an accredited verifier; the photo is among the evidence. A forged one is accepted from no one;
//   — an optional witness bond (bond/v0): with a bond the fact limit is higher; complaints about a fact go to the indexer, an arbiter
//     decides the dispute — if the eyewitness is at fault, the indexer keeps the bond and their facts under it are no longer shown.
// What to believe and what to show is decided by the person's agent; the indexer only keeps out junk and vote stuffing.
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

/** Create a news indexer with both schemas. Everyone needs a passport — both sources and those who respond. */
export const initNewsIndexer = (dir: string, config: Partial<IndexerConfig>) =>
  Indexer.init(dir, newsSchemas(), { require_credential: ['person', 'organization'], required_claims: [], ...config });

export class NewsDesk {
  /** Witness bonds — if the rules have witness_bond and the indexer is connected to a network. */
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
  /** Active responses of this type to a record — from all accounts. */
  private responses(type: string, about: RecordId): { p: Participant; c: StoredCopy }[] {
    const out: { p: Participant; c: StoredCopy }[] = [];
    for (const p of this.ix.participants()) for (const c of this.ix.current(p.did)) if (c.record.type === type && (c.record.body as { about?: string }).about === about) out.push({ p, c });
    return out;
  }
  /**
   * Reactions and checks that have passed admit but whose copy is not written yet (there is an await boundary between admit and the write in
   * ingest). Without them, two reactions by one person from two accounts, accepted at the same time, would both pass the
   * 'one per person' check. Check and reservation are one synchronous step; settle releases the reservation (spec 03 §Admission rules).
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
  /** Eyewitness: a person reports a fact from the scene. */
  private async witness(p: Participant, r: { type: string; body: unknown }): Promise<string[]> {
    if (r.type === STORY || r.type === SOURCE) return ['stories and source profiles are published by organizations; a person reports facts as an eyewitness'];
    if (r.type !== FACT) return [];
    const f = r.body as Fact;
    const anchor = anchorOf(p.claims, p.did);
    if (anchor.startsWith('did:')) return ['an eyewitness needs a person anchor (anchor_news)'];
    if (!f.zone || !f.evidence?.length) return ['an eyewitness reports a fact with a place (zone) and at least one piece of evidence (evidence)'];
    const isNew = !this.ix.current(p.did).some(c => c.record.type === FACT && (c.record.body as unknown as Fact).code === f.code);
    if (!isNew || f.status === 'withdrawn') return [];
    let limit = this.rules.witness_facts_per_hour;
    if (f.bond) {
      if (!this.bonds || !(await this.bonds.wait(f.bond, p.did))) return ['witness bond not found: there is no active bond deal with this indexer'];
      limit = this.rules.witness_bond!.facts_per_hour;
    }
    if (this.recentWitness(anchor) >= limit) return [`at most ${limit} new facts per hour from an eyewitness${f.bond ? ' with a bond' : ''}`];
    appendFileSync(this.witnessFile(), JSON.stringify({ anchor, at: Date.now() }) + '\n');
    return [];
  }

  /** A fact's capture proofs: each one is verified, and the captured file is among the evidence. */
  private async captures(r: { type: string; body: unknown }): Promise<string[]> {
    if (r.type !== FACT) return [];
    const f = r.body as Fact;
    if (!f.captures?.length) return [];
    const view = await this.ix.trustView();
    for (const t of f.captures) {
      const c = parseCaptureToken(t);
      if (!c) return ['captures: not a capture proof'];
      const v = verifyCapture(c, view);
      if (!v.ok) return [`the capture proof does not verify: ${v.errors.join('; ')}`];
      if (!(f.evidence ?? []).includes(c.hash)) return ['the photo from the capture proof must be among the evidence'];
    }
    return [];
  }

  policy(): IndexerPolicy {
    return {
      // facts under a bond the eyewitness lost by an arbiter's ruling are not shown
      visible: (_p, c) => !(c.record.type === FACT && (c.record.body as unknown as Fact).bond && this.bonds?.isForfeited((c.record.body as unknown as Fact).bond!)),
      admit: async (p, r) => {
        const bad = await this.captures(r);
        if (bad.length) return bad;
        if (p.credential?.kind === 'person' && ![RT_COMMENT, RT_REACTION, RT_CHECK].includes(r.type)) return this.witness(p, r);
        if (![RT_COMMENT, RT_REACTION, RT_CHECK].includes(r.type)) return [];
        const b = r.body as { about: RecordId; about_author: Did; parent?: RecordId; value?: string };
        const target = this.find(b.about);
        if (!target) return ['response to a record this indexer does not have'];
        if (target.record.author !== b.about_author) return ['about_author — not the author of this record'];
        if ([RT_COMMENT, RT_REACTION, RT_CHECK].includes(target.record.type) && r.type !== RT_COMMENT) return ['a reaction or check is about a record, not about a response'];
        const anchor = anchorOf(p.claims, p.did);
        if (anchor.startsWith('did:')) return ['a person anchor (anchor_news) or an organization passport with a registration number is required'];
        if (r.type === RT_COMMENT) {
          if (b.parent) { const par = this.find(b.parent); if (!par || par.record.type !== RT_COMMENT || (par.record.body as { about?: string }).about !== b.about) return ['a reply is allowed only to a comment about the same record']; }
          if (this.recentComments(anchor) >= this.rules.comments_per_hour) return [`at most ${this.rules.comments_per_hour} comments per hour per person`];
          appendFileSync(this.admittedFile(), JSON.stringify({ anchor, at: Date.now() }) + '\n');
          return [];
        }
        if (r.type === RT_REACTION && !this.rules.reactions.includes(String(b.value))) return [`reactions: ${this.rules.reactions.join(', ')}`];
        // one reaction (check) per record per person: replacing your own is allowed, from another account is not
        if (this.responses(r.type, b.about).some(x => x.p.did !== p.did && anchorOf(x.p.claims, x.p.did) === anchor)
          || [...this.pending.values()].some(x => x.did !== p.did && x.anchor === anchor && x.type === r.type && x.about === b.about)) return ['this person already has such a response to this record from another account'];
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
  if (!o.data) { console.error('required: --data <indexer folder> [--file news.json]'); process.exit(2); }
  const f = JSON.parse(readFileSync(o.file ?? new URL('./news.json', import.meta.url).pathname, 'utf8')) as NewsFile;
  const ix = await Indexer.open(o.data);
  // witness bonds only with a network: --chain <did>=<url> --chain-id <name>
  let party: Party | undefined, chains: Did[] = [];
  if (o.chain?.includes('=') && o['chain-id']) {
    const { Party: P } = await import('../../../accord-chain/src/index.ts');
    party = await P.open({ dir: join(o.data, 'chain'), keys: ix.keys, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
    chains = [o.chain.slice(0, o.chain.indexOf('=')) as Did];
  }
  const desk = new NewsDesk(ix, f.rules, { ...(party ? { party } : {}), chains });
  ix.usePolicy(desk.policy());
  const s = await startServer(ix, Number(o.port ?? 7370), o.host ?? '127.0.0.1', { extra: desk.handlers() });
  console.log(`${f.name} (${ix.did}) is listening on http://${s.hostname}:${s.port}`);
}
