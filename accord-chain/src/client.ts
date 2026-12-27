// Клиент сети: подписывает операции, отправляет узлу и узнаёт итог по подписке — без опроса.
import { useTag, holdingTag, statusTag, type AuditTag, type Did, type HashId, type Json, type KeyPair, type UnsignedDocument } from 'accord-core';
import { signTx, txId, type Tx, type TxType } from './tx.ts';
import { signWatch } from './node.ts';
import { blockId, commitOk, type Block, type BlockHeader, type Commit } from './block.ts';
import { verifyStateProof, type StateKey, type StateProof } from './merkle.ts';
import type { AccountView } from './views.ts';
import type { AuditConfig, AuditCopy } from './state.ts';

export interface TxResult { id: HashId; ok: boolean; error: string | null; height: number }
export type ClientEvent = Record<string, unknown> & { kind: string };

/** Какие метки погашения документов уже есть в сети: когда и кем. Разовый запрос к узлу перед решением. */
export async function documentUses(url: string, tags: HashId[]): Promise<Record<string, { at: number; by: Did } | null>> {
  const u = new URL('/uses', url); u.searchParams.set('tags', tags.join(','));
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`узел сети: HTTP ${r.status}`);
  return await r.json() as Record<string, { at: number; by: Did } | null>;
}

/**
 * Сколько раз документ уже погашен и когда можно следующий раз (по часам сети). next = null — погашен весь.
 * Сеть всё равно проверит сама: повтор метки и слишком раннее погашение она не примет.
 */
export async function documentUseState(url: string, doc: UnsignedDocument): Promise<{ used: number; count: number; next: number | null; ready_at: number }> {
  const count = doc.uses?.count ?? 0;
  if (!count) throw new Error('документ не гасится');
  const tags = Array.from({ length: count }, (_, i) => useTag(doc, i));
  const m = await documentUses(url, tags);
  let used = 0;
  while (used < count && m[tags[used]!]) used++;
  if (used === count) return { used, count, next: null, ready_at: Number.POSITIVE_INFINITY };
  return { used, count, next: used, ready_at: used === 0 ? 0 : m[tags[used - 1]!]!.at + doc.uses!.interval_ms };
}

/** Кто держит передаваемый документ сейчас: одноразовый ключ владельца, число передач и предел. null — не зарегистрирован. */
/** issuer — выдавший (подписант документа): регистрация действует только его; чужая по той же метке не в счёт. */
export async function documentHolding(url: string, doc: UnsignedDocument, issuer: Did): Promise<{ holder: Did; hops: number; max: number; issuer: Did; at: number } | null> {
  const u = new URL('/holding', url); u.searchParams.set('tag', holdingTag(doc)); u.searchParams.set('issuer', issuer);
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`узел сети: HTTP ${r.status}`);
  return await r.json() as { holder: Did; hops: number; max: number; issuer: Did; at: number } | null;
}

/**
 * Отозван ли документ (ADR 0039): кто и когда отзывал по его метке статуса. Отзывом считается только отзыв одного из
 * подписавших (signers) — чужая запись по той же метке ничего не значит. Разовый запрос к узлу в момент проверки;
 * дальше — событие document в подписке, без опроса.
 */
export async function documentRevocation(url: string, doc: UnsignedDocument & { sigs: { by: Did }[] }): Promise<{ by: Did; at: number } | null> {
  const u = new URL('/revocations', url); u.searchParams.set('tags', statusTag(doc));
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`узел сети: HTTP ${r.status}`);
  const m = ((await r.json()) as Record<string, Record<string, number> | null>)[statusTag(doc)] ?? {};
  const s = doc.sigs.map(x => x.by).find(by => m[by] !== undefined);
  return s ? { by: s, at: m[s]! } : null;
}
/** Тело операции document.revoke. */
export const documentRevokeBody = (doc: UnsignedDocument): Json => ({ tag: statusTag(doc) });

/** Тело операции document.use для n-го погашения: метка и, начиная со второго, ссылка на предыдущее с интервалом. */
export const documentUseBody = (doc: UnsignedDocument, n: number): Json =>
  ({ tag: useTag(doc, n), ...(n > 0 ? { after: { tag: useTag(doc, n - 1), ms: doc.uses?.interval_ms ?? 0 } } : {}) });

/** Органы аудита сети (null — сеть копий не требует). spec 11 */
export async function auditConfig(url: string): Promise<AuditConfig | null> {
  const r = await fetch(new URL('/audit', url));
  if (!r.ok) throw new Error(`узел: HTTP ${r.status}`);
  return await r.json() as AuditConfig | null;
}
/** Метки копий за период [from, to): по ним ищут операции человека (spec 11 §Поиск по человеку). */
export async function auditTags(url: string, o: { from?: number; to?: number } = {}): Promise<{ tx: HashId; at: number; tag: Record<string, AuditTag> }[]> {
  const u = new URL('/audit/tags', url);
  if (o.from !== undefined) u.searchParams.set('from', String(o.from));
  if (o.to !== undefined) u.searchParams.set('to', String(o.to));
  const r = await fetch(u);
  if (!r.ok) throw new Error(`узел: HTTP ${r.status}`);
  return await r.json() as { tx: HashId; at: number; tag: Record<string, AuditTag> }[];
}
/** Копии операций для аудита: по сделке или по id операций. Открыть их могут только органы вместе. */
export async function auditCopies(url: string, scope: { escrow?: string; txs?: string[] }): Promise<AuditCopy[]> {
  const u = new URL('/audit', url);
  if (scope.escrow) u.searchParams.set('escrow', scope.escrow);
  if (scope.txs?.length) u.searchParams.set('tx', scope.txs.join(','));
  const r = await fetch(u);
  if (!r.ok) throw new Error(`узел: HTTP ${r.status}`);
  return await r.json() as AuditCopy[];
}

export class ChainClient {
  account: AccountView | null = null;
  /** Снимок закрытых записей при подключении (для кошелька). */
  pool: { outputs: { index: number; cm: string; note: unknown }[]; nullifiers: string[] } = { outputs: [], nullifiers: [] };
  /** Снимок списка участников с паспортом (для анонимного лимита). */
  members: { index: number; leaf: string }[] = [];
  /** Снимок открытых закрытых сделок. */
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

  /** Подключиться к узлу и подписаться на свой счёт. Готов, когда пришёл снимок счёта. */
  static connect(url: string, keys: KeyPair, chain: string): Promise<ChainClient> {
    const ws = ChainClient.socket(url);
    const c = new ChainClient(url, keys, chain, ws);
    return new Promise((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify(signWatch(keys, chain)));
      ws.onerror = () => reject(new Error('узел недоступен'));
      ws.onclose = () => reject(new Error('узел закрыл подписку'));
      ws.onmessage = ev => { if (c.receive(String(ev.data)) === 'snapshot') { c.keep(ws); resolve(c); } };
    });
  }

  /** Разобрать сообщение узла: снимок или события блока. */
  private receive(raw: string): 'snapshot' | 'events' {
    const m = JSON.parse(raw) as { t: string; height: number; account?: AccountView; events?: ClientEvent[]; pool?: ChainClient['pool']; members?: ChainClient['members']; pescrows?: unknown[] };
    if (m.t === 'snapshot') {
      // при переподключении снимок не заменяет то, что уже разобрано: пропущенное узел дошлёт событиями блоков
      if (!this.height) { if (m.pool) this.pool = m.pool; if (m.members) this.members = m.members; if (m.pescrows) this.pescrows = m.pescrows; this.height = m.height; }
      if (m.account) this.account = m.account;
      return 'snapshot';
    }
    this.height = Math.max(this.height, m.height);
    if (m.account) this.account = m.account;
    for (const e of m.events ?? []) {
      if (e.kind === 'tx') { const id = e.id as HashId; const w = this.waiting.get(id); if (w) { this.waiting.delete(id); w({ id, ok: e.ok as boolean, error: (e.error as string | null) ?? null, height: m.height }); } }
      // подписчик не ломает доставку: иначе остальные события этого сообщения (итоги операций) потерялись бы
      for (const fn of this.listeners) { try { fn(e, m.height); } catch (err) { console.error('подписчик клиента сети упал:', (err as Error).stack); } }
    }
    return 'events';
  }

  /**
   * Держать подписку: оборвалась не по нашей воле — сразу подключиться снова и сказать узлу, до какого блока
   * всё получено; события пропущенных блоков (итоги операций, записи кошелька, сделки) узел дошлёт сам.
   */
  private keep(ws: WebSocket) {
    this.ws = ws;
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
    // узел недоступен — следующая попытка с растущей паузой (это восстановление связи, не проверка состояния)
    ws.onclose = () => { if (!ok && !this.closed) setTimeout(() => this.reconnect(attempt + 1), Math.min(5000, 200 * 2 ** attempt)); };
    ws.onerror = () => {};
  }

  on(fn: (e: ClientEvent, height: number) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { this.closed = true; this.ws.onclose = null; this.ws.close(); }

  /** Отправить операцию. Обещание исполняется, когда операция попала в решённый блок. */
  async send(type: TxType, body: Json, at?: number): Promise<TxResult> {
    return this.sendTx(signTx(this.keys, { chain: this.chain, type, body, ...(at !== undefined ? { at } : {}) }));
  }

  /** Отправить готовую операцию (например, подписанную одноразовым ключом — анонимную). */
  async sendTx(tx: Tx): Promise<TxResult> {
    const id = txId(tx);
    const done = new Promise<TxResult>(r => this.waiting.set(id, r));
    const res = await fetch(new URL('/tx', this.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tx) });
    if (!res.ok) { this.waiting.delete(id); const j = await res.json().catch(() => ({})) as { error?: string }; return { id, ok: false, error: j.error ?? `HTTP ${res.status}`, height: this.height }; }
    return done;
  }

  /** Отправить и потребовать успеха. */
  async must(type: TxType, body: Json, at?: number): Promise<TxResult> {
    const r = await this.send(type, body, at);
    if (!r.ok) throw new Error(`${type}: ${r.error}`);
    return r;
  }
}

/**
 * Лёгкая проверка листа состояния без доверия к узлу (spec 12 §Корень состояния): решение по блоку подписано
 * кворумом известных валидаторов, корень — из этого блока, доказательство сходится с корнем.
 */
export async function provenState(url: string, key: StateKey, trust: { chain: string; validators: Did[] }): Promise<{ height: number; value: Json | null }> {
  const u = new URL('/proof', url); u.searchParams.set('key', JSON.stringify(key));
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`узел не дал доказательства: ${r.status}`);
  const a = await r.json() as { block: BlockHeader; commit: Commit; proof: StateProof };
  if (a.block?.chain !== trust.chain || blockId(a.block) !== a.commit?.block || a.commit.height !== a.block.height) throw new Error('решение не о этом блоке');
  if (!commitOk(a.commit, trust.validators, trust.chain)) throw new Error('блок не подписан кворумом известных валидаторов');
  if (JSON.stringify(a.proof?.key) !== JSON.stringify(key) || !verifyStateProof(a.block.state, a.proof)) throw new Error('доказательство не сходится с корнем состояния');
  return { height: a.block.height, value: a.proof.value };
}
