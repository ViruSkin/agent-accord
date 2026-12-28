// Network client: signs operations, sends them to a node and learns the result by subscription — without polling.
import { closeOnSilence, reconnectPause, useTag, holdingTag, statusTag, type AuditTag, type Did, type HashId, type Json, type KeyPair, type UnsignedDocument } from 'accord-core';
import { signTx, txId, type Tx, type TxType } from './tx.ts';
import { signWatch } from './node.ts';
import { blockId, commitOk, type Block, type BlockHeader, type Commit } from './block.ts';
import { verifyStateProof, type StateKey, type StateProof } from './merkle.ts';
import type { AccountView } from './views.ts';
import type { AuditConfig, AuditCopy } from './state.ts';

export interface TxResult { id: HashId; ok: boolean; error: string | null; height: number }
export type ClientEvent = Record<string, unknown> & { kind: string };

/** Which document use tags are already on the network: when and by whom. A one-time request to the node before a decision. */
export async function documentUses(url: string, tags: HashId[]): Promise<Record<string, { at: number; by: Did } | null>> {
  const u = new URL('/uses', url); u.searchParams.set('tags', tags.join(','));
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`network node: HTTP ${r.status}`);
  return await r.json() as Record<string, { at: number; by: Did } | null>;
}

/**
 * How many times the document has been used and when the next use is possible (by the network clock). next = null — fully used.
 * The network will check it anyway: it does not accept a repeated tag or a use that is too early.
 */
export async function documentUseState(url: string, doc: UnsignedDocument): Promise<{ used: number; count: number; next: number | null; ready_at: number }> {
  const count = doc.uses?.count ?? 0;
  if (!count) throw new Error('the document has no uses');
  const tags = Array.from({ length: count }, (_, i) => useTag(doc, i));
  const m = await documentUses(url, tags);
  let used = 0;
  while (used < count && m[tags[used]!]) used++;
  if (used === count) return { used, count, next: null, ready_at: Number.POSITIVE_INFINITY };
  return { used, count, next: used, ready_at: used === 0 ? 0 : m[tags[used - 1]!]!.at + doc.uses!.interval_ms };
}

/** Who holds a transferable document now: the holder's one-time key, the number of transfers and the maximum. null — not registered. */
/** issuer — the issuing party (the document's signer): only its registration is in force; someone else's with the same tag does not count. */
export async function documentHolding(url: string, doc: UnsignedDocument, issuer: Did): Promise<{ holder: Did; hops: number; max: number; issuer: Did; at: number } | null> {
  const u = new URL('/holding', url); u.searchParams.set('tag', holdingTag(doc)); u.searchParams.set('issuer', issuer);
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`network node: HTTP ${r.status}`);
  return await r.json() as { holder: Did; hops: number; max: number; issuer: Did; at: number } | null;
}

/**
 * Whether a document is revoked (ADR 0039): who revoked it by its status tag and when. Only a revocation by one of the
 * signers counts — someone else's entry with the same tag means nothing. A one-time request to the node at the moment of checking;
 * after that, the document event in the subscription, without polling.
 */
export async function documentRevocation(url: string, doc: UnsignedDocument & { sigs: { by: Did }[] }): Promise<{ by: Did; at: number } | null> {
  const u = new URL('/revocations', url); u.searchParams.set('tags', statusTag(doc));
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`network node: HTTP ${r.status}`);
  const m = ((await r.json()) as Record<string, Record<string, number> | null>)[statusTag(doc)] ?? {};
  const s = doc.sigs.map(x => x.by).find(by => m[by] !== undefined);
  return s ? { by: s, at: m[s]! } : null;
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

export class ChainClient {
  account: AccountView | null = null;
  /** A snapshot of the notes on connecting (for the wallet). */
  pool: { outputs: { index: number; cm: string; note: unknown }[]; nullifiers: string[] } = { outputs: [], nullifiers: [] };
  /** A snapshot of the list of participants with a passport (for the anonymous limit). */
  members: { index: number; leaf: string }[] = [];
  /** A snapshot of the open shielded deals. */
  pescrows: unknown[] = [];
  height = 0;
  private waiting = new Map<HashId, (r: TxResult) => void>();
  private listeners = new Set<(e: ClientEvent, height: number) => void>();
  private closed = false;
  private constructor(readonly url: string, readonly keys: KeyPair, readonly chain: string, private ws: WebSocket) {}

  get did(): Did { return this.keys.did; }

  private static socket(url: string): WebSocket {
    const u = new URL('/watch', url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocket(u.toString());
  }

  /** Connect to a node and subscribe to one's own account. Ready when the account snapshot has arrived. */
  static connect(url: string, keys: KeyPair, chain: string): Promise<ChainClient> {
    const ws = ChainClient.socket(url);
    const c = new ChainClient(url, keys, chain, ws);
    return new Promise((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify(signWatch(keys, chain)));
      ws.onerror = () => reject(new Error('the node is unavailable'));
      ws.onclose = () => reject(new Error('the node closed the subscription'));
      ws.onmessage = ev => { if (c.receive(String(ev.data)) === 'snapshot') { c.keep(ws); resolve(c); } };
    });
  }

  /** Parse a message from the node: a snapshot or a block's events. */
  private receive(raw: string): 'snapshot' | 'events' {
    const m = JSON.parse(raw) as { t: string; height: number; account?: AccountView; events?: ClientEvent[]; pool?: ChainClient['pool']; members?: ChainClient['members']; pescrows?: unknown[] };
    if (m.t === 'snapshot') {
      // on reconnection the snapshot does not replace what has already been processed: the node will resend what was missed as block events
      if (!this.height) { if (m.pool) this.pool = m.pool; if (m.members) this.members = m.members; if (m.pescrows) this.pescrows = m.pescrows; this.height = m.height; }
      if (m.account) this.account = m.account;
      return 'snapshot';
    }
    this.height = Math.max(this.height, m.height);
    if (m.account) this.account = m.account;
    for (const e of m.events ?? []) {
      if (e.kind === 'tx') { const id = e.id as HashId; const w = this.waiting.get(id); if (w) { this.waiting.delete(id); w({ id, ok: e.ok as boolean, error: (e.error as string | null) ?? null, height: m.height }); } }
      // a subscriber does not break delivery: otherwise the message's other events (operation results) would be lost
      for (const fn of this.listeners) { try { fn(e, m.height); } catch (err) { console.error('a network client subscriber failed:', (err as Error).stack); } }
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
    ws.onmessage = ev => { this.receive(String(ev.data)); };
    ws.onclose = () => { if (!this.closed) this.reconnect(0); };
  }

  private reconnect(attempt: number) {
    if (this.closed) return;
    const since = this.height;
    const ws = ChainClient.socket(this.url);
    let ok = false;
    ws.onopen = () => ws.send(JSON.stringify({ ...(signWatch(this.keys, this.chain) as Record<string, Json>), since }));
    ws.onmessage = ev => { if (this.receive(String(ev.data)) === 'snapshot') { ok = true; this.keep(ws); } };
    // the node is unavailable — the next attempt comes after a growing pause (this restores the connection, it does not check the state)
    ws.onclose = () => { if (!ok && !this.closed) setTimeout(() => this.reconnect(attempt + 1), reconnectPause(attempt + 1)); };
    ws.onerror = () => {};
  }

  on(fn: (e: ClientEvent, height: number) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { this.closed = true; this.ws.onclose = null; this.ws.close(); }

  /** Send an operation. The promise resolves when the operation is in a decided block. */
  async send(type: TxType, body: Json, at?: number): Promise<TxResult> {
    return this.sendTx(signTx(this.keys, { chain: this.chain, type, body, ...(at !== undefined ? { at } : {}) }));
  }

  /** Send a ready operation (for example, an anonymous one signed with a one-time key). */
  async sendTx(tx: Tx): Promise<TxResult> {
    const id = txId(tx);
    const done = new Promise<TxResult>(r => this.waiting.set(id, r));
    const res = await fetch(new URL('/tx', this.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tx) });
    if (!res.ok) { this.waiting.delete(id); const j = await res.json().catch(() => ({})) as { error?: string }; return { id, ok: false, error: j.error ?? `HTTP ${res.status}`, height: this.height }; }
    return done;
  }

  /** Send and require success. */
  async must(type: TxType, body: Json, at?: number): Promise<TxResult> {
    const r = await this.send(type, body, at);
    if (!r.ok) throw new Error(`${type}: ${r.error}`);
    return r;
  }
}

/**
 * Light check of a state leaf without trusting the node (spec 12 §State root): the decision on the block is signed
 * by a quorum of known validators, the root is from this block, the proof matches the root.
 */
export async function provenState(url: string, key: StateKey, trust: { chain: string; validators: Did[] }): Promise<{ height: number; value: Json | null }> {
  const u = new URL('/proof', url); u.searchParams.set('key', JSON.stringify(key));
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`the node did not give a proof: ${r.status}`);
  const a = await r.json() as { block: BlockHeader; commit: Commit; proof: StateProof };
  if (a.block?.chain !== trust.chain || blockId(a.block) !== a.commit?.block || a.commit.height !== a.block.height) throw new Error('the decision is not about this block');
  if (!commitOk(a.commit, trust.validators, trust.chain)) throw new Error('the block is not signed by a quorum of known validators');
  if (JSON.stringify(a.proof?.key) !== JSON.stringify(key) || !verifyStateProof(a.block.state, a.proof)) throw new Error('the proof does not match the state root');
  return { height: a.block.height, value: a.proof.value };
}
