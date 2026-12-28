// Human-readable view of hits: generic, with no knowledge of a particular schema.
import type { Hit } from './agent.ts';
import type { Json } from 'accord-core';

const isObj = (x: unknown): x is Record<string, Json> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Short description of a record: the first string fields and the variant attributes. */
export function describeHit(h: Hit): string {
  const body = h.record.body as Record<string, Json>;
  const rt = h.schema.body.record_types[h.record.type];
  const strings = Object.entries(rt?.fields ?? {}).filter(([k, f]) => (f.type === 'string' || f.type === 'text') && typeof body[k] === 'string').slice(0, 2).map(([k]) => body[k]);
  const vf = rt?.variants?.field;
  const variants = vf && Array.isArray(body[vf]) ? (body[vf] as Json[]).filter((_, i) => h.variants.includes(i)) : [];
  const vtxt = variants.map(v => isObj(v) ? Object.entries(v).filter(([, x]) => typeof x !== 'object' || x === null || !Array.isArray(x)).map(([k, x]) => `${k}=${isObj(x) ? Object.entries(x).map(([a, b]) => a + ':' + b).join(' ') : x}`).join(', ') : '').join(' | ');
  const who = h.context.map(c => (c.body as Record<string, Json>).name).find(n => typeof n === 'string') ?? h.author.slice(0, 20) + '…';
  return `${strings.join(' — ')}  @ ${who}${h.distance_m !== null ? ` (${(h.distance_m / 1000).toFixed(1)} km)` : ''}${vtxt ? '\n    ' + vtxt : ''}`;
}
