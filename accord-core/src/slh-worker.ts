// A thread that makes SLH-DSA signatures: one takes about half a second. See slh.ts.
import { slh_dsa_sha2_256f } from '@noble/post-quantum/slh-dsa.js';
const port = globalThis as unknown as { onmessage: (e: { data: { m: Uint8Array; sk: Uint8Array } }) => void; postMessage(x: unknown): void };
port.onmessage = ({ data: { m, sk } }) => port.postMessage({ sig: slh_dsa_sha2_256f.sign(m, sk) });
