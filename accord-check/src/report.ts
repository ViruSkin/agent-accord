// What was checked and what came of it.
export type Level = 'MUST' | 'SHOULD';
export interface Result { group: string; name: string; section: string; level: Level; outcome: 'pass' | 'fail' | 'skip'; detail: string | null }
export class Report {
  readonly results: Result[] = [];
  constructor(private readonly on: (r: Result) => void = () => {}) {}
  private put(r: Result) { this.results.push(r); this.on(r); }
  skip(group: string, name: string, section: string, why: string) { this.put({ group, name, section, level: 'MUST', outcome: 'skip', detail: why }); }
  /** fn throws: failed, with the reason. The result is what fn returned, or null. */
  async check<T>(group: string, name: string, section: string, fn: () => T | Promise<T>, level: Level = 'MUST'): Promise<T | null> {
    try { const x = await fn(); this.put({ group, name, section, level, outcome: 'pass', detail: null }); return x; }
    catch (e) { this.put({ group, name, section, level, outcome: 'fail', detail: (e as Error).message }); return null; }
  }
  count(outcome: Result['outcome'], level?: Level) { return this.results.filter(r => r.outcome === outcome && (!level || r.level === level)).length; }
  /** Conforms: nothing that is a MUST has failed. */
  get ok() { return this.count('fail', 'MUST') === 0; }
}
export function need(cond: unknown, why: string): asserts cond { if (!cond) throw new Error(why); }
