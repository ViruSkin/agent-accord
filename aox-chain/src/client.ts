// Клиент сети: подписывает операции, отправляет узлу и узнаёт итог по подписке — без опроса.
import type { Did, HashId, Json, KeyPair } from 'aox-core';
import { signTx, txId, type Tx, type TxType } from './tx.ts';
import { signWatch } from './node.ts';
import type { AccountView } from './views.ts';

export interface TxResult { id: HashId; ok: boolean; error: string | null; height: number }
export type ClientEvent = Record<string, unknown> & { kind: string };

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
  private constructor(readonly url: string, readonly keys: KeyPair, readonly chain: string, private ws: WebSocket) {}

  get did(): Did { return this.keys.did; }

  /** Подключиться к узлу и подписаться на свой счёт. Готов, когда пришёл снимок счёта. */
  static connect(url: string, keys: KeyPair, chain: string): Promise<ChainClient> {
    const u = new URL('/watch', url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(u.toString());
    const c = new ChainClient(url, keys, chain, ws);
    return new Promise((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify(signWatch(keys, chain)));
      ws.onerror = () => reject(new Error('узел недоступен'));
      ws.onclose = () => reject(new Error('узел закрыл подписку'));
      ws.onmessage = ev => {
        const m = JSON.parse(String(ev.data)) as { t: string; height: number; account?: AccountView; events?: ClientEvent[]; pool?: ChainClient['pool']; members?: ChainClient['members']; pescrows?: unknown[] };
        if (m.pool) c.pool = m.pool;
        if (m.members) c.members = m.members;
        if (m.pescrows) c.pescrows = m.pescrows;
        c.height = m.height;
        if (m.account) c.account = m.account;
        if (m.t === 'snapshot') { resolve(c); return; }
        for (const e of m.events ?? []) {
          if (e.kind === 'tx') { const id = e.id as HashId; const w = c.waiting.get(id); if (w) { c.waiting.delete(id); w({ id, ok: e.ok as boolean, error: (e.error as string | null) ?? null, height: m.height }); } }
          for (const fn of c.listeners) fn(e, m.height);
        }
      };
    });
  }

  on(fn: (e: ClientEvent, height: number) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { this.ws.onclose = null; this.ws.close(); }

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
