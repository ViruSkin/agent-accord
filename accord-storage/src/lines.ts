// A JSONL file of journal places (a mirror, its sealed copies) with an index in memory: a page is read from its place in the file,
// not by parsing the whole journal for every reader.
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { writeFileAtomic } from 'accord-core';

interface Row { seq: number; at: number; bytes: number }
const line = (e: unknown) => Buffer.from(JSON.stringify(e) + '\n');

export class SeqFile<T extends { seq: number }> {
  private rows: Row[] | null = null;
  private seqs = new Set<number>();
  constructor(readonly path: string) {}

  /** The size of the file: this is what counts against the owner's quota. */
  get bytes(): number { const r = this.index().at(-1); return r ? r.at + r.bytes : 0; }
  has(seq: number): boolean { this.index(); return this.seqs.has(seq); }

  private index(): Row[] {
    const size = existsSync(this.path) ? statSync(this.path).size : 0;
    const known = this.rows?.at(-1);
    // the file is not what we wrote (changed by hand, restored from a copy) — the index is built anew
    if (this.rows && (known ? known.at + known.bytes : 0) === size) return this.rows;
    this.rows = []; this.seqs = new Set();
    if (!size) return this.rows;
    const data = readFileSync(this.path);
    let at = 0;
    for (let end = data.indexOf(10); end >= 0; at = end + 1, end = data.indexOf(10, at)) this.put({ seq: (JSON.parse(data.toString('utf8', at, end)) as T).seq, at, bytes: end + 1 - at });
    // a line torn by a crash is not part of the journal: cut it off, or the next one would be glued to it
    if (at < data.length) writeFileAtomic(this.path, data.subarray(0, at));
    return this.rows;
  }
  private put(r: Row) { this.rows!.push(r); this.seqs.add(r.seq); }

  append(entries: T[]): void {
    let at = this.bytes;
    const ls = entries.map(line);
    appendFileSync(this.path, Buffer.concat(ls), { mode: 0o600 });
    entries.forEach((e, i) => { this.put({ seq: e.seq, at, bytes: ls[i]!.length }); at += ls[i]!.length; });
  }
  rewrite(entries: T[]): void { writeFileAtomic(this.path, Buffer.concat(entries.map(line))); this.rows = null; }
  remove(): void { rmSync(this.path, { force: true }); this.rows = null; }

  /** The entries at places [from, to), in portions of about budget bytes. */
  *portions(from: number, to: number, budget: number): Generator<T[]> {
    const rows = this.index().filter(r => r.seq >= from && r.seq < to);
    if (!rows.length) return;
    const fd = openSync(this.path, 'r');
    try {
      let batch: T[] = [], size = 0;
      for (const r of rows) {
        if (batch.length && size + r.bytes > budget) { yield batch; batch = []; size = 0; }
        const b = Buffer.alloc(r.bytes);
        readSync(fd, b, 0, r.bytes, r.at);
        batch.push(JSON.parse(b.toString('utf8')) as T); size += r.bytes;
      }
      yield batch;
    } finally { closeSync(fd); }
  }
  read(from = 0, to = Infinity): T[] { return [...this.portions(from, to, Infinity)].flat(); }
}
