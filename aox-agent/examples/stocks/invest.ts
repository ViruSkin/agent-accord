// Инвестор у агента человека (профиль stocks/v0, ADR 0093): котировка периода у площадки (с паспортом и лицензией),
// заявка — сделка с площадкой и арбитром: в условиях только отпечаток, задаток — по пределу заявки. Раскрытие — разовым
// триггером в момент закрытия. По «filled» агент сам проверяет итог (подпись, пересчёт цены, своя заявка) и
// рассчитывается с контрагентом напрямую: покупатель блокирует деньги, продавец вносит бумаги со скрытым условием.
import { verifyCredentialBundle, verifyCallResult, orderCommit, commonArbiters, arbiterQuoteFee, openDispute, sendEvidence, HttpChannel, toB64u, type Did, type Json, type Quote, type HashId, type CallOrder, type CallResult } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, VENUE_CLAIM, SETTLE_PAYOUT, orderPlan, depositNeeded, settleId, settleSalt, settleCommit, settlePlan, samePlan, type PeriodTerms, type FilledData, type Leg } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedPeriod { venue: Did; url: string; quote: Quote; terms: PeriodTerms }
/** Исход заявки: не исполнена; исполнена и рассчитана (сколько бумаг и по какой цене); итог не сошёлся — к арбитру. */
export type OrderOutcome = { result: 'unfilled'; price: number | null } | { result: 'filled'; qty: number; price: number; settled: boolean; disputed?: true }
  | { result: 'disputed'; errors: string[] } | { result: 'unrevealed' };

/** Котировка периода по бумаге: площадка с лицензией, период открыт, бумага та. */
export async function quotePeriod(agent: Agent, o: { venue: Did; url: string; asset: string }): Promise<CheckedPeriod> {
  const quote = await agent.deals.requestQuote(o.venue, o.url, { call: o.asset });
  const t = quote.terms as unknown as PeriodTerms;
  if (quote.profile !== PROFILE || t.asset !== o.asset) throw new Error('котировка — не на эту бумагу');
  const v = verifyCredentialBundle(t.credential, o.venue, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт площадки: ${v.errors.join('; ')}`);
  if (v.claims[VENUE_CLAIM] !== true) throw new Error('у площадки нет лицензии организатора торгов');
  if (!(Date.parse(t.closes_at) > Date.now())) throw new Error('приём заявок закрыт');
  return { venue: o.venue, url: o.url, quote, terms: t };
}

/**
 * Подать заявку. reveal: false — не раскрывать; settle: false — не рассчитываться (так проверяют, что задаток
 * теряется). done — исход после расчёта.
 */
export async function placeOrder(agent: Agent, c: CheckedPeriod, o: { order: CallOrder; chain: ChainRef; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean; settle?: boolean }):
  Promise<{ id: HashId; deposit: number; done: Promise<OrderOutcome> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const t = c.terms, party = agent.party!;
  const arb = commonArbiters(t.arbiters, o.arbiters.trusted.map(a => a.did))[0];
  if (!arb) throw new Error('нет общего арбитра с площадкой');
  const aUrl = o.arbiters.trusted.find(a => a.did === arb)!.url;
  const deposit = depositNeeded(t, o.order);
  const aq = await agent.deals.requestArbiterQuote(arb, aUrl, PROFILE, { amount: deposit, currency: t.currency });
  const at = aq.terms as unknown as { deal_key: Did; pay_to: Json };
  const salt = toB64u(crypto.getRandomValues(new Uint8Array(32)));
  const commit = orderCommit({ market: t.market, ...o.order, salt });
  const reveal_ms = Date.parse(t.closes_at) - Date.now() + t.reveal_window_ms;
  const ref = `order:${c.quote.id}`, sref = `settle:${c.quote.id}`;
  const settle = { key: agent.dealKey(sref), pay_to: agent.payTo() };
  const res = await agent.deals.propose({ profile: PROFILE, roles: { investor: agent.did, venue: c.venue, arbiter: arb },
    terms: { market: t.market, commit, reveal_ms, settle, arbiter_url: aUrl, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.currency,
      plan: orderPlan({ reveal_ms, settle_ms: t.settle_ms }), keys: { investor: agent.dealKey(ref), venue: t.deal_key, arbiter: at.deal_key },
      pay_to: { investor: agent.payTo(), venue: t.pay_to, arbiter: at.pay_to } } } as unknown as Json,
    quotes: [c.quote, aq], urls: { [c.venue]: c.url, [arb]: aUrl } });
  if (!res.ok) throw new Error(`заявка не принята: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  party.bind(ref, id);

  let legs: Leg[] = [], result: CallResult | null = null, disputed = false;
  const guard = async () => {
    const d = party.deal(id);
    if (!d || d.closed || d.facts.some(x => x.event === 'settled' && x.role === 'venue')) return;
    if (!legs.every(l => { const s = party.deal(l.settle); return !!s?.closed && !(s.closure as { refunded?: boolean } | null)?.refunded; })) return;
    const certs = await Promise.all(legs.map(l => party.closureCert(l.settle)));
    disputed = true;
    await disputeOrder(agent, id, 'рассчитался по всем исполнениям, а площадка не отметила «settled»', { legs, certs } as unknown as Json);
  };
  const done = new Promise<OrderOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      // сделка заявки
      if (e.escrow === id) {
        const f = e.change.fact as { event?: string; role?: string; data?: { result?: unknown; legs?: Leg[] } } | undefined;
        if (e.kind === 'fact' && f?.role === 'venue' && (f.event === 'filled' || f.event === 'unfilled')) {
          const v = verifyCallResult(f.data?.result, { organizer: c.venue, market: t.market, mine: { deal: id, commit, order: o.order } });
          if (!v.ok) { off(); resolve({ result: 'disputed', errors: v.errors }); return; }
          result = v.result;
          if (f.event === 'unfilled') {
            if (v.mine?.qty) { off(); resolve({ result: 'disputed', errors: ['по итогу заявка исполнена, а площадка отметила «unfilled»'] }); }
            return;
          }
          const errs = legErrors(t.market, v.result, id, f.data?.legs ?? [], v.mine?.fills ?? []);
          if (errs.length) { off(); resolve({ result: 'disputed', errors: errs }); return; }
          legs = f.data!.legs!;
          if (o.settle !== false) {
            void settleLegs(agent, sref, t, v.result, legs).catch(err => console.error(`расчёт ${id}: ${(err as Error).message}`));
            // разовый триггер до срока задатка: рассчитались, а площадка не отметила — спор, пока задаток не ушёл
            const P = (party.deal(id)?.funded_at ?? Date.now()) + reveal_ms + 3 * t.settle_ms;
            setTimeout(() => void guard().catch(err => console.error(`спор ${id}: ${(err as Error).message}`)), Math.max(0, P - t.settle_ms / 2 - Date.now()));
          }
        }
        if (e.kind === 'closed') {
          off();
          const settled = (party.deal(id)?.facts ?? []).some(x => x.event === 'settled' && x.role === 'venue');
          if (!result) resolve({ result: 'unrevealed' });
          else if (!legs.length) resolve({ result: 'unfilled', price: result.price });
          else resolve({ result: 'filled', qty: legs.reduce((s, l) => s + l.qty, 0), price: result.price!, settled, ...(disputed ? { disputed: true as const } : {}) });
        }
        return;
      }
      // сделка расчёта, где мы продавец: деньги покупателя пришли нам — внести бумаги
      const leg = legs.find(l => l.settle === e.escrow);
      if (leg?.side === 'sell' && o.settle !== false && e.kind === 'line' && e.line?.payout === SETTLE_PAYOUT.seller && e.line.opening?.recipient.owner === agent.payTo().owner)
        void sellerDeposit(agent, t, result!, leg, e).catch(err => console.error(`расчёт ${e.escrow}: ${(err as Error).message}`));
    }, { replay: true });
  });

  const f = await agent.deals.fund(id, [{ cap: deposit, to: t.pay_to }]);
  if (!f.ok) throw new Error(`задаток не заблокирован: ${(f as { error?: string }).error}`);
  if (o.reveal !== false) setTimeout(() => void agent.deals.fact(id, 'reveal', { order: o.order as unknown as Json, salt }, 'investor')
    .then(r => { if (!(r as { ok: boolean }).ok) console.error(`раскрытие ${id}: ${(r as { error?: string }).error}`); }), Math.max(0, Date.parse(t.closes_at) - Date.now() + 300));
  return { id, deposit, done };
}

/** Исполнения в отметке площадки — ровно наши по итогу, сделки расчёта выведены из итога, наш адрес — наш. */
function legErrors(market: string, r: CallResult, me: string, legs: Leg[], fills: { buy: string; sell: string; qty: number }[]): string[] {
  if (legs.length !== fills.length) return ['исполнения в отметке не совпадают с итогом'];
  for (const [i, f] of fills.entries()) {
    const l = legs[i]!;
    if (l.settle !== settleId(market, f) || l.qty !== f.qty || l.side !== (f.buy === me ? 'buy' : 'sell')) return ['исполнение в отметке — не по итогу'];
  }
  return r.price === null ? ['исполнения без цены'] : [];
}

/** Покупатель: по каждому исполнению — сделка расчёта, деньги продавцу; бумаги придут залогом продавца. */
async function settleLegs(agent: Agent, sref: string, t: PeriodTerms, r: CallResult, legs: Leg[]) {
  const party = agent.party!;
  for (const l of legs) {
    party.bind(sref, l.settle);
    if (l.side !== 'buy') continue;
    const f = r.fills.find(x => settleId(t.market, x) === l.settle)!;
    const sellerSalt = r.orders.find(x => x.deal === f.sell)!.salt!;
    const commit = settleCommit(l.qty, t.asset, settleSalt(t.market, f, sellerSalt));
    const res = await party.lock(l.settle, { plan: settlePlan({ settle_ms: t.settle_ms, commit }), keys: { buyer: l.me.key, seller: l.counter.key, venue: l.watch },
      currency: t.currency, lines: [{ cap: l.qty * r.price!, to: l.counter.pay_to }] });
    if (!res.ok) throw new Error(`деньги не заблокированы: ${res.error}`);
  }
}

/** Продавец: деньги покупателя — по итогу (сумма, валюта, план) — вносим бумаги с доказательством скрытого условия. */
async function sellerDeposit(agent: Agent, t: PeriodTerms, r: CallResult, l: Leg, e: DealEvent) {
  const party = agent.party!, d = party.deal(l.settle);
  const f = r.fills.find(x => settleId(t.market, x) === l.settle)!;
  const sellerSalt = r.orders.find(x => x.deal === f.sell)!.salt!;
  const salt = settleSalt(t.market, f, sellerSalt), commit = settleCommit(l.qty, t.asset, salt);
  const op = e.line!.opening!;
  if (op.currency !== t.currency || op.cap !== l.qty * r.price!) throw new Error('покупатель заблокировал не ту сумму');
  if (!d || !samePlan(d.plan, settlePlan({ settle_ms: t.settle_ms, commit })) || d.keys.seller !== l.me.key || d.keys.buyer !== l.counter.key) throw new Error('сделка расчёта — не по итогу');
  if ((d.lines ?? []).some(x => x?.payout === SETTLE_PAYOUT.buyer)) return;           // уже внесли (повтор события)
  const res = await party.deposit(l.settle, 'seller', t.asset, [{ payout: SETTLE_PAYOUT.buyer, cap: l.qty, to: l.counter.pay_to }], { min: l.qty, salt });
  if (!res.ok) throw new Error(`бумаги не внесены: ${res.error}`);
}

/**
 * Спор по заявке: факт «disputed» останавливает выплату задатка; вносим гарантию платы арбитру (платит проигравший) и
 * подаём заявление. evidence — например, исполнения и справки сети о закрытии сделок расчёта.
 */
export async function disputeOrder(agent: Agent, id: HashId, reason: string, evidence: Json = null) {
  const a = agent.deals.agreement(id);
  const arb = a?.offer.roles.arbiter;
  if (!a || a.offer.profile !== PROFILE || !arb) throw new Error('нет такой заявки');
  const t = a.offer.terms as unknown as { arbiter_url: string; payment: { pay_to: Record<string, Json> } };
  const fee = arbiterQuoteFee(a.offer.quotes.find(q => q.issuer === arb)!);
  const f = await agent.deals.fact(id, 'disputed', { reason }, 'investor') as { ok: boolean; error?: string | null };
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: 1, cap: fee, to: t.payment.pay_to.arbiter as never }], 'investor') as { ok: boolean; error?: string | null };
  if (!d.ok) throw new Error(`плата арбитру не внесена: ${d.error}`);
  const ch = new HttpChannel(t.arbiter_url);
  const c = await openDispute(ch, agent.keys, arb, id, reason);
  return evidence === null ? c : sendEvidence(ch, agent.keys, arb, id, 'доказательства', evidence);
}
