// The signature of a root key set outside the main thread, where the platform has threads: otherwise an accreditor or a bank with many subscribers
// answers nobody while it signs an event for each of them.
import { slh_dsa_sha2_256f } from '@noble/post-quantum/slh-dsa.js';

type Job = { m: Uint8Array; sk: Uint8Array; done: (sig: Uint8Array) => void };
/** One signature at a time; the urgent ones first: an event for everybody does not wait for those who have just subscribed. */
const waiting: { urgent: Job[]; usual: Job[] } = { urgent: [], usual: [] };
let worker: Worker | null | undefined, now: Job | null = null;
const here = (j: Job) => j.done(slh_dsa_sha2_256f.sign(j.m, j.sk));
/** No thread, or it has failed: what is waiting is signed here. */
function failed() { worker = null; for (const j of [...(now ? [now] : []), ...waiting.urgent.splice(0), ...waiting.usual.splice(0)]) here(j); now = null; }
function take() {
  const w = worker as Worker & { ref?(): void; unref?(): void };
  now = waiting.urgent.shift() ?? waiting.usual.shift() ?? null;
  if (now) { w.ref?.(); w.postMessage({ m: now.m, sk: now.sk }); } else w.unref?.();
}
function thread(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    const w = new Worker(new URL('./slh-worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = e => { const j = now; take(); j?.done((e.data as { sig: Uint8Array }).sig); };
    w.onerror = failed;
    return worker = w;
  } catch { return worker = null; }
}
export function slhSignApart(m: Uint8Array, sk: Uint8Array, urgent = false): Promise<Uint8Array> {
  return new Promise(done => {
    const j = { m, sk, done };
    if (!thread()) return here(j);
    waiting[urgent ? 'urgent' : 'usual'].push(j);
    if (!now) take();
  });
}
