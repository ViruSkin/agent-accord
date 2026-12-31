// The signature of a root key set outside the main thread, where the platform has threads: otherwise an accreditor or a bank with many subscribers
// answers nobody while it signs an event for each of them.
import { slh_dsa_sha2_256f } from '@noble/post-quantum/slh-dsa.js';

type Job = { m: Uint8Array; sk: Uint8Array; done: (sig: Uint8Array) => void };
const jobs = new Map<number, Job>();
let worker: Worker | null | undefined, next = 0;
/** No thread, or it has failed: what is waiting is signed here. */
function here() { worker = null; for (const j of jobs.values()) j.done(slh_dsa_sha2_256f.sign(j.m, j.sk)); jobs.clear(); }
function thread(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    const w = new Worker(new URL('./slh-worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = e => { const { id, sig } = e.data as { id: number; sig: Uint8Array }; jobs.get(id)?.done(sig); jobs.delete(id); if (!jobs.size) (w as { unref?(): void }).unref?.(); };
    w.onerror = here;
    return worker = w;
  } catch { return worker = null; }
}
export function slhSignApart(m: Uint8Array, sk: Uint8Array): Promise<Uint8Array> {
  const w = thread();
  if (!w) return Promise.resolve(slh_dsa_sha2_256f.sign(m, sk));
  return new Promise(done => { const id = next++; jobs.set(id, { m, sk, done }); (w as { ref?(): void }).ref?.(); w.postMessage({ id, m, sk }); });
}
