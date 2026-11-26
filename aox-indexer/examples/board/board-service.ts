// Пример: площадка объявлений (ADR 0018) — индексатор со своими правилами поверх схемы board. Объявления живут в
// журналах авторов; площадка хранит копии и решает, что принять и что показать:
//   — лимиты по якорю паспорта (сфера board): сколько угодно аккаунтов у одного человека — один якорь и один лимит;
//   — залог за объявление: закрытая сделка «автор ↔ площадка», пока залог заблокирован — объявление видно;
//   — один якорь объекта (номер вещи) — одно действующее объявление у одного человека.
// Площадка может работать внутри индексатора (как здесь) или отдельным узлом — правила те же.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError, ProviderDeals, type Did, type Json, type HashId, type DealBehavior, type MessageHandler } from 'aox-core';
import { Indexer, type IndexerPolicy, type Participant, type StoredCopy } from '../../src/index.ts';
import type { Party } from '../../../aox-chain/src/index.ts';
import { PROFILE, LISTING, depositPlan, type Listing, type BoardRules, type DepositQuoteTerms } from '../../../aox-agent/examples/board/profile.ts';

export interface BoardFile { name: string; rules: BoardRules }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const HOUR = 3_600_000;

export class Board {
  readonly deals: ProviderDeals;
  constructor(readonly ix: Indexer, readonly party: Party, readonly rules: BoardRules, readonly o: { chains: Did[] }) {
    this.deals = new ProviderDeals(join(ix.dir, 'board-deals'), ix.keys, this.behavior(), () => this.party);
  }

  /** Кто стоит за аккаунтом: якорь человека в сфере board или организация (её паспорт — одна организация). */
  anchorOf(p: Participant): string | null {
    if (typeof p.claims.anchor_board === 'string') return p.claims.anchor_board;
    if (p.credential?.kind === 'organization') return `org:${String(p.claims.registration_number ?? p.did)}`;
    return null;
  }

  /** Залог по объявлению сейчас: наша сделка с этим автором, строка заблокирована и не меньше правил. */
  depositOk(id: string, author: Did): boolean {
    const d = this.deals.deal(id as HashId);
    if (!d || d.status !== 'concluded' || d.agreement.offer.roles.author !== author) return false;
    const v = this.party.deal(id);
    const line = v?.lines.find(l => l?.payout === 0 && l.opening);
    return !!v && !v.closed && line?.state === 'locked' && (line.opening!.cap >= this.rules.deposit.amount) && line.opening!.currency === this.rules.deposit.currency;
  }
  /** Подождать, пока сеть покажет залог (автор публикует объявление сразу после блокировки): по событию, не опросом. */
  private waitDeposit(id: string, author: Did, ms = 10_000): Promise<boolean> {
    if (this.depositOk(id, author)) return Promise.resolve(true);
    return new Promise(res => {
      const t = setTimeout(() => { off(); res(this.depositOk(id, author)); }, ms);
      const off = this.party.on(e => { if (e.escrow === id && this.depositOk(id, author)) { clearTimeout(t); off(); res(true); } });
    });
  }

  private live(p: Participant, c: StoredCopy): boolean {
    const l = c.record.body as unknown as Listing;
    return l.status === 'active' && Date.parse(l.until) > Date.now() && this.depositOk(l.deposit, p.did);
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
        if (!(await this.waitDeposit(l.deposit, p.did))) return [`нет залога ${this.rules.deposit.amount / 100} ${this.rules.deposit.currency} по сделке с площадкой`];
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

  /** Залог за объявление: котировка с правилами площадки и согласие только на её же план. */
  behavior(): DealBehavior<unknown> {
    return {
      quote: async env => {
        const code = (env.body as { listing?: unknown } | null)?.listing;
        if (typeof code !== 'string' || !code) throw new AoxError('bad_request', 'listing: код объявления');
        const terms: DepositQuoteTerms = { deposit: this.rules.deposit, listing_ms: this.rules.listing_ms, deal_key: this.party.dealKey(`deposit:${env.id}`).did, pay_to: this.party.address, rules: this.rules };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, { roles, myQuotes }) => {
        if (!same(roles, ['board']) || myQuotes.length !== 1 || offer.roles.author !== offer.author) throw new AoxError('forbidden', 'нужна наша котировка; автор — тот, кто предлагает');
        const t = myQuotes[0]!.terms as unknown as DepositQuoteTerms;
        const p = (offer.terms as { payment?: { mode?: string; chain?: Did; currency?: string; plan?: unknown; keys?: Record<string, string>; pay_to?: Record<string, unknown> } }).payment;
        if (p?.mode !== 'chain-escrow' || !this.o.chains.includes(p.chain as Did) || p.currency !== t.deposit.currency) throw new AoxError('forbidden', 'залог — через доверенную сеть, в валюте площадки');
        if (!same(p.plan, depositPlan(t.listing_ms)) || p.keys?.board !== t.deal_key || !same(p.pay_to?.board, t.pay_to)) throw new AoxError('forbidden', 'план, ключ или адрес площадки не наши');
      },
    };
  }
  handlers(): Record<string, MessageHandler> { return this.deals.handlers(); }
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
