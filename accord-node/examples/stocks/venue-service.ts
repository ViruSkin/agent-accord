// Пример: площадка торгов ценными бумагами (профиль stocks/v0, ADR 0093) на сведении заявок по расписанию
// (call-auction/v0, ADR 0092). Площадка не держит ни денег, ни бумаг: заявка блокирует покрытие (покупатель — деньги по
// пределу, продавец — бумаги), открытие покрытия площадка получает только с раскрытием — до закрытия она не видит ни
// стороны, ни размера заявки. После закрытия площадка сводит заявки по одной цене, подписывает итог и называет в
// отметке каждой заявки её сделки расчёта (с хешами планов): покрытие переносится туда, минуя кошелёк (ADR 0094).
// Кто не перенёс — штраф из покрытия; площадка передаёт его пострадавшим контрагентам.
import { AccordError, offerId, arbiterQuoteFee, selectDisclosures, signCallResult, orderCommit, isIsin, type Did, type Json, type HashId, type PresentationBody, type CallResult, type CallOrder, type RevealedOrder } from 'accord-core';
import { decryptFor, Wallet, type DealEvent, type LineOpening } from '../../../accord-chain/src/index.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, VENUE_CLAIM, ORDER_PAYOUT, orderPlan, coverOf, penaltyOf, settleId, movesOf, samePlan, type PeriodTerms, type SettleTo, type Leg } from './profile.ts';

export interface VenueOptions {
  chains: Did[];
  arbiters: Did[];
  reveal_window_ms: number;
  settle_ms: number;
  /** Штраф за срыв расчёта — доля покрытия (в базисных пунктах). */
  margin_bp: number;
  /** Допуск расхождения часов инвестора при сроке раскрытия. */
  tolerance_ms?: number;
  log?: (s: string) => void;
}
/** Сделка заявки: отпечаток, куда рассчитываться; раскрытие и открытие покрытия — из факта reveal. */
interface Order { commit: string; settle: SettleTo; order?: CallOrder; salt?: string; cover?: LineOpening }
/**
 * Период — в файле площадки: заявки, итог, исполнения, исходы расчётов, споры, переданные штрафы. После перезапуска
 * площадка продолжает с того же места (resume): события сделок — из снимка сети, сроки — разовыми триггерами.
 */
interface Period { market: string; asset: string; currency: string; closes_at: string; orders: Record<string, Order>; result?: CallResult; legs?: Record<string, Leg[]>;
  decided?: Record<string, { buyerOk: boolean; sellerOk: boolean }>; disputes?: string[]; paid?: string[] }
interface OrderTerms { market: string; commit: string; reveal_ms: number; settle: SettleTo; payment: { chain: Did; currency: string; plan: Json; keys: Record<string, Did>; pay_to: Record<string, Json> } }

export class Venue {
  private readonly periods = new Map<string, Period>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Расчёты: сделка расчёта → её исполнение и исход. */
  private readonly settles = new Map<string, { market: string; buy: string; sell: string }>();
  private readonly resultFns: ((r: CallResult) => void)[] = [];
  private stopped = false;
  constructor(readonly node: Node, readonly opts: VenueOptions) {}
  get did(): Did { return this.node.did; }
  onResult(fn: (r: CallResult) => void) { this.resultFns.push(fn); }
  /** Остановить площадку: триггеры сняты, события сделок не разбираются, котировки не выдаются. */
  stop() { this.stopped = true; for (const t of this.timers) clearTimeout(t); this.timers.clear(); }

  private get dir() { const d = join(this.node.dir, 'stocks'); mkdirSync(d, { recursive: true }); return d; }
  private save(p: Period) { writeFileSync(join(this.dir, `${p.market.replace(/[^A-Za-z0-9]/g, '-')}.json`), JSON.stringify(p, null, 2) + '\n'); }

  /**
   * После перезапуска: периоды из файлов; сделки расчёта — из итога; события открытых сделок — из снимка сети; закрытые
   * без нас сделки расчёта — по их закрытию; сроки (итог, опоздание покупателя) — разовыми триггерами. Отметки, гарантии
   * и штрафы не повторяются: что уже в сети или в файле, не делается снова.
   */
  async resume() {
    const party = this.node.party!;
    for (const f of readdirSync(this.dir).filter(x => x.endsWith('.json'))) {
      const p = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as Period;
      this.periods.set(p.market, p);
      if (p.result) for (const fl of p.result.fills) { const id = settleId(p.market, fl); party.bind(`watch:${id}`, id); this.settles.set(id, { market: p.market, buy: fl.buy, sell: fl.sell }); }
    }
    // снимок сети разобран до итога: раскрытия, пришедшие без нас, попадут в сведение
    const pending: Promise<void>[] = [];
    party.replay(e => { pending.push(this.onEscrow(e).catch(err => this.opts.log?.(`площадка: ${(err as Error).message}`))); });
    await Promise.all(pending);
    for (const p of this.periods.values()) {
      if (!p.result) { this.once(Date.parse(p.closes_at) + this.opts.reveal_window_ms + this.tol, () => this.close(p.market)); continue; }
      await this.postMarks(p);
      for (const [id, st] of this.settles) {
        if (st.market !== p.market || p.decided?.[id]) continue;
        const d = party.deal(id);
        if (d?.closed) await this.onEscrow({ escrow: id, kind: 'closed', change: { kind: 'closed', closure: d.closure as Json } } as DealEvent);
      }
      for (const deal of Object.keys(p.legs ?? {})) await this.markOrder(p, deal);
      this.once(Date.parse(p.result.closed_at) + this.opts.settle_ms + this.tol, () => this.buyerLate(p.market));
    }
  }
  period(market: string) { return this.periods.get(market) ?? null; }
  private get tol() { return this.opts.tolerance_ms ?? 2000; }

  private once(at: number, fn: () => Promise<void>) {
    const t = setTimeout(() => { this.timers.delete(t); void fn().catch(e => this.opts.log?.(`площадка: ${(e as Error).message}`)); }, Math.max(0, at - Date.now()));
    this.timers.add(t);
  }

  /** Открыть период по бумаге: приём заявок до closes_at; итог — разовым триггером после окна раскрытия. */
  openPeriod(asset: string, currency: string, closes_at: number): string {
    if (!isIsin(asset)) throw new Error('бумага — код ISIN');
    if (!(closes_at > Date.now())) throw new Error('закрытие — в будущем');
    const market = `${asset}@${new Date(closes_at).toISOString()}`;
    const p: Period = { market, asset, currency, closes_at: new Date(closes_at).toISOString(), orders: {} };
    this.periods.set(market, p); this.save(p);
    this.once(closes_at + this.opts.reveal_window_ms + this.tol, () => this.close(market));
    return market;
  }
  private current(asset: string): Period | null {
    let best: Period | null = null;
    for (const p of this.periods.values()) if (p.asset === asset && Date.parse(p.closes_at) > Date.now() && (!best || p.closes_at < best.closes_at)) best = p;
    return best;
  }
  private passport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('у площадки нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', VENUE_CLAIM]) };
  }

  /**
   * Закрытие периода: в сведение — раскрытые заявки, чьё покрытие (открытие сходится со строкой в сети, валюта и сумма
   * по стороне) покрывает заявку; остальные — нераскрытыми. Итог подписан; каждой раскрытой заявке — «filled» с
   * исполнениями и сделками расчёта (куда переносить покрытие) или «unfilled».
   */
  async close(market: string) {
    const p = this.periods.get(market);
    if (!p || p.result) return;
    const orders: RevealedOrder[] = Object.entries(p.orders).map(([deal, o]) => {
      const need = o.order ? coverOf(p, o.order) : null;
      const ok = o.order && o.salt && o.cover && need && o.cover.currency === need.currency && o.cover.cap >= need.cap;
      return { deal, commit: o.commit, order: ok ? o.order! : null, salt: ok ? o.salt! : null };
    });
    const result = signCallResult(this.node.keys, { market, asset: p.asset, currency: p.currency, orders });
    const legs: Record<string, Leg[]> = {};
    for (const f of result.fills) {
      const id = settleId(market, f), watch = this.node.dealKey(`watch:${id}`);
      this.node.party!.bind(`watch:${id}`, id);
      this.settles.set(id, { market, buy: f.buy, sell: f.sell });
      const B = p.orders[f.buy]!, S = p.orders[f.sell]!;
      (legs[f.buy] ??= []).push({ settle: id, side: 'buy', qty: f.qty, counter: S.settle, me: B.settle, watch });
      (legs[f.sell] ??= []).push({ settle: id, side: 'sell', qty: f.qty, counter: B.settle, me: S.settle, watch });
    }
    p.result = result; p.legs = legs; this.save(p);
    await this.postMarks(p);
    this.opts.log?.(`итог ${market}: цена ${result.price}, исполнений ${result.fills.length}`);
    for (const fn of this.resultFns) fn(result);
    // покупатель переносит деньги к settle_ms после итога; дальше исход каждого исполнения — по событиям его сделки расчёта
    this.once(Date.now() + this.opts.settle_ms + this.tol, () => this.buyerLate(market));
  }
  /** Отметки итога раскрытым заявкам — те, которых ещё нет в сети (после перезапуска — недостающие). */
  private async postMarks(p: Period) {
    const result = p.result!, legs = p.legs ?? {}, t = { market: p.market, asset: p.asset, settle_ms: this.opts.settle_ms };
    for (const o of result.orders) {
      if (!o.order || (this.node.party!.deal(o.deal)?.facts ?? []).some(x => x.role === 'venue' && (x.event === 'filled' || x.event === 'unfilled'))) continue;
      const mine = legs[o.deal];
      const data: Record<string, Json> = mine ? { result: result as unknown as Json, legs: this.legsFor(o.deal, mine) as unknown as Json, moves: movesOf(t, result, mine) as unknown as Json } : { result: result as unknown as Json };
      const f = await this.node.fact(o.deal as HashId, mine ? 'filled' : 'unfilled', data, 'venue');
      if (!f.ok) this.opts.log?.(`итог ${p.market}: отметка ${o.deal}: ${f.error}`);
    }
  }

  /**
   * Исход исполнения — по событиям сделки расчёта, не по часам: закрылась выплатой — исполнили оба; возвратом —
   * продавец не перенёс бумаги, если покупатель перенёс деньги к сроку, иначе виноват покупатель. Сделки расчёта к
   * сроку нет — разовым триггером: виноват покупатель. Заявке, у которой все исполнения в порядке, — «settled»;
   * виноватой — «defaulted» со штрафом из покрытия.
   */
  private async judge(id: string, buyerOk: boolean, sellerOk: boolean) {
    const st = this.settles.get(id), p = st && this.periods.get(st.market);
    if (!st || !p || p.decided?.[id]) return;
    p.decided = { ...p.decided, [id]: { buyerOk, sellerOk } }; this.save(p);
    for (const deal of [st.buy, st.sell]) await this.markOrder(p, deal);
  }
  /** Все исполнения заявки решены — отметить её (если отметки ещё нет в сети). */
  private async markOrder(p: Period, deal: string) {
    const legs = p.legs?.[deal] ?? [];
    if (!legs.length || !legs.every(l => p.decided?.[l.settle])) return;
    if ((this.node.party!.deal(deal)?.facts ?? []).some(x => x.role === 'venue' && (x.event === 'settled' || x.event === 'defaulted'))) return;
    const ok = legs.every(l => { const d = p.decided![l.settle]!; return l.side === 'buy' ? d.buyerOk : d.sellerOk; });
    if (ok) { const r = await this.markSettled(deal as HashId); if (r && !r.ok) this.opts.log?.(`расчёт ${p.market}: settled ${deal}: ${r.error}`); return; }
    const o = p.orders[deal]!, investor = this.node.deals().deal(deal as HashId)?.agreement.offer.roles.investor;
    const penalty = penaltyOf(this.opts, o.cover!.cap);
    const r = await this.node.fact(deal as HashId, 'defaulted', {}, 'venue', { penalty: { value: penalty, to: [this.did, ...(investor ? [investor] : [])] } });
    this.opts.log?.(`расчёт ${p.market}: ${deal} не рассчитался — штраф ${penalty} ${o.cover!.currency}: ${r.ok ? 'отмечен' : r.error}`);
  }
  private async buyerLate(market: string) {
    const p = this.periods.get(market);
    for (const [id, st] of this.settles) if (st.market === market && !p?.decided?.[id] && !this.node.party!.deal(id)) await this.judge(id, false, true);
  }

  /** Исполнения в отметке «filled». Переопределяется только в тестах — площадка, которая искажает отметку. */
  protected legsFor(_deal: string, legs: Leg[]): Leg[] { return legs; }
  /** Отметить «settled». Переопределяется только в тестах — площадка, которая «забыла» отметить. */
  protected markSettled(deal: HashId): Promise<{ ok: boolean; error?: string | null }> | null { return this.node.fact(deal, 'settled', {}, 'venue'); }

  /** Штраф сорвавшего расчёт пришёл к нам — передать его контрагентам по исполнениям, пропорционально количеству. */
  private async compensate(deal: string, amount: number, asset: string) {
    for (const p of this.periods.values()) {
      const legs = p.legs?.[deal];
      if (!legs || p.paid?.includes(deal)) continue;
      p.paid = [...(p.paid ?? []), deal]; this.save(p);
      const total = legs.reduce((s, l) => s + l.qty, 0);
      let left = amount;
      for (const [i, l] of legs.entries()) {
        const part = i === legs.length - 1 ? left : Math.floor(amount * l.qty / total);
        left -= part;
        if (part > 0) {
          const r = await this.node.party!.wallet.send(l.counter.pay_to, part, asset);
          this.opts.log?.(`штраф ${deal}: ${part} ${asset} контрагенту — ${r.ok ? 'передано' : r.error}`);
        }
      }
    }
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        if (this.stopped) throw new AccordError('unavailable', 'площадка остановлена');
        const b = (req.body ?? {}) as { call?: unknown };
        if (typeof b.call !== 'string') throw new AccordError('bad_request', '{ call: "ISIN" }');
        const p = this.current(b.call);
        if (!p) throw new AccordError('not_found', 'по этой бумаге нет открытого периода');
        const terms: PeriodTerms = { market: p.market, asset: p.asset, currency: p.currency, closes_at: p.closes_at, reveal_window_ms: this.opts.reveal_window_ms,
          settle_ms: this.opts.settle_ms, margin_bp: this.opts.margin_bp, arbiters: this.opts.arbiters,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), credential: this.passport() as unknown as Json };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: Math.max(1000, Date.parse(p.closes_at) - Date.now()) };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('venue')) throw new AccordError('forbidden', 'в заявке нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,investor,venue') throw new AccordError('forbidden', 'в заявке роли investor, venue, arbiter');
        if (!this.opts.arbiters.includes(offer.roles.arbiter!)) throw new AccordError('forbidden', 'арбитр — не из нашего списка');
        const qt = q.terms as unknown as PeriodTerms, t = offer.terms as unknown as OrderTerms;
        const p = this.periods.get(qt.market);
        if (!p || t.market !== qt.market) throw new AccordError('forbidden', 'заявка — не на этот период');
        const left = Date.parse(p.closes_at) - Date.now();
        if (left <= 0) throw new AccordError('expired', 'приём заявок закрыт');
        if (!/^sha256:[0-9a-f]{64}$/.test(t.commit) || Object.values(p.orders).some(o => o.commit === t.commit)) throw new AccordError('forbidden', 'отпечаток заявки — новый sha256');
        if (Math.abs(t.reveal_ms - (left + this.opts.reveal_window_ms)) > this.tol) throw new AccordError('forbidden', 'срок раскрытия — закрытие плюс окно');
        const pay = t.payment;
        if (!pay || !this.opts.chains.includes(pay.chain) || pay.currency !== p.currency) throw new AccordError('forbidden', 'оплата арбитра — в валюте периода через доверенную сеть');
        if (!samePlan(pay.plan, orderPlan({ reveal_ms: t.reveal_ms, settle_ms: this.opts.settle_ms }))) throw new AccordError('forbidden', `план заявки не по профилю ${PROFILE}`);
        if (pay.keys?.venue !== qt.deal_key || !t.settle?.key || !t.settle.pay_to) throw new AccordError('forbidden', 'ключ площадки — из котировки; куда рассчитываться — в заявке');
      },
      concluded: async a => {
        const t = a.offer.terms as unknown as OrderTerms;
        const p = this.periods.get(t.market);
        if (p) { p.orders[offerId(a.offer)] = { commit: t.commit, settle: t.settle }; this.save(p); }
      },
      escrow: (e: DealEvent) => this.onEscrow(e),
      replay: true,
    };
  }

  private async onEscrow(e: DealEvent) {
    if (this.stopped) return;
    const st = this.settles.get(e.escrow);
    if (st) {
      // сделка расчёта: закрылась — исход исполнения решён
      if (e.kind === 'closed') {
        const refunded = !!(e.change.closure as { refunded?: boolean } | null)?.refunded;
        const p = this.periods.get(st.market)!, funded = this.node.party!.deal(e.escrow)?.funded_at;
        const late = funded !== undefined && funded > Date.parse(p.result!.closed_at) + this.opts.settle_ms + this.tol;
        await this.judge(e.escrow, !(refunded && late), !refunded || late);
      }
      return;
    }
    const d = this.node.deals().deal(e.escrow as HashId);
    if (!d || d.agreement.offer.profile !== PROFILE) return;
    const t = d.agreement.offer.terms as unknown as OrderTerms, p = this.periods.get(t.market), o = p?.orders[e.escrow];
    if (!p || !o) return;
    const f = e.change.fact as { event?: string; role?: string; data?: { order?: CallOrder; salt?: string; cover?: unknown } } | undefined;
    // раскрытие: заявка с солью и открытие покрытия (только теперь площадка видит сторону и размер)
    if (e.kind === 'fact' && f?.event === 'reveal' && f.role === 'investor' && !p.result && Date.parse(p.closes_at) <= Date.now()) {
      const ord = f.data?.order, salt = f.data?.salt;
      if (ord && typeof salt === 'string' && orderCommit({ market: p.market, ...ord, salt }) === o.commit) { o.order = { side: ord.side, qty: ord.qty, limit: ord.limit }; o.salt = salt; }
      const op = f.data?.cover ? await decryptFor<LineOpening>(f.data.cover as never, this.node.party!.keys) : null;
      const line = this.node.party!.deal(e.escrow)?.lines.find(l => l?.payout === ORDER_PAYOUT.venue);
      if (op && line && op.recipient.owner === this.node.payTo().owner && Wallet.checkOpening(op, line.cm) && this.node.party!.learnOpening(e.escrow, op)) o.cover = op;
      this.save(p);
    }
    // инвестор оспорил отметку — вносим гарантию платы арбитру (её удержат с проигравшего)
    if (e.kind === 'fact' && f?.event === 'disputed' && f.role === 'investor' && !p.disputes?.includes(e.escrow)
      && !(this.node.party!.deal(e.escrow)?.lines ?? []).some(l => l?.payout === ORDER_PAYOUT.arbiter && l.funder === 'venue')) {
      p.disputes = [...(p.disputes ?? []), e.escrow]; this.save(p);
      const offer = d.agreement.offer, arb = offer.roles.arbiter!;
      const r = await this.node.deposit(e.escrow as HashId, 'venue', p.currency, [{ payout: ORDER_PAYOUT.arbiter, cap: arbiterQuoteFee(offer.quotes.find(q => q.issuer === arb)!), to: t.payment.pay_to.arbiter as never }]);
      this.opts.log?.(`спор по заявке ${e.escrow}: гарантия арбитру ${r.ok ? 'внесена' : `не внесена: ${r.error}`}`);
    }
    // штраф из покрытия — нам по плану (или сколько присудил арбитр): передать пострадавшим
    if (e.kind === 'released' && e.line?.payout === ORDER_PAYOUT.venue && e.line.opening?.recipient.owner === this.node.payTo().owner) {
      const view = this.node.party!.deal(e.escrow);
      const src = [...(view?.facts ?? [])].reverse().find(x => (x.event === 'ruling' && x.role === 'arbiter') || (x.event === 'defaulted' && x.role === 'venue'));
      const cm = (src?.data as { deposit?: string; penalty?: string } | undefined)?.[src?.event === 'ruling' ? 'deposit' : 'penalty'];
      const got = typeof cm === 'string' ? this.node.party!.amount(cm)?.value ?? 0 : 0;
      // передаём, когда сами забрали строку (деньги или бумаги уже в нашем кошельке)
      const party = this.node.party!, idx = e.line.index;
      await party.wallet.waitUntil(() => party.deal(e.escrow)?.lines[idx]?.state === 'claimed');
      if (got > 0) await this.compensate(e.escrow, Math.min(got, e.line.opening.cap), e.line.opening.currency);
    }
  }
}

/** Карточка площадки и бумаги — в каталог индексатора (схема stocks). Цен в каталоге нет: цена — итог периода. */
export async function publishListings(v: Venue, indexer: Did, card: { name: string }, listings: { asset: string; name: string; currency: string }[]) {
  await v.node.publish(indexer, 'stocks', 'stocks.venue', card as unknown as Json);
  for (const l of listings) await v.node.publish(indexer, 'stocks', 'stocks.listing', l as unknown as Json);
}
