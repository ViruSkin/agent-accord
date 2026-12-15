// Организатор торгов (ADR 0084, профиль auction/v0) — общий для узлов и агентов: лот, котировка участнику, согласие на
// сделку участника (задаток и отпечаток ставки, до закрытия), раскрытия из фактов сети, итог — разовым триггером, когда
// у всех участников истёк срок раскрытия. Что продают и как, решает сфера: она подключает торги к своему поведению.
// Хозяин (узел организации или агент человека) даёт только ключи, папку, свои сделки и факты в сети.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError } from './http.ts';
import { canonicalBytes, type Json, type HashId } from './canonical.ts';
import { toB64u } from './bytes.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Envelope } from './envelope.ts';
import type { Offer } from './agreement.ts';
import type { Quote } from './quote.ts';
import type { StoredDeal } from './provider.ts';
import { arbiterQuoteFee } from './arbitration.ts';
import { AUCTION_PROFILE, BID_PAYOUT, bidPlan, signAuctionResult, ruleOf, type AuctionLot, type AuctionResult, type AuctionBid } from './auction.ts';

/** Событие сделки в сети — то, что нужно организатору. */
export interface AuctionDealEvent { escrow: string; kind: string; change: Record<string, Json>; line?: { payout: number; opening?: { cap: number; recipient: { owner: string } } | null } }
/** Хозяин торгов: узел или агент. */
export interface AuctionHost {
  did: Did; keys: KeyPair; dir: string;
  dealKey(ref: string): Did;
  payTo(): { owner: string } & Record<string, unknown>;
  /** Наша сделка по id (сохранённое соглашение). */
  deal(id: string): StoredDeal | null | undefined;
  /** Время блокировки сделки в сети. */
  fundedAt(id: string): number | undefined;
  fact(id: string, event: string, data: Record<string, Json>, role: string): Promise<{ ok: boolean; error?: string | null }>;
  /** Залог в сделке (гарантия платы арбитру при споре). */
  deposit(id: string, role: string, currency: string, lines: { payout: number; cap: number; to: Json }[]): Promise<{ ok: boolean; error?: string | null }>;
}

export interface AuctionOptions {
  chains: Did[];
  /** Арбитры, которым доверяет организатор (живой список). */
  arbiters: Did[];
  /** Допуск расхождения часов участника и организатора при расчёте срока раскрытия. */
  tolerance_ms?: number;
  log?: (s: string) => void;
}
/** Котировка участнику: лот, организатор, арбитры, ключ и адрес. */
export interface LotQuoteTerms { lot: AuctionLot; arbiters: Did[]; deal_key: Did; pay_to: Json }
/** Сделка участника: лот, отпечаток ставки, срок раскрытия от блокировки, оплата (план bidPlan). */
export interface BidTerms { lot: string; commit: string; reveal_ms: number; payment: { chain: Did; currency: string; plan: Json; keys: Record<string, Did>; pay_to: Record<string, Json> } }
interface Bid { commit: string; reveal_ms: number; funded_at?: number; amount?: number; salt?: string }
interface LotState { lot: AuctionLot; bids: Record<string, Bid>; result?: AuctionResult; settled?: boolean; bought?: boolean; credited?: boolean }

const same = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

export class Auctioneer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly resultFns: ((r: AuctionResult) => void)[] = [];
  constructor(readonly host: AuctionHost, readonly opts: AuctionOptions) { mkdirSync(this.dir, { recursive: true }); }
  private get dir() { return join(this.host.dir, 'auctions'); }
  private file(lot: string) { return join(this.dir, `${toB64u(new TextEncoder().encode(lot))}.json`); }
  state(lot: string): LotState | null { return existsSync(this.file(lot)) ? JSON.parse(readFileSync(this.file(lot), 'utf8')) as LotState : null; }
  private save(s: LotState) { writeFileSync(this.file(s.lot.lot), JSON.stringify(s, null, 2)); }
  /** Итог торгов подписан и разослан фактами won / lost. */
  onResult(fn: (r: AuctionResult) => void) { this.resultFns.push(fn); }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }

  /** Открыть лот. */
  open(lot: AuctionLot) {
    if (this.state(lot.lot)) throw new Error('такой лот уже есть');
    if (!(Date.parse(lot.closes_at) > Date.now()) || lot.min_price <= 0 || lot.deposit <= 0 || lot.reveal_ms <= 0 || lot.pay_ms <= 0) throw new Error('лот: закрытие в будущем, суммы и сроки больше нуля');
    if (lot.reverse ? !(Number.isSafeInteger(lot.max_price) && lot.max_price! >= lot.min_price) : lot.max_price !== undefined) throw new Error('лот: max_price — только у обратных торгов и не ниже min_price');
    this.save({ lot, bids: {} });
  }
  /** Сделка участника, которая выиграла (после итога). */
  winner(lot: string): { deal: HashId; bidder: Did; price: number } | null {
    const r = this.state(lot)?.result;
    if (!r?.winner || r.price === null) return null;
    const d = this.host.deal(r.winner as HashId);
    return d ? { deal: r.winner as HashId, bidder: d.agreement.offer.roles.bidder!, price: r.price } : null;
  }
  /** Сколько победитель платит при выкупе: цена за вычетом задатка — задаток зачитывается (ADR 0084). */
  due(lot: string): { price: number; credit: number } | null {
    const s = this.state(lot), w = this.winner(lot);
    return s && w ? { price: w.price - s.lot.deposit, credit: s.lot.deposit } : null;
  }
  private async mark(lot: string, event: 'settled' | 'bought' | 'credited') {
    const s = this.state(lot), w = this.winner(lot);
    if (!s || !w || s.settled || s.credited || s[event]) return;
    const f = await this.host.fact(w.deal, event, {}, 'organizer');
    if (f.ok) this.save({ ...this.state(lot)!, [event]: true });
    this.opts.log?.(`торги ${lot}: ${event} ${f.ok ? 'отмечен' : `не отмечен: ${f.error}`}`);
  }
  /** Победитель заблокировал цену за вычетом задатка: задаток ждёт исхода выкупа, а не срока. */
  bought(lot: string) { return this.mark(lot, 'bought'); }
  /** Выкуп состоялся: задаток зачтён в цену — организатору. */
  credit(lot: string) { return this.mark(lot, 'credited'); }
  /** Выкуп сорвался не по вине победителя: задаток ему назад. */
  settle(lot: string) { return this.mark(lot, 'settled'); }

  // ---------- поведение: подключает сфера ----------

  isQuote(req: Envelope) { return typeof (req.body as { auction?: unknown } | null)?.auction === 'string'; }
  async quote(req: Envelope) {
    const s = this.state(String((req.body as { auction: string }).auction));
    if (!s || s.result || Date.parse(s.lot.closes_at) <= Date.now()) throw new AoxError('not_found', 'таких открытых торгов нет');
    const terms: LotQuoteTerms = { lot: s.lot, arbiters: [...this.opts.arbiters], deal_key: this.host.dealKey(`quote:${req.id}`), pay_to: this.host.payTo() as unknown as Json };
    return { profile: AUCTION_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
    if (ctx.roles.length !== 1 || ctx.roles[0] !== 'organizer') throw new AoxError('forbidden', 'мы в торгах организатор');
    if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,bidder,organizer' || !this.opts.arbiters.includes(offer.roles.arbiter!)) throw new AoxError('forbidden', 'роли: bidder, organizer и наш арбитр');
    const q = ctx.myQuotes[0];
    if (!q) throw new AoxError('forbidden', 'нет нашей котировки');
    const lq = q.terms as unknown as LotQuoteTerms, t = offer.terms as unknown as BidTerms;
    const s = this.state(lq.lot.lot);
    if (!s || t.lot !== s.lot.lot || typeof t.commit !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(t.commit)) throw new AoxError('forbidden', 'ставка — на наш лот, с отпечатком');
    const left = Date.parse(s.lot.closes_at) - Date.now();
    if (left <= 0 || s.result) throw new AoxError('conflict', 'приём ставок закрыт');
    // срок раскрытия от блокировки — закрытие плюс окно раскрытия (с допуском на часы)
    if (Math.abs(t.reveal_ms - (left + s.lot.reveal_ms)) > (this.opts.tolerance_ms ?? 5_000)) throw new AoxError('forbidden', 'срок раскрытия не сходится с закрытием торгов');
    const p = t.payment;
    if (!p || !this.opts.chains.includes(p.chain) || p.currency !== s.lot.currency || !same(p.plan, bidPlan({ reveal_ms: t.reveal_ms, pay_ms: s.lot.pay_ms }))) throw new AoxError('forbidden', `план — по профилю ${AUCTION_PROFILE}`);
    if (p.keys?.organizer !== lq.deal_key || !same(p.pay_to?.organizer, lq.pay_to)) throw new AoxError('forbidden', 'ключ и адрес организатора — из котировки');
    if (Object.values(s.bids).some(b => b.commit === t.commit)) throw new AoxError('conflict', 'такая ставка уже есть');
  }
  isDeal(id: string) { return this.host.deal(id as HashId)?.agreement.offer.profile === AUCTION_PROFILE; }
  async escrow(e: AuctionDealEvent) {
    const d = this.host.deal(e.escrow as HashId);
    if (!d) return;
    const t = d.agreement.offer.terms as unknown as BidTerms, s = this.state(t.lot);
    if (!s) return;
    if (e.kind === 'line' && e.line?.payout === 0 && e.line.opening?.recipient.owner === this.host.payTo().owner) {
      if (e.line.opening.cap !== s.lot.deposit) { this.opts.log?.(`торги ${t.lot}: задаток ${e.escrow} не тот — ставка не принята`); return; }
      const funded_at = this.host.fundedAt(e.escrow) ?? Date.now();
      this.save({ ...s, bids: { ...s.bids, [e.escrow]: { commit: t.commit, reveal_ms: t.reveal_ms, funded_at } } });
      this.arm(t.lot);
      return;
    }
    const f = e.change.fact as { event?: string; role?: string; data?: { amount?: unknown; salt?: unknown } } | undefined;
    if (e.kind === 'fact' && f?.event === 'reveal' && f.role === 'bidder' && s.bids[e.escrow] && !s.result) {
      const amount = Number(f.data?.amount), salt = String(f.data?.salt ?? '');
      this.save({ ...s, bids: { ...s.bids, [e.escrow]: { ...s.bids[e.escrow]!, amount, salt } } });
    }
    // участник оспорил итог — вносим гарантию платы арбитру (её удержат с проигравшего); объяснение — итог в сети
    if (e.kind === 'fact' && f?.event === 'disputed' && f.role === 'bidder') {
      const offer = d.agreement.offer, arb = offer.roles.arbiter!;
      const p = (offer.terms as unknown as { payment: { currency: string; pay_to: Record<string, Json> } }).payment;
      const r = await this.host.deposit(e.escrow, 'organizer', p.currency, [{ payout: BID_PAYOUT.arbiter, cap: arbiterQuoteFee(offer.quotes.find(q => q.issuer === arb)!), to: p.pay_to.arbiter! }]);
      this.opts.log?.(`торги ${t.lot}: спор по ставке ${e.escrow}, гарантия арбитру ${r.ok ? 'внесена' : `не внесена: ${r.error}`}`);
    }
  }

  /** Разовый триггер итога: когда у всех ставок истёк срок раскрытия. */
  private arm(lot: string) {
    const s = this.state(lot);
    if (!s || s.result) return;
    const end = Math.max(Date.parse(s.lot.closes_at) + s.lot.reveal_ms, ...Object.values(s.bids).map(b => (b.funded_at ?? 0) + b.reveal_ms));
    clearTimeout(this.timers.get(lot));
    this.timers.set(lot, setTimeout(() => { this.timers.delete(lot); void this.close(lot).catch(err => this.opts.log?.(`торги ${lot}: ${(err as Error).message}`)); }, Math.max(0, end - Date.now() + 500)));
  }
  /** Итог: подписан, раскрытия сверены, победитель — по правилу; каждому раскрывшему — факт won или lost с итогом. */
  private async close(lot: string) {
    const s = this.state(lot);
    if (!s || s.result) return;
    const bids: AuctionBid[] = Object.entries(s.bids).map(([deal, b]) => ({ deal, commit: b.commit, amount: b.amount ?? null, salt: b.salt ?? null }));
    const result = signAuctionResult(this.host.keys, { lot, ...ruleOf(s.lot), bids });
    this.save({ ...s, result });
    for (const b of result.bids) {
      if (b.amount === null) continue;                                    // не раскрыл — задаток уже наш по сроку
      const f = await this.host.fact(b.deal as HashId, b.deal === result.winner ? 'won' : 'lost', { result: result as unknown as Json }, 'organizer');
      if (!f.ok) this.opts.log?.(`торги ${lot}: факт итога в ${b.deal}: ${f.error}`);
    }
    this.opts.log?.(`торги ${lot}: ставок ${bids.length}, победитель ${result.winner ?? 'нет'}, цена ${result.price ?? '—'}`);
    for (const fn of [...this.resultFns]) fn(result);
  }
}
