// What a participant keeps of the common history between starts (spec 12 §Node and participants, ADR 0179): every note is read once in a wallet's life
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolOutput } from './state.ts';

/** A place in the note tree without the encrypted note: enough for the tree, the paths and what is computed from the openings of deals. */
export type Brief = Omit<PoolOutput, 'note'>;
export const brief = (o: Brief & { note?: unknown }): Brief => ({ index: o.index, cm: o.cm, ...(o.seen ? { seen: o.seen } : {}) });
/** The outputs in one page of GET /pool. */
export const POOL_PAGE = 500;
/** Our own notes and how far the history has been read for them. */
export interface SavedWallet { scanned: number; notes: { value: number; currency: string; rho: string; cm: string; index: number; /** kept by a light wallet: nobody else tells it */ spent?: true; low?: string[] }[] }
/** What a light wallet keeps of the network: how far it has heard of its groups, and which deals it asks for together with each of its own (always the same ones). */
export interface SavedLight { heard: number; time: number; hide: Record<string, string[]> }

/** The files: pool.jsonl — a header with the network's name, then outputs and nullifiers in order; wallet-….json — the notes of each wallet. */
export class PoolStore {
  readonly outputs: Brief[] = [];
  readonly nullifiers: string[] = [];
  private readonly path: string;
  constructor(private readonly dir: string, private readonly chain: string, /** nothing of the common history is kept */ readonly light = false) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'pool.jsonl');
    if (light) return;
    if (!this.read()) this.reset();
  }
  /** false — there is no history of this network here. What was written only in part is cut off: the node gives it again. */
  private read(): boolean {
    if (!existsSync(this.path)) return false;
    const raw = readFileSync(this.path);
    let at = 0;
    const line = () => { const end = raw.indexOf(10, at); if (end < 0) return null; const s = raw.toString('utf8', at, end); return { s, next: end + 1 }; };
    try {
      const head = line();
      if (!head || (JSON.parse(head.s) as { chain?: string }).chain !== this.chain) return false;
      at = head.next;
      for (let l; (l = line()); at = l.next) {
        const x = JSON.parse(l.s) as { o?: Brief[]; n?: string[] };
        if (!x.o || !x.n || x.o.some((o, i) => o.index !== this.outputs.length + i)) break;
        for (const o of x.o) this.outputs.push(o);
        for (const n of x.n) this.nullifiers.push(n);
      }
    } catch { /* a damaged line: everything before it is whole */ }
    if (at < raw.length) truncateSync(this.path, at);
    return at > 0;
  }
  /** Start from nothing: the history kept here is not the network's. */
  reset() { this.outputs.length = 0; this.nullifiers.length = 0; writeFileSync(this.path, JSON.stringify({ chain: this.chain }) + '\n', { mode: 0o600 }); }
  add(outputs: Brief[], nullifiers: string[]) {
    if (!outputs.length && !nullifiers.length) return;
    appendFileSync(this.path, JSON.stringify({ o: outputs, n: nullifiers }) + '\n');
  }
  private file(owner: string) { return join(this.dir, `wallet-${owner.slice(2, 34)}.json`); }
  wallet(owner: string): SavedWallet | null {
    try { const w = JSON.parse(readFileSync(this.file(owner), 'utf8')) as SavedWallet; return Number.isSafeInteger(w.scanned) && Array.isArray(w.notes) ? w : null; } catch { return null; }
  }
  private write(f: string, x: unknown) { writeFileSync(f + '.tmp', JSON.stringify(x), { mode: 0o600 }); renameSync(f + '.tmp', f); }
  saveWallet(owner: string, w: SavedWallet) { this.write(this.file(owner), w); }
  /** Of this network only: the places and deals of another one mean nothing here. */
  lightState(): SavedLight { try { const x = JSON.parse(readFileSync(join(this.dir, 'light.json'), 'utf8')) as SavedLight & { chain: string }; if (x.chain === this.chain) return { heard: x.heard, time: x.time, hide: x.hide }; } catch { /* none yet */ } return { heard: 0, time: 0, hide: {} }; }
  saveLight(x: SavedLight) { this.write(join(this.dir, 'light.json'), { chain: this.chain, ...x }); }
}
