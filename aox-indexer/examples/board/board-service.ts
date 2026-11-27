// Пример: площадка объявлений (ADR 0018) — индексатор со своими правилами поверх схемы board. Объявления живут в
// журналах авторов; площадка хранит копии и решает, что принять и что показать:
//   — лимиты по якорю паспорта (сфера board): сколько угодно аккаунтов у одного человека — один якорь и один лимит;
//   — залог за объявление (bond/v0): закрытая сделка «автор ↔ площадка ↔ арбитр», пока залог заблокирован — объявление
//     видно; на объявление жалуются площадке, спор решает арбитр — проиграл автор, залог у площадки, объявление снято;
//   — один якорь объекта (номер вещи) — одно действующее объявление у одного человека.
// Площадка может работать внутри индексатора (как здесь) или отдельным узлом — правила те же.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did, Json, MessageHandler } from 'aox-core';
import { Indexer, type IndexerPolicy, type Participant, type StoredCopy } from '../../src/index.ts';
import type { Party } from '../../../aox-chain/src/index.ts';
import { LISTING, type Listing, type BoardRules } from '../../../aox-agent/examples/board/profile.ts';
import { BondDesk } from '../bond/bond-desk.ts';

export interface BoardFile { name: string; rules: BoardRules }
const HOUR = 3_600_000;

export class Board {
  readonly bonds: BondDesk;
  constructor(readonly ix: Indexer, readonly party: Party, readonly rules: BoardRules, readonly o: { chains: Did[] }) {
    this.bonds = new BondDesk(ix, party, { deposit: rules.deposit, term_ms: rules.listing_ms, arbiter_fee_max: rules.arbiter_fee_max }, {
      chains: o.chains, name: 'board-bond', rules: rules as unknown as Json,
      what: w => typeof (w as { listing?: unknown } | null)?.listing === 'string' && (w as { listing: string }).listing ? null : 'what: { listing: код объявления }',
      bondOf: about => { for (const p of ix.participants()) { const c = ix.copies(p.did).find(x => x.id === about); if (c?.record.type === LISTING) return (c.record.body as unknown as Listing).deposit; } return null; },
    });
  }

  /** Кто стоит за аккаунтом: якорь человека в сфере board или организация (её паспорт — одна организация). */
  anchorOf(p: Participant): string | null {
    if (typeof p.claims.anchor_board === 'string') return p.claims.anchor_board;
    if (p.credential?.kind === 'organization') return `org:${String(p.claims.registration_number ?? p.did)}`;
    return null;
  }

  private live(p: Participant, c: StoredCopy): boolean {
    const l = c.record.body as unknown as Listing;
    return l.status === 'active' && Date.parse(l.until) > Date.now() && this.bonds.ok(l.deposit, p.did);
  }
  /** Действующие объявления всех аккаунтов с этим якорем. */
  private liveByAnchor(anchor: string): { p: Participant; l: Listing }[] {
    const out: { p: Participant; l: Listing }[] = [];
    for (const p of this.ix.participants()) if (this.anchorOf(p) === anchor)
      for (const c of this.ix.current(p.did)) if (c.record.type === LISTING && this.live(p, c)) out.push({ p, l: c.record.body as unknown as Listing });
    return out;
  }
  private admittedFile() { return join(this.ix.dir, 'board-admitted.jsonl'); }
  /** Новые объявления этого якоря за последний час — по времени приёма площадкой (время в записи пишет автор). */
  private recent(anchor: string): number {
    if (!existsSync(this.admittedFile())) return 0;
    const since = Date.now() - HOUR;
    return readFileSync(this.admittedFile(), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x) as { anchor: string; at: number }).filter(x => x.anchor === anchor && x.at > since).length;
  }

  policy(): IndexerPolicy {
    return {
      admit: async (p, r) => {
        if (r.type !== LISTING) return [];
        const l = r.body as unknown as Listing;
        if (l.status === 'closed') return [];                                    // снять объявление можно всегда
        const anchor = this.anchorOf(p);
        if (!anchor) return ['нужен паспорт человека с якорем площадки (anchor_board) или паспорт организации'];
        if (!(await this.bonds.wait(l.deposit, p.did))) return [`нет залога ${this.rules.deposit.amount / 100} ${this.rules.deposit.currency} по сделке с площадкой`];
        const mine = this.liveByAnchor(anchor).filter(x => !(x.p.did === p.did && x.l.code === l.code));
        const isNew = !this.ix.current(p.did).some(c => c.record.type === LISTING && (c.record.body as unknown as Listing).code === l.code);
        if (isNew && mine.length >= this.rules.max_active) return [`не больше ${this.rules.max_active} действующих объявлений на человека`];
        if (isNew && this.recent(anchor) >= this.rules.max_per_hour) return [`не больше ${this.rules.max_per_hour} новых объявлений в час на человека`];
        if (l.object && mine.some(x => x.l.object === l.object)) return ['это объявление о том же объекте у вас уже есть'];
        if (isNew) appendFileSync(this.admittedFile(), JSON.stringify({ anchor, at: Date.now() }) + '\n');
        return [];
      },
      visible: (p, c) => c.record.type !== LISTING || this.live(p, c),
    };
  }

  handlers(): Record<string, MessageHandler> { return this.bonds.handlers(); }
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { startServer } = await import('../../src/index.ts');
  const { Party: P } = await import('../../../aox-chain/src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, file: { type: 'string' } } });
  if (!o.data || !o.chain?.includes('=') || !o['chain-id']) { console.error('нужны --data <папка индексатора> --chain <did сети>=<url узла> --chain-id <имя сети> [--file board.json]'); process.exit(2); }
  const f = JSON.parse(readFileSync(o.file ?? new URL('./board.json', import.meta.url).pathname, 'utf8')) as BoardFile;
  const ix = await Indexer.open(o.data);
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  const party = await P.open({ dir: join(o.data, 'chain'), keys: ix.keys, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const board = new Board(ix, party, f.rules, { chains: [chainDid] });
  ix.usePolicy(board.policy());
  const s = await startServer(ix, Number(o.port ?? 7360), o.host ?? '127.0.0.1', { extra: board.handlers() });
  console.log(`площадка ${f.name} (${ix.did}) слушает http://${s.hostname}:${s.port}`);
}
