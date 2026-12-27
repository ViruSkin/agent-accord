// Участник торгов (ADR 0084, профиль auction/v0) — общий для агента человека и узла организации: котировка лота,
// ставка — отпечаток в сделке и задаток участия, раскрытие разовым триггером в момент закрытия (не раньше: до закрытия
// организатор ставку не видит), проверка подписанного итога. Итог не сходится или «выиграл» не тот — хозяину и арбитру.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toB64u } from './bytes.ts';
import { commonArbiters, arbiterQuoteFee, openDispute } from './arbitration.ts';
import { HttpChannel } from './http.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json, HashId } from './canonical.ts';
import type { Quote } from './quote.ts';
import type { DealClient } from './deal-client.ts';
import { AUCTION_PROFILE, BID_PAYOUT, bidPlan, bidCommit, bidFits, ruleOf, verifyAuctionResult, expectedMark, reserveOfferErrors, type AuctionLot, type AuctionResult } from './auction.ts';

export interface LotTerms { lot: AuctionLot; arbiters: Did[]; deal_key: Did; pay_to: Json }
export interface CheckedLot { organizer: Did; url: string; quote: Quote; terms: LotTerms }
/** Что участник помнит о ставке: сумма и соль — только у него до раскрытия. */
export interface MyBid { lot: string; organizer: Did; amount: number; salt: string; commit: string; closes_at: string; reveal: boolean; revealed?: boolean; outcome?: 'won' | 'lost' | 'reserve'; result?: AuctionResult; marks?: string[] }
/**
 * Исход ставки: итог проверен (подпись, раскрытия, правило, наша ставка) — или ошибки, с которыми идти к арбитру.
 * reserve — мы в резерве (место в порядке): задаток ждёт; won с price — лот предложен нам по нашей ставке.
 */
export type BidOutcome = { deal: HashId; ok: true; won: boolean; price: number | null; result: AuctionResult; reserve?: number } | { deal: HashId; ok: false; errors: string[] };

/** Хозяин участника: агент или узел. */
export interface BidderHost {
  did: Did; dir: string; keys: KeyPair;
  client: DealClient;
  dealKey(ref: string): Did;
  payTo(): Json;
  /** Связать сделку в сети с нашим ключом сделки. */
  bind(ref: string, escrow: string): void;
  /** События наших сделок в сети. */
  on(fn: (e: { escrow: string; kind: string; change: Record<string, unknown> }) => void): () => unknown;
  /** Факты нашей сделки в сети (снимок при подключении) — после перезапуска. */
  facts(id: string): Record<string, unknown>[] | undefined;
}

export class Bidder {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fns: ((o: BidOutcome) => void)[] = [];
  constructor(readonly host: BidderHost) { host.on(e => this.event(e)); }
  private get file() { return join(this.host.dir, 'bids.json'); }
  bids(): Record<string, MyBid> { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}; }
  private save(b: Record<string, MyBid>) { writeFileSync(this.file, JSON.stringify(b, null, 2)); }
  bid(id: string): MyBid | null { return this.bids()[id] ?? null; }
  onOutcome(fn: (o: BidOutcome) => void) { this.fns.push(fn); }

  async quoteLot(o: { organizer: Did; url: string; lot: string }): Promise<CheckedLot> {
    const quote = await this.host.client.requestQuote(o.organizer, o.url, { auction: o.lot });
    const t = quote.terms as unknown as LotTerms;
    if (quote.profile !== AUCTION_PROFILE || t.lot?.lot !== o.lot) throw new Error('котировка — не на этот лот');
    if (!(Date.parse(t.lot.closes_at) > Date.now())) throw new Error('приём ставок закрыт');
    return { organizer: o.organizer, url: o.url, quote, terms: t };
  }

  /**
   * Ставка: сделка с организатором и арбитром (первый общий доверенный), в условиях — только отпечаток; задаток
   * участия блокируется. reveal: false — не раскрывать (так проверяют, что нераскрытый задаток теряется).
   */
  async place(c: CheckedLot, o: { amount: number; chain: { did: Did; url: string }; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean }): Promise<HashId> {
    const lot = c.terms.lot;
    if (!bidFits(ruleOf(lot), o.amount)) throw new Error(lot.reverse ? `ставка — от ${lot.min_price} до ${lot.max_price}` : `ставка — не меньше ${lot.min_price}`);
    const arb = commonArbiters(c.terms.arbiters, o.arbiters.trusted.map(a => a.did))[0];
    if (!arb) throw new Error('нет общего арбитра с организатором');
    const aUrl = o.arbiters.trusted.find(a => a.did === arb)!.url;
    const aq = await this.host.client.requestArbiterQuote(arb, aUrl, AUCTION_PROFILE, { amount: lot.deposit, currency: lot.currency });
    const at = aq.terms as unknown as { deal_key: Did; pay_to: Json };
    const salt = toB64u(crypto.getRandomValues(new Uint8Array(32)));
    const commit = bidCommit({ lot: lot.lot, amount: o.amount, salt });
    const reveal_ms = Date.parse(lot.closes_at) - Date.now() + lot.reveal_ms;
    const ref = `bid:${c.quote.id}`;
    const res = await this.host.client.propose({ profile: AUCTION_PROFILE, roles: { bidder: this.host.did, organizer: c.organizer, arbiter: arb },
      terms: { lot: lot.lot, commit, reveal_ms, arbiter_url: aUrl, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: lot.currency,
        plan: bidPlan({ reveal_ms, pay_ms: lot.pay_ms, ...(lot.reserve ? { reserve: lot.reserve } : {}) }), keys: { bidder: this.host.dealKey(ref), organizer: c.terms.deal_key, arbiter: at.deal_key },
        pay_to: { bidder: this.host.payTo(), organizer: c.terms.pay_to, arbiter: at.pay_to } } } as unknown as Json,
      quotes: [c.quote, aq], urls: { [c.organizer]: c.url, [arb]: aUrl } });
    if (!res.ok) throw new Error(`ставка не принята: ${res.refusals.map(x => x.reason).join('; ')}`);
    this.host.bind(ref, res.id);
    const f = await this.host.client.fund(res.id, [{ cap: lot.deposit, to: c.terms.pay_to as never }]) as { ok: boolean; error?: string | null };
    if (!f.ok) throw new Error(`задаток не заблокирован: ${f.error}`);
    this.save({ ...this.bids(), [res.id]: { lot: lot.lot, organizer: c.organizer, amount: o.amount, salt, commit, closes_at: lot.closes_at, reveal: o.reveal !== false } });
    this.arm(res.id);
    return res.id;
  }

  /** Раскрыть ставку фактом в сети: сумма и соль. Только после закрытия. */
  async reveal(id: HashId) {
    const b = this.bid(id);
    if (!b || b.revealed) return;
    if (Date.parse(b.closes_at) > Date.now()) throw new Error('до закрытия торгов ставку не раскрывают');
    const r = await this.host.client.fact(id, 'reveal', { amount: b.amount, salt: b.salt }, 'bidder') as { ok: boolean; error?: string | null };
    if (!r.ok) throw new Error(r.error ?? 'сеть не приняла раскрытие');
    this.save({ ...this.bids(), [id]: { ...b, revealed: true } });
  }
  /** Разовый триггер раскрытия — в момент закрытия. */
  private arm(id: string) {
    const b = this.bid(id);
    if (!b || b.revealed || !b.reveal) return;
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); void this.reveal(id as HashId).catch(e => this.emit({ deal: id as HashId, ok: false, errors: [(e as Error).message] })); },
      Math.max(0, Date.parse(b.closes_at) - Date.now() + 200)));
  }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
  /** После перезапуска: триггеры по нераскрытым ставкам и отметки организатора, пришедшие, пока нас не было. */
  resume() {
    for (const id of Object.keys(this.bids())) {
      for (const fact of this.host.facts(id) ?? []) this.event({ escrow: id, kind: 'fact', change: { fact } });
      if (!this.bid(id)?.revealed && (this.host.facts(id) ?? []).some(f => f.event === 'reveal' && f.role === 'bidder')) this.save({ ...this.bids(), [id]: { ...this.bid(id)!, revealed: true } });
      this.arm(id);
    }
  }
  private emit(o: BidOutcome) { for (const fn of this.fns) fn(o); }

  private event(e: { escrow: string; kind: string; change: Record<string, unknown> }) {
    const f = e.change.fact as { event?: string; role?: string; sig?: string; data?: { result?: unknown; after?: unknown } } | undefined;
    if (e.kind !== 'fact' || f?.role !== 'organizer' || (f.event !== 'won' && f.event !== 'lost' && f.event !== 'reserve')) return;
    const b = this.bid(e.escrow);
    if (!b || (f.sig && b.marks?.includes(f.sig))) return;              // уже разобрано (повтор после перезапуска)
    const deal = e.escrow as HashId, event = f.event;
    const v = verifyAuctionResult(f.data?.result, { organizer: b.organizer, lot: b.lot, mine: { deal, commit: b.commit, amount: b.revealed ? b.amount : null } });
    const word = { won: 'победа', reserve: 'резерв', lost: 'проигрыш' } as const;
    let out: BidOutcome;
    if (!v.ok) out = { deal, ok: false, errors: v.errors };
    else if (b.outcome === 'reserve') {
      // мы были в резерве: теперь лот предложен нам (по порядку итога) или резерв отпущен
      const errs = v.result.sig !== b.result?.sig ? ['итог не тот, что при резерве'] : event === 'won' ? reserveOfferErrors(v.result, deal, f.data?.after) : event === 'lost' ? [] : ['резерв отмечен дважды'];
      out = errs.length ? { deal, ok: false, errors: errs } : { deal, ok: true, won: event === 'won', price: event === 'won' ? b.amount : null, result: v.result };
    } else {
      const exp = expectedMark(v.result, deal);
      out = exp.event !== event ? { deal, ok: false, errors: [`организатор отметил «${event}», а по итогу — ${word[exp.event]}`] }
        : { deal, ok: true, won: event === 'won', price: v.result.price, result: v.result, ...(event === 'reserve' ? { reserve: exp.rank } : {}) };
    }
    this.save({ ...this.bids(), [deal]: { ...b, outcome: event, ...(out.ok ? { result: out.result } : {}), ...(f.sig ? { marks: [...(b.marks ?? []), f.sig] } : {}) } });
    this.emit(out);
  }
  /**
   * Спор по итогу (организатор отметил не то, выкинул или исказил нашу ставку): факт «спор» останавливает выплату
   * задатка, мы вносим плату арбитру (платит проигравший), арбитру — заявление; итог и наши факты он видит в сети сам.
   */
  async dispute(id: HashId, reason: string) {
    const a = this.host.client.agreement(id);
    const arb = a?.offer.roles.arbiter;
    if (!a || a.offer.profile !== AUCTION_PROFILE || !arb) throw new Error('нет такой ставки');
    const t = a.offer.terms as { arbiter_url: string; payment: { pay_to: Record<string, Json> } };
    const fee = arbiterQuoteFee(a.offer.quotes.find(q => q.issuer === arb)!);
    const f = await this.host.client.fact(id, 'disputed', { reason }, 'bidder') as { ok: boolean; error?: string | null };
    if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
    const d = await this.host.client.deposit(id, [{ payout: BID_PAYOUT.arbiter, cap: fee, to: t.payment.pay_to.arbiter as never }], 'bidder') as { ok: boolean; error?: string | null };
    if (!d.ok) throw new Error(`плата арбитру не внесена: ${d.error}`);
    return openDispute(new HttpChannel(t.arbiter_url), this.host.keys, arb, id, reason);
  }

  /** Выигранная проверенная ставка по лоту (для котировки исполнителя в обратных торгах). */
  won(lot: string): { deal: string; bid: MyBid } | null {
    const e = Object.entries(this.bids()).find(([, b]) => b.lot === lot && b.outcome === 'won' && b.result?.winner !== undefined);
    return e ? { deal: e[0], bid: e[1] } : null;
  }
}
