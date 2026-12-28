// Example: a classifieds board (ADR 0018) — an indexer with its own rules on top of the board schema. Listings live in
// their authors' journals; the board keeps copies and decides what to accept and what to show:
//   — limits by passport anchor (sphere board): however many accounts one person has, it is one anchor and one limit;
//   — a listing deposit (bond/v0): a closed deal 'author ↔ board ↔ arbiter'; while the deposit is locked, the listing
//     is visible; complaints about a listing go to the board, an arbiter decides the dispute — if the author loses, the board gets the deposit and the listing is taken down;
//   — one object anchor (the item's number) — one active listing per person.
// The board can run inside an indexer (as here) or as a separate node — the rules are the same.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did, Json, MessageHandler, SignedRecord } from 'accord-core';
import { Indexer, useAdmission, type AdmissionRules, type AdmissionHooks } from '../../src/index.ts';
import type { Party } from '../../../accord-chain/src/index.ts';
import { LISTING, type Listing, type BoardRules } from '../../../accord-agent/examples/board/profile.ts';
import { BondDesk } from '../bond/bond-desk.ts';

export interface BoardFile { name: string; rules: BoardRules }

export class Board {
  readonly bonds: BondDesk;
  constructor(readonly ix: Indexer, readonly party: Party, readonly rules: BoardRules, readonly o: { chains: Did[] }) {
    this.bonds = new BondDesk(ix, party, { deposit: rules.deposit, term_ms: rules.listing_ms, arbiter_fee_max: rules.arbiter_fee_max }, {
      chains: o.chains, name: 'board-bond', rules: rules as unknown as Json,
      what: w => typeof (w as { listing?: unknown } | null)?.listing === 'string' && (w as { listing: string }).listing ? null : 'what: { listing: listing code }',
      bondOf: about => { for (const p of ix.participants()) { const c = ix.copies(p.did).find(x => x.id === about); if (c?.record.type === LISTING) return (c.record.body as unknown as Listing).deposit; } return null; },
    });
  }

  /** Listing admission rules — the indexer's general mechanism (spec 03 §Admission rules): per-person limits by the board anchor. */
  admission(): AdmissionRules[] {
    return [{ type: LISTING, anchor: 'board', key: 'code', active: this.rules.max_active, per_hour: this.rules.max_per_hour, unique: 'object',
      bond: { field: 'deposit', deposit: this.rules.deposit } }];
  }
  hooks(): AdmissionHooks {
    const body = (r: SignedRecord) => r.body as unknown as Listing;
    return { live: r => body(r).status === 'active' && Date.parse(body(r).until) > Date.now(), closing: r => body(r).status === 'closed', bonds: this.bonds };
  }
  /** Publish the rules in the board's journal and admit records by them. */
  use(): Promise<void> { return useAdmission(this.ix, this.admission(), this.hooks()); }

  handlers(): Record<string, MessageHandler> { return this.bonds.handlers(); }
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { startServer } = await import('../../src/index.ts');
  const { Party: P } = await import('../../../accord-chain/src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, file: { type: 'string' } } });
  if (!o.data || !o.chain?.includes('=') || !o['chain-id']) { console.error('required: --data <indexer folder> --chain <network did>=<node url> --chain-id <network name> [--file board.json]'); process.exit(2); }
  const f = JSON.parse(readFileSync(o.file ?? new URL('./board.json', import.meta.url).pathname, 'utf8')) as BoardFile;
  const ix = await Indexer.open(o.data);
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  const party = await P.open({ dir: join(o.data, 'chain'), keys: ix.keys, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const board = new Board(ix, party, f.rules, { chains: [chainDid] });
  await board.use();
  const s = await startServer(ix, Number(o.port ?? 7360), o.host ?? '127.0.0.1', { extra: board.handlers() });
  console.log(`board ${f.name} (${ix.did}) is listening on http://${s.hostname}:${s.port}`);
}
