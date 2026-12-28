// Example: a news source on an organization's node (ADR 0020) — a newsroom, a press office, a city service. Facts and stories are
// records of the node's journal by the indexer's news schema. A correction is a new record with the same code (the old one stays in the journal and is visible),
// a withdrawal is a record with the status withdrawn and a reason. Subscribers get everything at once: the indexer and agents are subscribed to the journal.
// The source sees responses to its records (a query subscription at the indexer) and answers in its own name; it gives records
// to partners in advance under embargo.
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

/** Embargo: the source gives a partner a record in advance, sealed for them, with a release time; on time — the record is in the journal and partners get a notice. */
export const MT_NEWS_EMBARGO = 'news.embargo';
export const MT_NEWS_EMBARGO_LIFTED = 'news.embargo.lifted';
export const MT_NEWS_ACK = 'news.ack';
/** What a partner holds before the release time. */
export interface Embargoed { from: Did; code: string; kind: 'fact' | 'story'; at: string; body: Fact | Story; got_at: string }
/** A response to the source's record — as the source itself sees it. */
export interface ResponseSeen { id: RecordId; type: string; author: Did; claims: Record<string, Json>; body: Record<string, Json>; at: string }

/** What a newsroom discloses to the indexer: organization, name and number (by the number it is one newsroom, however many nodes it has). */
export const NEWSROOM_DISCLOSE = ['organization', 'legal_name', 'registration_number'];

export class Newsroom {
  /** shop — selling paid stories: the same purchase forever as with digital services (ADR 0017). */
  constructor(readonly node: Node, readonly indexer: Did, readonly shop?: MediaService) {}

  private async latest(type: string, code: string): Promise<SignedRecord | null> {
    return (await this.node.log.list()).filter(r => r.type === type && (r.body as { code?: string }).code === code).at(-1) ?? null;
  }
  /** The source's profile (one, code 'card'): the journal starts with it, the source is found by it. */
  card(c: Omit<SourceCard, 'code'>) { return this.put(SOURCE, { code: 'card', ...c }); }

  private async put(type: string, body: Fact | Story | SourceCard | Translation) { return this.node.publish(this.indexer, SCHEMA, type, body as never); }

  /** Report a fact. happened_at is now by default. */
  report(f: Omit<Fact, 'status' | 'happened_at'> & { happened_at?: string }) {
    return this.put(FACT, { ...f, happened_at: f.happened_at ?? new Date().toISOString(), status: 'published' } as Fact);
  }
  /** Story: a presentation of facts (report, analysis, opinion) with links to them. */
  publishStory(s: Omit<Story, 'status'>) { return this.put(STORY, { ...s, status: 'published' }); }

  /**
   * Paid story: the journal has the introduction and the price, the source sells the full text. The buyer gets access bound to a person,
   * forever; the text — for a fresh holder proof (someone else's forwarded proof does not work).
   */
  publishPaid(s: Omit<Story, 'status' | 'price'> & { price: { amount: number; currency: string }; full: string }) {
    if (!this.shop) throw new Error('the source does not sell stories');
    const { full, ...story } = s;
    this.shop.data.items = [...this.shop.data.items.filter(i => i.code !== s.code), { code: s.code, title: s.title, kind: 'article', price: s.price, rental_hours: null, in_subscription: true, content: full }];
    return this.put(STORY, { ...story, status: 'published' });
  }

  /** Translation of a record (own or someone else's): the translator signs their text. */
  translate(t: Translation) { return this.put(TRANSLATION, t); }

  // ---------- delayed publication: a one-shot trigger exactly on time ----------
  private sPath() { return join(this.node.dir, 'news-scheduled.json'); }
  private scheduled(): Scheduled[] { return existsSync(this.sPath()) ? JSON.parse(readFileSync(this.sPath(), 'utf8')) as Scheduled[] : []; }
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private published = new Set<(r: SignedRecord) => void>();
  /** Learn that a delayed record is out. */
  onPublished(fn: (r: SignedRecord) => void): () => void { this.published.add(fn); return () => this.published.delete(fn); }
  /** Publish no earlier than at: the record goes into the journal at that moment, not earlier (before that it is nowhere). */
  schedule(at: string, kind: 'fact' | 'story', body: Omit<Fact, 'status'> | Omit<Story, 'status'>, partners: Partner[] = []) {
    const s: Scheduled = { at, kind, body: { ...body, status: 'published' } as Fact | Story, ...(partners.length ? { partners } : {}) };
    writeFileSync(this.sPath(), JSON.stringify([...this.scheduled(), s], null, 2));
    this.arm(s);
  }
  /** After the node starts: set the triggers again (overdue ones go out at once). */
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
      catch (e) { console.error(`partner ${p.did} did not get the release notice: ${(e as Error).message}`); }
    }
  }

  // ---------- embargo: partners get a record in advance ----------
  /**
   * Delayed publication, but partners (other newsrooms, translators) get the record now — sealed for each one
   * separately and signed by the source: they have time to prepare a translation or their own story. On time the record goes out in the journal,
   * and each partner gets a notice with the signed record itself — it publishes what it prepared the same second.
   * An embargo is an arrangement: the source knows exactly who got the record, a partner's copy is signed and sealed only for them.
   */
  async embargo(at: string, kind: 'fact' | 'story', body: Omit<Fact, 'status'> | Omit<Story, 'status'>, partners: Partner[]) {
    const out: { partner: Did; ok: boolean; error?: string }[] = [];
    const full = { ...body, status: 'published' } as Fact | Story;
    for (const p of partners) {
      try {
        await fetchLog(new HttpChannel(p.url), this.node.keys, p.did);          // the partner's journal: signatures — and its encryption keys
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
  /** What we hold under other sources' embargo. */
  embargoed(): Embargoed[] { return existsSync(this.ePath()) ? JSON.parse(readFileSync(this.ePath(), 'utf8')) as Embargoed[] : []; }
  private prepared(): { from: Did; code: string; t: Omit<Translation, 'of'> }[] { return existsSync(this.pPath()) ? JSON.parse(readFileSync(this.pPath(), 'utf8')) : []; }
  private embargoListeners = new Set<(e: Embargoed) => void>();
  onEmbargo(fn: (e: Embargoed) => void): () => void { this.embargoListeners.add(fn); return () => this.embargoListeners.delete(fn); }
  private liftedListeners = new Set<(x: { from: Did; code: string; record: SignedRecord; published: SignedRecord[] }) => void>();
  /** A source published a record that was under embargo; published — what we released after it (prepared translations). */
  onLifted(fn: (x: { from: Did; code: string; record: SignedRecord; published: SignedRecord[] }) => void): () => void { this.liftedListeners.add(fn); return () => this.liftedListeners.delete(fn); }
  /** Prepare a translation of a record under embargo: it goes out by itself as soon as the source publishes the original (on its notice, not by a timer). */
  prepareTranslation(from: Did, code: string, t: Omit<Translation, 'of'>) {
    if (!this.embargoed().some(e => e.from === from && e.code === code)) throw new Error('we have no such record under embargo');
    writeFileSync(this.pPath(), JSON.stringify([...this.prepared(), { from, code, t }], null, 2));
  }

  /** Messages to a partner: a record under embargo and a release notice. Connected to the node's server next to the others. */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT_NEWS_EMBARGO]: async env => {
        const s = (env.body as { sealed?: unknown } | null)?.sealed;
        if (!isSealed(s)) throw new AccordError('bad_request', 'sealed: a sealed record');
        const x = await unseal(s as Sealed, this.node.keys) as unknown as { code: string; kind: 'fact' | 'story'; at: string; body: Fact | Story };
        if (typeof x?.code !== 'string' || x.body?.code !== x.code || Number.isNaN(Date.parse(x.at))) throw new AccordError('bad_request', 'record under embargo: { code, kind, at, body }');
        const e: Embargoed = { from: env.from, code: x.code, kind: x.kind, at: x.at, body: x.body, got_at: new Date().toISOString() };
        writeFileSync(this.ePath(), JSON.stringify([...this.embargoed().filter(y => !(y.from === e.from && y.code === e.code)), e], null, 2));
        for (const fn of this.embargoListeners) { try { fn(e); } catch { /* */ } }
        return replyTo(this.node.keys, env, { type: MT_NEWS_ACK, body: { ok: true } });
      },
      [MT_NEWS_EMBARGO_LIFTED]: async env => {
        const r = (env.body as { record?: SignedRecord } | null)?.record;
        const v = verifyRecord(r);
        if (!v.ok || r!.author !== env.from) throw new AccordError('bad_request', 'release notice: a signed record of the source itself');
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

  // ---------- responses to own records ----------
  private watches: StreamSubscription[] = [];
  private rPath() { return join(this.node.dir, 'news-responses.jsonl'); }
  /** Responses to the source's records that have already arrived (kept by the source itself — to show on its site, to answer). */
  responses(about?: RecordId): ResponseSeen[] {
    if (!existsSync(this.rPath())) return [];
    const all = readFileSync(this.rPath(), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x) as ResponseSeen);
    return about ? all.filter(x => x.body.about === about) : all;
  }
  /**
   * A subscription at the indexer to responses to own records: comments, reactions, checks arrive at the moment of admission.
   * The source checks each response itself (signature, that it fits the query) and keeps it.
   */
  async watchResponses(fn?: (r: ResponseSeen) => void): Promise<void> {
    const ix = this.node.indexer(this.indexer);
    const schema = this.node.schema(this.indexer, RESPONSES_SCHEMA_NAME);
    const ready: Promise<void>[] = [];
    for (const type of [RT_COMMENT, RT_REACTION, RT_CHECK]) {
      const query: SearchQuery = { v: 0, schema: schema.id, type, filters: [{ path: 'about_author', op: 'eq', value: this.node.keys.did }] };
      const sub = subscribeStream(ix.url, this.node.keys, this.indexer, MT_INDEXER_QUERY_WATCH, query as unknown as Json, { keep: true, onEvent: env => {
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
  /** The newsroom's answer to a comment on its record — an ordinary comment in the source's name (the agent shows "from the source"). */
  reply(to: ResponseSeen, text: string) {
    if (to.type !== RT_COMMENT || to.body.about_author !== this.node.keys.did) throw new Error('you can only answer a comment on your own record');
    return this.node.publish(this.indexer, RESPONSES_SCHEMA_NAME, RT_COMMENT, { about: to.body.about, about_author: this.node.keys.did, text, parent: to.id } as unknown as Json);
  }

  /** Correct: a new version with a note on what was changed. */
  async correct(type: typeof FACT | typeof STORY, code: string, patch: Partial<Fact & Story>, note: string) {
    const last = await this.latest(type, code);
    if (!last) throw new Error(`no record ${code}`);
    return this.put(type, { ...(last.body as unknown as Fact & Story), ...patch, status: 'published', note });
  }
  /** Withdraw: the record stays in the history but is marked withdrawn with a reason. */
  async withdraw(type: typeof FACT | typeof STORY, code: string, reason: string) {
    const last = await this.latest(type, code);
    if (!last) throw new Error(`no record ${code}`);
    return this.put(type, { ...(last.body as unknown as Fact & Story), status: 'withdrawn', note: reason });
  }
}
