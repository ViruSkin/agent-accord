// Network client: signs operations, sends them to a node and learns the result by subscription — without polling.
import { brief, POOL_PAGE, PoolStore, type Brief, type SavedLight } from './store.ts';
import { DECOYS, groupBits, groupHash, groupOf, LightTrees } from './light.ts';
import { closeOnSilence, reconnectPause, anchorRotations, canonicalString, useTag, holdingTag, statusTag, type Anchored, type AuditTag, type Did, type HashId, type Json, type KeyPair, type UnsignedDocument } from 'accord-core';
import { signTx, txId, type Tx, type TxType } from './tx.ts';
import { signWatch } from './node.ts';
import { MemberTree } from './members.ts';
import { hex, unhex } from './zk.ts';
import { blockId, commitOk, type Block, type BlockHeader, type Commit } from './block.ts';
import { verifyStateProof, type StateKey, type StateProof } from './merkle.ts';
import type { AccountView } from './views.ts';
import { genesisBound, genesisState, validatorsOf, type AuditConfig, type AuditCopy, type Genesis, type PoolOutput } from './state.ts';

export interface TxResult { id: HashId; ok: boolean; error: string | null; height: number;
  /** The places its outputs took in the note tree. */ outputs?: Brief[] }
/** A light wallet (spec 12 §Light wallet). bits — into how many groups the events are divided (by itself — by the size of the network); via — nodes the operations go through: not the one that serves us. */
export interface LightOptions { bits?: number; via?: string[] }
export type ClientEvent = Record<string, unknown> & { kind: string };

/**
 * Where a check asks the network: a client, or a node and the network's name. An answer about a document or a deal is taken only with a
 * proof under the decision of the validators: the node itself is not trusted (spec 12 §Light check).
 */
export type ChainSource = Pick<ChainClient, 'proven'> | { url: string; chain: string };
const read = (src: ChainSource, key: StateKey) => 'proven' in src ? src.proven(key) : trustOf(src.url, src.chain).then(t => provenState(src.url, key, t)).then(r => r.value);

/** Which document use tags are already on the network: when and by whom. A one-time request to the node before a decision. */
export async function documentUses(src: ChainSource, tags: HashId[]): Promise<Record<string, { at: number; by: Did } | null>> {
  return Object.fromEntries(await Promise.all(tags.map(async t => [t, await read(src, ['use', t])]))) as Record<string, { at: number; by: Did } | null>;
}

/**
 * How many times the document has been used and when the next use is possible (by the network clock). next = null — fully used.
 * The network will check it anyway: it does not accept a repeated tag or a use that is too early.
 */
export async function documentUseState(src: ChainSource, doc: UnsignedDocument): Promise<{ used: number; count: number; next: number | null; ready_at: number }> {
  const count = doc.uses?.count ?? 0;
  if (!count) throw new Error('the document has no uses');
  // uses go in order: the first tag that is not there is the next use
  let last: { at: number } | null = null;
  for (let i = 0; i < count; i++) {
    const u = (await documentUses(src, [useTag(doc, i)]))[useTag(doc, i)] ?? null;
    if (!u) return { used: i, count, next: i, ready_at: last ? last.at + doc.uses!.interval_ms : 0 };
    last = u;
  }
  return { used: count, count, next: null, ready_at: Number.POSITIVE_INFINITY };
}

/** Who holds a transferable document now: the holder's one-time key, the number of transfers and the maximum. null — not registered. */
/** issuer — the issuing party (the document's signer): only its registration is in force; someone else's with the same tag does not count. */
export async function documentHolding(src: ChainSource, doc: UnsignedDocument, issuer: Did): Promise<{ holder: Did; hops: number; max: number; issuer: Did; at: number } | null> {
  return await read(src, ['holding', `${issuer}#${holdingTag(doc)}`]) as { holder: Did; hops: number; max: number; issuer: Did; at: number } | null;
}

/**
 * Whether a document is revoked (ADR 0039): who revoked it by its status tag and when. Only a revocation by one of the
 * signers or by a court of the document's jurisdiction counts — someone else's entry with the same tag means nothing. A one-time request to the node at the moment of checking;
 * after that, the document event in the subscription, without polling.
 */
export async function documentRevocation(src: ChainSource, doc: SignedDoc): Promise<{ by: Did; at: number } | null> {
  for (const by of [...doc.sigs.map(s => s.by), ...await courtsOf(src, doc)]) { const at = await read(src, ['doc_revoked', statusTag(doc), by]); if (at !== null) return { by, at: at as number }; }
  return null;
}
type SignedDoc = UnsignedDocument & { sigs: { by: Did }[] };
/** The courts that may annul the document: those of the jurisdiction its signers have put into it, by the network's own list (ADR 0160). */
async function courtsOf(src: ChainSource, doc: UnsignedDocument): Promise<Did[]> {
  if (doc.jurisdiction === undefined) return [];
  const c = await read(src, ['config']) as { audit: AuditConfig | null } | null;
  return (c?.audit?.jurisdictions ?? []).filter(j => j.code === doc.jurisdiction).flatMap(j => j.members.filter(m => m.court === true).map(m => m.did));
}
/** Whether a revocation event is about this document and from somebody who may revoke it: a signer or a court of its jurisdiction. The same tag from anybody else means nothing. */
export async function revokes(src: ChainSource, e: { kind?: unknown; state?: unknown; tag?: unknown; by?: unknown }, doc: SignedDoc): Promise<boolean> {
  if (e.kind !== 'document' || e.state !== 'revoked' || e.tag !== statusTag(doc)) return false;
  return doc.sigs.some(s => s.by === e.by) || (await courtsOf(src, doc)).includes(e.by as Did);
}
/**
 * The leaf of a passport's holder on the network's roll of people, by which they are let into a ballot for a circle (ADR 0162, 0163). null — the holder has not
 * enrolled it, it does not say which person it is about, is no longer valid, or the person's new secret does not count yet.
 * Only the holder could have enrolled it: the leaf needs no proof from them.
 */
export async function passportLeaf(src: ChainSource, passport: { issuer: Did; id: string }): Promise<string | null> {
  const key = `${passport.issuer}#${passport.id}`, en = await read(src, ['enrolled', key]) as { person?: string } | null;
  const p = en?.person === undefined ? null : await read(src, ['person', en.person]) as { key: string | null; index: number | null } | null;
  if (!p || p.key !== key || p.index === null) return null;
  return await read(src, ['voter', p.index]) as string | null;
}
/**
 * The network's roll of people: as it is now or as it was when a ballot was opened. The whole of it is read, so the node does not learn which leaf is ours;
 * the root is checked: a list made for us alone would mark our proof.
 */
export async function rollOf(client: Pick<ChainClient, 'proven' | 'url'>, ballot?: string): Promise<string[]> {
  const u = new URL('/roll', client.url);
  if (ballot !== undefined) u.searchParams.set('ballot', ballot);
  const r = await fetch(u, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `the node did not give the roll of people: ${r.status}`);
  const leaves = await r.json() as string[], root = hex(MemberTree.of(leaves.map(unhex)).root);
  const now = await client.proven(ballot === undefined ? ['people'] : ['ballot', ballot]) as { root?: string; roots?: string[]; roll?: { root: string } } | null;
  if (ballot === undefined ? now !== null && now.root !== root && !now.roots?.includes(root) : now?.roll?.root !== root) throw new Error('the node gave a roll of people that is not the network\'s');
  return leaves;
}
/** The body of a document.revoke operation. */
export const documentRevokeBody = (doc: UnsignedDocument): Json => ({ tag: statusTag(doc) });

/** The body of a document.use operation for the n-th use: the tag and, from the second one on, a reference to the previous one with the interval. */
export const documentUseBody = (doc: UnsignedDocument, n: number): Json =>
  ({ tag: useTag(doc, n), ...(n > 0 ? { after: { tag: useTag(doc, n - 1), ms: doc.uses?.interval_ms ?? 0 } } : {}) });

/** The network's auditors (null — the network does not require copies). spec 11 */
export async function auditConfig(url: string): Promise<AuditConfig | null> {
  const r = await fetch(new URL('/audit', url));
  if (!r.ok) throw new Error(`node: HTTP ${r.status}`);
  return await r.json() as AuditConfig | null;
}
/** Tags of the copies for the period [from, to): used to find a person's operations (spec 11 §Search by person). */
export async function auditTags(url: string, o: { from?: number; to?: number } = {}): Promise<{ tx: HashId; at: number; tag: Record<string, AuditTag> }[]> {
  const u = new URL('/audit/tags', url);
  if (o.from !== undefined) u.searchParams.set('from', String(o.from));
  if (o.to !== undefined) u.searchParams.set('to', String(o.to));
  const r = await fetch(u);
  if (!r.ok) throw new Error(`node: HTTP ${r.status}`);
  return await r.json() as { tx: HashId; at: number; tag: Record<string, AuditTag> }[];
}
/** Audit copies of operations: by deal or by operation ids. Only the auditors together can open them. */
export async function auditCopies(url: string, scope: { escrow?: string; txs?: string[] }): Promise<AuditCopy[]> {
  const u = new URL('/audit', url);
  if (scope.escrow) u.searchParams.set('escrow', scope.escrow);
  if (scope.txs?.length) u.searchParams.set('tx', scope.txs.join(','));
  const r = await fetch(u);
  if (!r.ok) throw new Error(`node: HTTP ${r.status}`);
  return await r.json() as AuditCopy[];
}

type Output = PoolOutput;
/**
 * Several participants in one process (a family's gateway, a simulated world) hear the same from the same node: it is kept in memory once.
 * An event is recognized by its whole text, so nobody gets anything their own connection has not brought.
 */
class Heard {
  private static all = new Map<string, Heard>();
  static of(url: string, chain: string): Heard { const k = `${chain} ${url}`; let h = Heard.all.get(k); if (!h) Heard.all.set(k, h = new Heard()); return h; }
  private outputs: Brief[] = [];
  private pages = new Map<string, Promise<Output[]>>();
  /** A page of notes: wallets of one process read the same history. Only the last ones are kept. */
  page(from: number, load: () => Promise<Output[]>, whole: boolean): Promise<Output[]> {
    const k = String(from), x = this.pages.get(k);
    if (x) return x;
    const p = load();
    if (whole) { this.pages.set(k, p); p.catch(() => this.pages.delete(k)); if (this.pages.size > 8) this.pages.delete(this.pages.keys().next().value!); }
    return p;
  }
  private blocks = new Map<number, Map<string, ClientEvent>>();
  output(full: Brief): Brief {
    const o = brief(full), x = this.outputs[o.index];
    if (!x) return this.outputs[o.index] = o;
    return x.cm === o.cm && JSON.stringify(x) === JSON.stringify(o) ? x : o;
  }
  event(height: number, e: ClientEvent): ClientEvent {
    let b = this.blocks.get(height);
    if (!b) { this.blocks.set(height, b = new Map()); if (this.blocks.size > 6) this.blocks.delete(this.blocks.keys().next().value!); }
    const k = JSON.stringify(e), x = b.get(k);
    if (x) return x;
    b.set(k, e);
    return e;
  }
}

export class ChainClient {
  private readonly heard: Heard;
  account: AccountView | null = null;
  /** The places of the note tree and what has been spent, from the first block on. The encrypted notes are not kept: notes() reads them from the node. */
  pool: { outputs: Brief[]; nullifiers: string[] } = { outputs: [], nullifiers: [] };
  /** A snapshot of the list of participants with a passport (for the anonymous limit). */
  members: { index: number; leaf: string }[] = [];
  /** A snapshot of the open shielded deals. */
  pescrows: unknown[] = [];
  /** The wills that were open on connecting (ADR 0133). */
  wills: string[] = [];
  height = 0;
  /** The pool is complete up to this block: what the node resends of earlier ones is not counted twice. */
  private poolAt = 0;
  private waiting = new Map<HashId, (r: TxResult) => void>();
  private listeners = new Set<(e: ClientEvent, height: number) => void>();
  private closed = false;
  private constructor(readonly url: string, readonly keys: KeyPair, readonly chain: string, private ws: WebSocket, readonly trust: ChainTrust, readonly store: PoolStore | null = null) { this.heard = Heard.of(url, chain); }
  /** The value of a state leaf (null — there is none), proven under the decision of the validators. */
  async proven(key: StateKey): Promise<Json | null> {
    if (!this.light || key[0] !== 'pescrow') return (await provenState(this.url, key, this.trust)).value;
    // which deal is ours is not shown: it is asked for among others of its group, every time among the same ones
    const id = String(key[1]), among = [id, ...this.decoys(id)].sort();
    return (await provenStates(this.url, among.map(x => ['pescrow', x]), this.trust)).values[among.indexOf(id)]!;
  }

  // ---------- a light wallet (spec 12 §Light wallet, ADR 0180) ----------
  /** Not null — the client does not follow the whole network: pool and members stay empty. */
  light: { bits: number; via: string[]; trees: LightTrees; state: SavedLight } | null = null;
  private ids = new Map<string, number>();
  private groups = new Set<number>();
  /** Open deals of our groups, ours among them. */
  private near = new Set<string>();
  private asked = 0;
  private helloAt = 0;
  private acks = new Map<number, () => void>();
  private decoys(id: string): string[] {
    const s = this.light!.state, had = (s.hide[id] ??= []);
    if (had.length < DECOYS) {
      const g = groupOf(groupHash(id), this.light!.bits), free = [...this.near].filter(x => x !== id && !had.includes(x) && groupOf(groupHash(x), this.light!.bits) === g);
      while (had.length < DECOYS && free.length) had.push(free.splice(crypto.getRandomValues(new Uint32Array(1))[0]! % free.length, 1)[0]!);
      if (had.length) this.keepLight();
    }
    return had;
  }
  /** Whether this deal is open on the network, as far as our groups show. */
  nearby(id: string): boolean { return this.near.has(id); }
  private keepLight() { if (this.light) this.store?.saveLight(this.light.state); }
  /** Hear of these deals, purses or operations from now on. Ready when the node has confirmed: nothing after that is missed. */
  async follow(...ids: string[]): Promise<void> {
    if (!this.light) return;
    const was = this.groups.size;
    for (const id of ids) { const g = groupOf(groupHash(id), this.light.bits); this.ids.set(id, g); this.groups.add(g); }
    if (this.groups.size !== was) await this.sayGroups();
    else if (this.acks.size) await new Promise<void>(r => { const n = this.asked, f = this.acks.get(n); this.acks.set(n, () => { f?.(); r(); }); });
  }
  /** No longer of interest. The group goes with the next change: leaving it at this very moment would say that something has ended. */
  unfollow(...ids: string[]) { for (const id of ids) { this.ids.delete(id); if (this.light) delete this.light.state.hide[id]; } }
  private sayGroups(): Promise<void> {
    this.groups = new Set(this.ids.values());
    const n = ++this.asked, done = new Promise<void>(r => this.acks.set(n, r));
    // without a connection the groups go with the next hello
    if (this.ws?.readyState === WebSocket.OPEN && this.height) this.ws.send(JSON.stringify({ t: 'follow', n, groups: [...this.groups] }));
    return done;
  }
  private acked(upTo: number) { for (const [n, f] of [...this.acks]) if (n <= upTo) { this.acks.delete(n); f(); } }
  /** What the deals and purses with these ids have put into the note tree from this place on: for a wallet that was away. Whole groups are asked for. */
  async history(ids: string[], from: number): Promise<{ outputs: Brief[]; nullifiers: string[] }[]> {
    const out: { outputs: Brief[]; nullifiers: string[] }[] = [];
    if (!ids.length) return out;
    for (let at: number | null = from; at !== null;) {
      const x = await this.ofGroups(ids, `from=${at}`) as { batches: typeof out; next: number | null };
      out.push(...x.batches); at = x.next;
    }
    return out;
  }
  /** Hidden moves of these lines; the answer is for their whole groups. */
  async hiddenOf(cms: string[]): Promise<Record<string, { commit: string; until: number; pool_index: number } | null>> {
    return cms.length ? await this.ofGroups(cms, 'hidden=1') as never : {};
  }
  private async ofGroups(ids: string[], q: string): Promise<unknown> {
    const bits = this.light!.bits, r = await fetch(new URL(`/groups?bits=${bits}&groups=${[...new Set(ids.map(x => groupOf(groupHash(x), bits)))].join(',')}&${q}`, this.url), { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`the node did not give the groups: HTTP ${r.status}`);
    return r.json();
  }
  /** How many places the note tree has. */
  async poolSize(): Promise<number> { return this.light ? ((await this.proven(['pool'])) as { size: number } | null)?.size ?? 0 : this.pool.outputs.length; }
  /** Everything ever spent, for restoring a wallet from the keys alone. */
  async *spentNotes(): AsyncGenerator<string[]> { for (let at = 0; ;) { const { nullifiers } = await ChainClient.page(this.url, { outputs: Number.MAX_SAFE_INTEGER, nullifiers: at }); if (!nullifiers.length) return; yield nullifiers; at += nullifiers.length; } }

  get did(): Did { return this.keys.did; }

  private static socket(url: string): WebSocket {
    const u = new URL('/watch', url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocket(u.toString());
  }

  private static async page(url: string, q: { outputs: number; nullifiers?: number; notes?: boolean }): Promise<{ outputs: Output[]; nullifiers: string[] }> {
    const r = await fetch(new URL(`/pool?outputs=${q.outputs}&nullifiers=${q.nullifiers ?? 0}${q.notes ? '&notes=1' : ''}`, url), { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`the node did not give the history of notes: HTTP ${r.status}`);
    return await r.json() as { outputs: Output[]; nullifiers: string[] };
  }
  /** Everything the network has had before the subscription, page by page, after what is kept from the last time. */
  private async catchUp() {
    const p = this.pool, s = this.store;
    if (s?.outputs.length) {
      // the last place we know must be the same there: a network started anew has the same name only in a test, but then nothing kept is true
      const [o] = (await ChainClient.page(this.url, { outputs: s.outputs.length - 1 })).outputs, last = s.outputs.at(-1)!;
      if (o?.cm !== last.cm) s.reset();
      for (const x of s.outputs) p.outputs.push(this.heard.output(x));
      for (const x of s.nullifiers) p.nullifiers.push(x);
    }
    for (;;) {
      const x = await ChainClient.page(this.url, { outputs: p.outputs.length, nullifiers: p.nullifiers.length });
      if (!x.outputs.length && !x.nullifiers.length) return;
      this.grow(x.outputs, x.nullifiers);
    }
  }
  private grow(outputs: Brief[], nullifiers: string[]) {
    const own = outputs.map(o => this.heard.output(o));
    for (const o of own) this.pool.outputs.push(o);
    for (const n of nullifiers) this.pool.nullifiers.push(n);
    this.store?.add(own, nullifiers);
  }
  /** The outputs from..to with their encrypted notes, by pages. Whoever asks reads all of them in order: the node learns nothing of whose they are. */
  async *notes(from: number, to: number): AsyncGenerator<Output[]> {
    for (let at = from - from % POOL_PAGE; at < to; at += POOL_PAGE) {
      const page = await this.heard.page(at, async () => (await ChainClient.page(this.url, { outputs: at, notes: true })).outputs, at + POOL_PAGE <= to);
      const part = page.filter(o => o.index >= from && o.index < to);
      if (part.length !== Math.min(to, at + POOL_PAGE) - Math.max(from, at) || (!this.light && part.some(o => o.cm !== this.pool.outputs[o.index]?.cm))) throw new Error('the node gave another history of notes');
      yield part;
    }
  }

  /** Connect to a node and subscribe to one's own account. Ready when the account snapshot has arrived. dir — where to keep the history between starts. */
  /** light — follow only these deals and purses, and whatever is added later (follow). */
  static async connect(url: string, keys: KeyPair, chain: string, o: { dir?: string; light?: LightOptions; follow?: string[] } = {}): Promise<ChainClient> {
    const trust = await trustOf(url, chain);
    const c = new ChainClient(url, keys, chain, null as unknown as WebSocket, trust, o.dir ? new PoolStore(o.dir, chain, !!o.light) : null);
    if (o.light) {
      const size = ((await provenState(url, ['pool'], trust)).value as { size: number } | null)?.size ?? 0;
      c.light = { bits: o.light.bits ?? groupBits(size), via: o.light.via ?? [], trees: new LightTrees(url, k => c.proven(k)), state: c.store?.lightState() ?? { heard: 0, time: 0, hide: {} } };
      for (const id of o.follow ?? []) { const g = groupOf(groupHash(id), c.light.bits); c.ids.set(id, g); c.groups.add(g); }
    } else await c.catchUp();
    const ws = c.ws = ChainClient.socket(url);
    return new Promise((resolve, reject) => {
      ws.onerror = () => reject(new Error('the node is unavailable'));
      ws.onclose = () => reject(new Error('the node closed the subscription'));
      ws.onmessage = ev => { if (c.receive(String(ev.data), ws) === 'snapshot') { c.keep(ws); resolve(c); } };
    });
  }

  /** Parse a message from the node: a snapshot or a block's events. */
  private receive(raw: string, ws: WebSocket, since?: number): 'challenge' | 'snapshot' | 'events' {
    const m = JSON.parse(raw) as { t: string; c?: string; keys?: Record<Did, Anchored[]>; height: number; account?: AccountView; events?: ClientEvent[]; pool?: ChainClient['pool']; members?: ChainClient['members']; pescrows?: unknown[]; wills?: string[]; first?: number; time?: number; n?: number };
    // the subscription is signed for this very connection
    if (m.t === 'challenge') { ws.send(JSON.stringify({ ...(signWatch(this.keys, this.chain, String(m.c)) as Record<string, Json>), ...(since !== undefined ? { since } : {}),
      ...(this.light ? { light: { bits: this.light.bits, groups: [...(this.groups = new Set(this.ids.values()))], after: this.light.state.time } } : { have: { outputs: this.pool.outputs.length, nullifiers: this.pool.nullifiers.length } }) })); this.helloAt = this.asked; return 'challenge'; }
    if (m.t === 'following') {
      const fresh = (m.pescrows ?? []) as { id: string }[];
      for (const e of fresh) this.near.add(e.id);
      if (fresh.length) this.tell({ kind: 'pescrows', list: fresh }, m.height);
      this.acked(m.n!);
      return 'events';
    }
    if (m.t === 'snapshot') {
      for (const [did, r] of Object.entries(m.keys ?? {})) anchorRotations(did as Did, r);
      // on reconnection the snapshot does not replace what has already been processed: the node will resend what was missed as block events. Notes come here
      // whole, however long we were away: the node remembers the events only of the last blocks, and a wallet with a gap in the tree could not spend
      if (this.height && m.pool && m.height > this.poolAt && (m.pool.outputs.length || m.pool.nullifiers.length)) {
        this.grow(m.pool.outputs, m.pool.nullifiers);
        this.tell({ kind: 'pool', outputs: m.pool.outputs, nullifiers: m.pool.nullifiers } as unknown as ClientEvent, m.height);
      }
      if (this.light) { for (const e of (m.pescrows ?? []) as { id: string }[]) this.near.add(e.id); this.light.state.time = m.time ?? 0; this.acked(this.helloAt); }
      else this.poolAt = m.height;
      // the node no longer remembers everything since we left: whoever depends on the events looks at the state itself
      const gap = this.height > 0 && m.first !== undefined && m.first > this.height + 1 && m.height > this.height;
      if (!this.height) { if (m.pool) this.grow(m.pool.outputs, m.pool.nullifiers); if (m.members) this.members = m.members; if (m.pescrows) this.pescrows = m.pescrows; if (m.wills) this.wills = m.wills; this.height = m.height; }
      if (m.account) this.account = m.account;
      if (gap) { this.height = m.height; if (this.light) this.tell({ kind: 'pescrows', list: m.pescrows ?? [] }, m.height); this.tell({ kind: 'gap' }, m.height); }
      return 'snapshot';
    }
    this.height = Math.max(this.height, m.height);
    if (m.account) this.account = m.account;
    let placed: Brief[] = [];
    for (const own of m.events ?? []) {
      if (own.kind === 'pool') placed = [...placed, ...(own.outputs as Output[]).map(brief)];
      if (own.kind === 'pool' && m.height <= this.poolAt) continue;
      const e = own.kind === 'tx' ? own : this.heard.event(m.height, own);
      // from now on the previous key set of this participant is not accepted here either
      if (e.kind === 'keys') anchorRotations(e.did as Did, e.rotations as Anchored[]);
      // the snapshot is kept up to date: a wallet attached later starts from the whole tree
      if (e.kind === 'pool') {
        if (!this.light) this.grow(e.outputs as Output[], e.nullifiers as string[]);
        else if (placed.length) this.light.state.heard = Math.max(this.light.state.heard, placed.at(-1)!.index + 1);
      }
      if (this.light && e.kind === 'pescrow') { const k = (e.change as { kind?: string }).kind; if (k === 'opened') this.near.add(e.id as string); if (k === 'closed') this.near.delete(e.id as string); }
      if (e.kind === 'member') this.members.push({ index: e.index as number, leaf: e.leaf as string } as ChainClient['members'][number]);
      if (e.kind === 'tx') { const id = e.id as HashId; const w = this.waiting.get(id); if (w) { this.waiting.delete(id); w({ id, ok: e.ok as boolean, error: (e.error as string | null) ?? null, height: m.height, ...(placed.length ? { outputs: placed } : {}) }); } placed = []; }
      // a subscriber does not break delivery: otherwise the message's other events (operation results) would be lost
      this.tell(e, m.height);
    }
    return 'events';
  }

  /**
   * Keep the subscription: if it breaks against our will, reconnect at once and tell the node up to which block
   * everything has been received; the node itself resends the events of missed blocks (operation results, wallet notes, deals).
   */
  private keep(ws: WebSocket) {
    this.ws = ws;
    closeOnSilence(ws);
    ws.onerror = () => {};
    ws.onmessage = ev => { this.receive(String(ev.data), ws); };
    ws.onclose = () => { if (!this.closed) this.reconnect(0); };
  }

  private reconnect(attempt: number) {
    if (this.closed) return;
    const since = this.height;
    const ws = ChainClient.socket(this.url);
    let ok = false;
    ws.onmessage = ev => { if (this.receive(String(ev.data), ws, since) === 'snapshot') { ok = true; this.keep(ws); } };
    // the node is unavailable — the next attempt comes after a growing pause (this restores the connection, it does not check the state)
    ws.onclose = () => { if (!ok && !this.closed) setTimeout(() => this.reconnect(attempt + 1), reconnectPause(attempt + 1)); };
    ws.onerror = () => {};
  }

  private tell(e: ClientEvent, height: number) { for (const fn of this.listeners) { try { fn(e, height); } catch (err) { console.error('a network client subscriber failed:', (err as Error).stack); } } }
  on(fn: (e: ClientEvent, height: number) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { this.closed = true; this.keepLight(); this.ws.onclose = null; this.ws.close(); }

  /** Send an operation. The promise resolves when the operation is in a decided block. */
  async send(type: TxType, body: Json, at?: number): Promise<TxResult> {
    return this.sendTx(signTx(this.keys, { chain: this.chain, type, body, ...(at !== undefined ? { at } : {}) }));
  }

  /** Send a ready operation (for example, an anonymous one signed with a one-time key). */
  async sendTx(tx: Tx): Promise<TxResult> {
    const id = txId(tx);
    const done = new Promise<TxResult>(r => this.waiting.set(id, r));
    await this.follow(id);
    void done.then(() => this.unfollow(id));
    const via = this.light?.via ?? [];
    const res = await fetch(new URL('/tx', via.length ? via[crypto.getRandomValues(new Uint32Array(1))[0]! % via.length]! : this.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tx) });
    if (!res.ok) { this.waiting.delete(id); this.unfollow(id); const j = await res.json().catch(() => ({})) as { error?: string }; return { id, ok: false, error: j.error ?? `HTTP ${res.status}`, height: this.height }; }
    return done;
  }

  /** Send and require success. */
  async must(type: TxType, body: Json, at?: number): Promise<TxResult> {
    const r = await this.send(type, body, at);
    if (!r.ok) throw new Error(`${type}: ${r.error}`);
    return r;
  }
}

/** The validators a client trusts; height — the block that last confirmed the list. */
export interface ChainTrust { chain: string; validators: Did[]; height?: number }
const trusts = new Map<string, ChainTrust>();
/**
 * Trust kept from an earlier run (or given by the settings): the validators and the height already seen. Without it a start is from the genesis,
 * and if most of the validators have changed since then, their decisions cannot be tied to it.
 */
export function rememberTrust(t: ChainTrust) {
  const k = trusts.get(t.chain);
  if (!k) trusts.set(t.chain, { ...t, validators: [...t.validators] });
  else if ((t.height ?? 0) > (k.height ?? 0)) { k.height = t.height!; k.validators = [...t.validators]; }
}
/**
 * The initial trust: the genesis is taken from the node and checked against the network's name, which is bound to it. From then on the list of
 * validators is updated by proofs under the decisions of those already known.
 */
export async function trustOf(url: string, chain: string): Promise<ChainTrust> {
  const known = trusts.get(chain);
  if (known) return known;
  const r = await fetch(new URL('/genesis', url), { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!r?.ok) throw new Error('the node is unavailable');
  const g = await r.json() as Genesis;
  if (g?.chain !== chain || !genesisBound(g)) throw new Error('the node is of another network: its genesis does not match the network name');
  const t: ChainTrust = { chain, validators: validatorsOf(genesisState(g)), height: 0 };
  trusts.set(chain, t);
  return t;
}

/**
 * Light check of a state leaf without trusting the node (spec 12 §Light check): the decision on the block is signed
 * by a quorum of known validators, the root is from this block, the proof matches the root. A node can still answer with an older state,
 * but not older than the one this trust has already seen: blocks come only when there is work, so the age of a block says nothing.
 */
export async function provenState(url: string, key: StateKey, trust: ChainTrust): Promise<{ height: number; value: Json | null }> {
  const r = await provenStates(url, [key], trust);
  return { height: r.height, value: r.values[0]! };
}
/** Several leaves of one state. */
export async function provenStates(url: string, keys: StateKey[], trust: ChainTrust): Promise<{ height: number; values: (Json | null)[] }> {
  const u = new URL('/proof', url);
  for (const k of keys) u.searchParams.append('key', JSON.stringify(k));
  const seen = trust.height ?? 0;
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (r.status === 404 && !seen) return { height: 0, values: keys.map(() => null) };                                   // there are no blocks yet
  if (!r.ok) throw new Error(`the node did not give a proof: ${r.status}`);
  const a = await r.json() as { block: BlockHeader; commit: Commit; proof: StateProof; more?: StateProof[]; head: StateProof };
  if (a.block?.chain !== trust.chain || blockId(a.block) !== a.commit?.block || a.commit.height !== a.block.height) throw new Error('the decision is not about this block');
  if (!commitOk(a.commit, trust.validators, trust.chain)) throw new Error('the block is not signed by a quorum of known validators');
  const proofs = [a.proof, ...a.more ?? []];
  if (keys.some((k, i) => canonicalString((proofs[i]?.key ?? null) as Json) !== canonicalString(k as Json) || !verifyStateProof(a.block.state, proofs[i]!))) throw new Error('the proof does not match the state root');
  if (a.block.height < seen) throw new Error(`the node answered with a state older (${a.block.height}) than the one already seen (${seen})`);
  if (canonicalString(a.head?.key as Json) !== '["head"]' || !verifyStateProof(a.block.state, a.head)) throw new Error('the list of validators is not proven');
  if (a.block.height > (trust.height ?? 0)) { trust.height = a.block.height; trust.validators = (a.head.value as { validators: Did[] }).validators; }
  return { height: a.block.height, values: keys.map((_, i) => proofs[i]!.value) };
}
