// Blocks of the network for the screen (a demonstration, outside the protocol). A block is given as any stranger reads it from a node: one-time keys, conditions,
// hashes. Beside it, in `seen`, is what the sides themselves know: who holds the key and how much money it is. The network has none of it.
import type { Did, Json } from 'accord-core';
import { blockId, txId, type ChainNode, type Party } from '../../accord-chain/src/index.ts';

const NOTHING = /^0x0+$/;
/** Proofs, signatures and ciphertext take tens of kilobytes: only their beginning and size are shown. */
const short = (x: Json): Json => typeof x === 'string' ? (x.length > 200 ? `${x.slice(0, 20)}… (${x.length} characters)` : x)
  : Array.isArray(x) ? x.map(short) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, short(v as Json)])) : x;

interface Seen { who?: Did; /** A claim: how much the claimant got and how much of the line went back to whoever had put it in. */ paid?: number; rest?: number; currency?: string }

export function blocksForScreen(node: ChainNode, parties: Map<Did, Party>, say: (body: Json) => void): () => void {
  const holder = (escrow: string, key: Did): [Did, Party] | null => {
    for (const [did, p] of parties) { try { if (p.keyFor(escrow).did === key) return [did, p]; } catch { /* not a side of it */ } }
    return null;
  };
  return node.onBlock((b, events, results) => {
    const txs = b.txs.map((tx, i) => {
      const body = tx.body as Record<string, Json>, seen: Seen = {};
      const escrow = String(body.escrow ?? (body.fact as { agreement?: string } | undefined)?.agreement ?? '');
      const side = escrow ? holder(escrow, tx.from) : null, inputs = (body.inputs ?? {}) as { mode?: number; src_cm?: string };
      if (side) {
        const [did, p] = side; seen.who = did;
        const cap = (line: number) => p.openingAt(escrow, line) ?? p.opening(escrow, line);
        if (tx.type === 'shield.escrow.claim') {
          const line = Number(body.line), o = cap(line);
          if (o) {
            const part = inputs.mode === 0 && inputs.src_cm && !NOTHING.test(inputs.src_cm) ? p.amount(inputs.src_cm)?.value : o.cap;
            if (part !== undefined) { seen.paid = Math.min(part, o.cap); seen.rest = o.cap - seen.paid; seen.currency = o.currency; }
          }
        }
      } else if (parties.has(tx.from)) seen.who = tx.from;
      const r = results[i] as { ok?: boolean; error?: string | null } | undefined;
      return { id: txId(tx), type: tx.type, from: tx.from, at: tx.at, bytes: JSON.stringify(tx).length, ok: r?.ok !== false, error: r?.error ?? null, body: short(tx.body as Json), seen } as unknown as Json;
    });
    const deals = events.flatMap(e => e.kind === 'pescrow' && ['opened', 'deposit', 'released', 'refundable', 'claimed', 'moved', 'closed'].includes(String(e.change.kind))
      ? [{ escrow: e.id, kind: String(e.change.kind), ...(e.change.index === undefined ? {} : { line: e.change.index }),
        ...(e.change.lines ? { lines: (e.change.lines as { index: number; payout: number; funder: string }[]).map(l => ({ index: l.index, payout: l.payout, funder: l.funder })) } : {}),
        ...(e.change.closure ? { closure: e.change.closure } : {}) } as Json] : []);
    say({ height: b.height, id: blockId(b), prev: b.prev, time: b.time, proposer: b.proposer, state: b.state, random: b.random, txs, deals } as unknown as Json);
  });
}
