// Маяк сети (spec 12 §Маяк): id первого решённого блока со временем не раньше T. До срока его не знает никто, после —
// одинаков для всех и проверяется по подписям валидаторов. Источник случайности для проверок «по сроку» (ADR 0056).
import type { Did } from 'accord-core';
import { blockId, commitOk, type Block, type Commit } from './block.ts';

export interface Beacon { chain: string; height: number; time: number; id: string }

/** Маяк на срок at: проверен кворум валидаторов, блок — первый не раньше at (предыдущий блок — раньше). wait — дождаться. */
export async function beaconAt(url: string, at: number, o: { chain: string; validators: Did[]; wait?: boolean }): Promise<Beacon | null> {
  const res = await fetch(`${url}/beacon?at=${at}${o.wait ? '&wait=1' : ''}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`маяк: HTTP ${res.status}`);
  const r = await res.json() as { prev: Block | null; block: Block; commit: Commit };
  const id = blockId(r.block);
  if (r.commit.block !== id || r.commit.height !== r.block.height || !commitOk(r.commit, o.validators, o.chain)) throw new Error('маяк: блок не подписан кворумом валидаторов');
  if (r.block.chain !== o.chain || r.block.time < at) throw new Error('маяк: блок не той сети или раньше срока');
  if (r.block.height > 1) {
    if (!r.prev || blockId(r.prev) !== r.block.prev || r.prev.time >= at) throw new Error('маяк: блок не первый после срока');
  }
  return { chain: o.chain, height: r.block.height, time: r.block.time, id };
}
