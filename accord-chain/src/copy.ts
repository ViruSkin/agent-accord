// A copy of a wallet in a storage (spec 12 §Light wallet, spec 13, ADR 0180): whoever has lost the device gets everything back with the keys alone.
// The storage sees the size and the time of a copy and nothing else.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { atTime, getBlob, keepTrying, listBlobs, putBlob, readJson, releaseBlob, utf8, writeFileAtomic, writeJson, type Did, type HashId, type KeyPair } from 'accord-core';
import type { Party } from './party.ts';

export interface StorageAt { did: Did; url: string }
interface Copy { v: 0; n: number; at: number; files: Record<string, string> }
interface Kept { n: number; blob: HashId; until: string; storage: Did }
/** The size says little about how much there is inside. */
const STEP = 16 * 1024;
const TERM_MS = 365 * 86_400_000;
const keyOf = (secret: Uint8Array) => crypto.subtle.importKey('raw', hmac(sha256, secret, utf8('accord/wallet-copy/v0')) as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);

async function lock(c: Copy, keys: KeyPair): Promise<Uint8Array> {
  const z = gzipSync(JSON.stringify(c)), plain = new Uint8Array(Math.ceil((z.length + 4) / STEP) * STEP), nonce = crypto.getRandomValues(new Uint8Array(12));
  new DataView(plain.buffer).setUint32(0, z.length); plain.set(z, 4);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await keyOf(keys.secretKey), plain));
  return Buffer.concat([nonce, ct]);
}
/** null — not a copy of this wallet. A copy made before the keys were replaced opens with the former ones. */
async function unlock(b: Uint8Array, keys: KeyPair): Promise<Copy | null> {
  for (const k of [keys.secretKey, ...keys.previous]) try {
    const p = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, await keyOf(k), b.slice(12)));
    const c = JSON.parse(gunzipSync(p.subarray(4, 4 + new DataView(p.buffer).getUint32(0))).toString('utf8')) as Copy;
    return c.v === 0 && Number.isSafeInteger(c.n) && !!c.files ? c : null;
  } catch { /* another key */ }
  return null;
}
const OWN = 'copy.json';
/** What cannot be computed from the keys: the deals with their one-time keys, the notes. The common history of the network is not copied. */
function filesOf(dir: string, pick: (file: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) if (e.isFile() && e.name.endsWith('.json') && e.name !== OWN) { const f = join(e.parentPath, e.name), name = relative(dir, f); if (pick(name)) out[name] = readFileSync(f, 'utf8'); }
  return out;
}

/** A wider copy: of the folder the party's own one lies in. pick — which of its JSON files; the keys themselves MUST NOT be among them. */
export interface CopyOf { root: string; pick: (file: string) => boolean }

/** Keeps the copy of a party up to date: after every change, one upload at a time. */
export class WalletCopy {
  private dirty = false;
  private running: { first: Promise<void>; stop(): void } | null = null;
  private idle: (() => void)[] = [];
  private off: () => void;
  private renew = () => {};
  private stopped = false;
  constructor(private readonly party: Party, private readonly storage: StorageAt, private readonly onError: (e: Error) => void = e => console.error(`the copy of the wallet: ${e.message}`), private readonly of: CopyOf = { root: party.dir, pick: () => true }) {
    this.off = party.onChange(() => this.touch());
    this.touch();
  }
  private get file() { return join(this.of.root, OWN); }
  /** The last copy the storage has confirmed. */
  last(): Kept | null { return readJson<Kept | null>(this.file, null); }
  /** Something besides the party has changed. */
  touch() {
    this.dirty = true;
    if (this.running || this.stopped) return;
    // what changes together goes together
    const run = this.running = keepTrying(async () => { await Promise.resolve(); while (this.dirty && !this.stopped) { this.dirty = false; try { await this.put(); } catch (e) { this.dirty = true; throw e; } } this.running = null; for (const f of this.idle.splice(0)) f(); }, { onError: this.onError });
    void run.first;
  }
  private async put() {
    const was = this.last(), { did, url } = this.storage, n = (was?.n ?? 0) + 1;
    const r = await putBlob(url, this.party.keys, did, await lock({ v: 0, n, at: Date.now(), files: filesOf(this.of.root, this.of.pick) }, this.party.keys), new Date(Date.now() + TERM_MS));
    writeJson(this.file, { n, blob: r.blob, until: r.until, storage: did });
    // the former one goes only after the new one is there
    if (was && was.storage === did) await releaseBlob(url, this.party.keys, did, was.blob).catch(() => {});
    this.renew();
    this.renew = atTime((Date.now() + Date.parse(r.until)) / 2, () => this.touch(), { unref: true });
  }
  /** Everything up to now is in the storage. */
  saved(): Promise<void> { return this.running ? new Promise(r => this.idle.push(r)) : Promise.resolve(); }
  stop() { this.stopped = true; this.off(); this.renew(); this.running?.stop(); for (const f of this.idle.splice(0)) f(); }

  /** Before Party.open: put the newest copy the storage has into the folder. false — there is none for these keys: then Party.restore reads the network. */
  static async restore(dir: string, keys: KeyPair, s: StorageAt): Promise<boolean> {
    let best: { c: Copy; x: { blob: HashId; until: string } } | null = null;
    for (const x of await listBlobs(s.url, keys, s.did)) {
      if ((x.size - 28) % STEP) continue;                                    // 28 — the nonce and the tag
      const b = await getBlob(s.url, x.blob).catch(() => null), c = b && await unlock(b, keys);
      if (c && (!best || c.n > best.c.n)) best = { c, x };
    }
    if (!best) return false;
    for (const [name, text] of Object.entries(best.c.files)) {
      const f = join(dir, name);
      if (relative(dir, f).startsWith('..')) throw new Error('the copy names a file outside the folder');
      if (existsSync(f)) throw new Error(`there is a wallet in this folder already: ${name}`);
    }
    for (const [name, text] of Object.entries(best.c.files)) {
      const f = join(dir, name);
      mkdirSync(dirname(f), { recursive: true }); writeFileAtomic(f, utf8(text));
    }
    writeJson(join(dir, OWN), { n: best.c.n, blob: best.x.blob, until: best.x.until, storage: s.did });
    return true;
  }
}
