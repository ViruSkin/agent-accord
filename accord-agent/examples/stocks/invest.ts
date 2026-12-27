// Инвестор у агента человека (профиль stocks/v0, ADR 0093): котировка периода у площадки (с паспортом и лицензией),
// заявка — сделка с площадкой и арбитром: в условиях только отпечаток, покрытие заявки заблокировано с подачи (деньги по
// пределу или бумаги), открытие покрытия площадка получает только с раскрытием. Раскрытие — разовым триггером в момент
// закрытия. По «filled» агент сам проверяет итог, исполнения и сделки расчёта и переносит покрытие туда (ADR 0094):
// покупатель — деньги продавцу (открывает сделку расчёта), продавец — бумаги залогом со скрытым условием.
import { verifyCredentialBundle, verifyCallResult, orderCommit, commonArbiters, arbiterQuoteFee, openDispute, sendEvidence, HttpChannel, toB64u,
  type Did, type Json, type Quote, type HashId, type CallOrder, type CallResult } from 'accord-core';
import { encryptFor, type DealEvent } from '../../../accord-chain/src/index.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, VENUE_CLAIM, SETTLE_PAYOUT, ORDER_PAYOUT, legErrors, orderPlan, coverOf, settleId, settleSalt, settleCommit, settlePlan, settleKeys, movesOf, samePlan,
  type PeriodTerms, type Leg, type Move } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedPeriod { venue: Did; url: string; quote: Quote; terms: PeriodTerms }
/** Исход заявки: не исполнена; исполнена (сколько и по какой цене, рассчитана ли); отметка не по итогу — спор. */
export type OrderOutcome = { result: 'unfilled'; price: number | null } | { result: 'filled'; qty: number; price: number; settled: boolean; disputed?: true }
  | { result: 'disputed'; errors: string[] } | { result: 'unrevealed' };

/** Заявка в файле агента: всё, чтобы после перезапуска продолжить с того же места (resumeOrders). */
interface OrderRec { id: HashId; venue: Did; terms: PeriodTerms; order: CallOrder; salt: string; commit: string; reveal_ms: number; ref: string; sref: string; reveal: boolean; settle: boolean }
const ordersFile = (a: Agent) => join(a.dir, 'stocks-orders.json');
const loadOrders = (a: Agent): Record<string, OrderRec> => existsSync(ordersFile(a)) ? JSON.parse(readFileSync(ordersFile(a), 'utf8')) : {};
const saveOrder = (a: Agent, r: OrderRec) => writeFileSync(ordersFile(a), JSON.stringify({ ...loadOrders(a), [r.id]: r }, null, 2) + '\n');
/** Что сейчас ведёт агент: триггеры, подписки, заявки. */
const running = new WeakMap<Agent, { timers: Set<ReturnType<typeof setTimeout>>; offs: Set<() => void>; ids: Set<string> }>();
const rt = (a: Agent) => { let r = running.get(a); if (!r) running.set(a, r = { timers: new Set(), offs: new Set(), ids: new Set() }); return r; };
/** Остановить ведение заявок (как при выключении агента): триггеры и подписки сняты. */
export function stopOrders(a: Agent) { const r = running.get(a); if (!r) return; for (const t of r.timers) clearTimeout(t); for (const off of r.offs) off(); running.delete(a); }
/** После перезапуска: продолжить заявки из файла (раскрытие, перенос, спор — по снимку сети). Исходы — по id заявки. */
export function resumeOrders(a: Agent): Record<string, Promise<OrderOutcome>> {
  const out: Record<string, Promise<OrderOutcome>> = {};
  for (const r of Object.values(loadOrders(a))) if (!rt(a).ids.has(r.id)) out[r.id] = follow(a, r);
  return out;
}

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
 * Подать заявку. reveal: false — не раскрывать; settle: false — не переносить покрытие (так проверяют штраф). done —
 * исход после расчёта.
 */
export async function placeOrder(agent: Agent, c: CheckedPeriod, o: { order: CallOrder; chain: ChainRef; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean; settle?: boolean }):
  Promise<{ id: HashId; cover: { currency: string; cap: number }; done: Promise<OrderOutcome> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const t = c.terms, party = agent.party!;
  const arb = commonArbiters(t.arbiters, o.arbiters.trusted.map(a => a.did))[0];
  if (!arb) throw new Error('нет общего арбитра с площадкой');
  const aUrl = o.arbiters.trusted.find(a => a.did === arb)!.url;
  const cover = coverOf(t, o.order);
  const aq = await agent.deals.requestArbiterQuote(arb, aUrl, PROFILE, { amount: o.order.qty * o.order.limit, currency: t.currency });
  const at = aq.terms as unknown as { deal_key: Did; pay_to: Json };
  const salt = toB64u(crypto.getRandomValues(new Uint8Array(32)));
  const commit = orderCommit({ market: t.market, ...o.order, salt });
  const reveal_ms = Date.parse(t.closes_at) - Date.now() + t.reveal_window_ms;
  const ref = `order:${c.quote.id}`, sref = `settle:${c.quote.id}`;
  const settle = { key: agent.dealKey(sref), pay_to: agent.payTo() };
  const plan = orderPlan({ reveal_ms, settle_ms: t.settle_ms }), keys = { investor: agent.dealKey(ref), venue: t.deal_key, arbiter: at.deal_key };
  const res = await agent.deals.propose({ profile: PROFILE, roles: { investor: agent.did, venue: c.venue, arbiter: arb },
    terms: { market: t.market, commit, reveal_ms, settle, arbiter_url: aUrl, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.currency,
      plan, keys, pay_to: { investor: agent.payTo(), venue: t.pay_to, arbiter: at.pay_to } } } as unknown as Json,
    quotes: [c.quote, aq], urls: { [c.venue]: c.url, [arb]: aUrl } });
  if (!res.ok) throw new Error(`заявка не принята: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  party.bind(ref, id);
  const rec: OrderRec = { id, venue: c.venue, terms: t, order: o.order, salt, commit, reveal_ms, ref, sref, reveal: o.reveal !== false, settle: o.settle !== false };
  saveOrder(agent, rec);
  // покрытие — строкой площадке без открытия: сторону и размер площадка узнает только из раскрытия
  const lk = await party.lock(id, { plan, keys, currency: cover.currency, lines: [{ cap: cover.cap, to: t.pay_to }], seal: false });
  if (!lk.ok) throw new Error(`покрытие не заблокировано: ${lk.error}`);
  return { id, cover, done: follow(agent, rec) };
}

/**
 * Вести заявку: раскрыть в момент закрытия; по «filled» проверить итог и перенести покрытие в сделки расчёта; спор,
 * если отметка не по итогу или площадка не отметила расчёт. После перезапуска то же самое по снимку сети: что уже
 * сделано (раскрытие, перенос, спор), не повторяется.
 */
function follow(agent: Agent, rec: OrderRec): Promise<OrderOutcome> {
  const party = agent.party!, t = rec.terms, id = rec.id, sref = rec.sref, salt = rec.salt, commit = rec.commit, reveal_ms = rec.reveal_ms;
  const o = { order: rec.order, settle: rec.settle };
  const c = { venue: rec.venue };
  const R = rt(agent); R.ids.add(id);
  const later = (ms: number, fn: () => void) => { const h = setTimeout(() => { R.timers.delete(h); fn(); }, Math.max(0, ms)); R.timers.add(h); };
  party.bind(rec.ref, id);
  const facts = () => party.deal(id)?.facts ?? [];

  let legs: Leg[] = [], result: CallResult | null = null, disputed = false, contested: string[] | null = null;
  // переносы из одной строки покрытия — по очереди: каждый оставляет остаток новой строкой
  let chain: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => Promise<unknown>) => (chain = chain.then(fn, fn));
  const coverLine = () => (party.deal(id)?.lines ?? []).findIndex((l, i, all) => l?.payout === ORDER_PAYOUT.venue && l.state === 'locked' && !!l.opening
    && all.slice(i + 1).every(x => x?.payout !== ORDER_PAYOUT.venue));
  const guard = async () => {
    const d = party.deal(id);
    if (!d || d.closed || d.facts.some(x => (x.event === 'settled' || x.event === 'disputed') && x.role !== 'arbiter')) return;
    if (!legs.every(l => { const s = party.deal(l.settle); return !!s?.closed && !(s.closure as { refunded?: boolean } | null)?.refunded; })) return;
    const certs = await Promise.all(legs.map(l => party.closureCert(l.settle)));
    disputed = true;
    await disputeOrder(agent, id, 'рассчитался по всем исполнениям, а площадка не отметила «settled»', { legs, certs } as unknown as Json);
  };
  /** Перенести часть покрытия в сделку расчёта исполнения. */
  const moveLeg = (l: Leg, r: CallResult) => serial(async () => {
    const f = r.fills.find(x => settleId(t.market, x) === l.settle)!;
    const sellerSalt = r.orders.find(x => x.deal === f.sell)!.salt!;
    const csalt = settleSalt(t.market, f, sellerSalt), commit = settleCommit(l.qty, t.asset, csalt);
    party.bind(sref, l.settle);
    const line = coverLine();
    if (line < 0) throw new Error('нет строки покрытия для переноса');
    const res = l.side === 'buy'
      ? await party.move({ escrow: id, line }, { escrow: l.settle, plan: settlePlan({ settle_ms: t.settle_ms, commit }), keys: settleKeys(l) }, [{ payout: SETTLE_PAYOUT.seller, cap: l.qty * r.price!, to: l.counter.pay_to }])
      : await party.move({ escrow: id, line }, { escrow: l.settle, role: 'seller' }, [{ payout: SETTLE_PAYOUT.buyer, cap: l.qty, to: l.counter.pay_to }], { min: l.qty, salt: csalt });
    if (!res.ok) throw new Error(`перенос в расчёт ${l.settle}: ${res.error}`);
    // следующий перенос — из остатка: дождаться, когда сеть отметит строку перенесённой
    await new Promise<void>(ok => { const moved = () => party.deal(id)?.lines[line]?.state === 'claimed' && coverLine() >= 0 || !!party.deal(id)?.closed;
      if (moved()) return ok(); const off = agent.onDeals(e => { if (e.escrow === id && moved()) { off(); ok(); } }); });
  });

  let sellNow = () => {};
  const done = new Promise<OrderOutcome>(resolve => {
    const on = (e: DealEvent) => {
      if (e.escrow === id) {
        const f = e.change.fact as { event?: string; role?: string; data?: { result?: unknown; legs?: Leg[]; moves?: Move[] } } | undefined;
        if (e.kind === 'fact' && f?.role === 'venue' && (f.event === 'filled' || f.event === 'unfilled')) {
          const v = verifyCallResult(f.data?.result, { organizer: c.venue, market: t.market, mine: { deal: id, commit, order: o.order } });
          let errs = !v.ok ? v.errors : f.event === 'unfilled' ? (v.mine?.qty ? ['по итогу заявка исполнена, а площадка отметила «unfilled»'] : [])
            : legErrors(t.market, (v as { result: CallResult }).result, id, f.data?.legs ?? [], v.mine?.fills ?? []);
          // сделки расчёта, куда переносить, — ровно те, что выводятся из итога (план, ключи)
          if (!errs.length && v.ok && f.event === 'filled' && JSON.stringify(movesOf(t, v.result, f.data!.legs!)) !== JSON.stringify(f.data?.moves ?? null)) errs = ['сделки расчёта в отметке — не по итогу'];
          if (errs.length) {
            // отметка не по итогу: покрытие не переносим; пока штраф не взят — спор, доказательства — итог и наша заявка
            contested = errs;
            if (f.event === 'filled' && !facts().some(x => x.event === 'disputed' && x.role === 'investor')) void disputeOrder(agent, id, errs.join('; '), { result: f.data?.result ?? null, order: o.order, salt, legs: f.data?.legs ?? [] } as unknown as Json)
              .catch(err => console.error(`спор ${id}: ${(err as Error).message}`));
            return;
          }
          if (!v.ok) return;
          result = v.result;
          if (f.event === 'unfilled') return;
          legs = f.data!.legs!;
          if (o.settle !== false && !party.deal(id)?.closed) {
            // покупатель открывает сделки расчёта сразу; продавец — когда покупатель открыл (деньги ему уже там)
            for (const l of legs) { party.bind(sref, l.settle); if (l.side === 'buy' && !(party.deal(l.settle)?.lines ?? []).some(x => x?.funder === 'buyer')) void moveLeg(l, v.result).catch(err => console.error((err as Error).message)); }
            sellNow();
            // разовый триггер до срока штрафа: рассчитались, а площадка не отметила — спор
            const P = (party.deal(id)?.funded_at ?? Date.now()) + reveal_ms + 3 * t.settle_ms;
            later(P - t.settle_ms / 2 - Date.now(), () => void guard().catch(err => console.error(`спор ${id}: ${(err as Error).message}`)));
          }
        }
        if (e.kind === 'closed') {
          off(); R.offs.delete(off);
          const settled = (party.deal(id)?.facts ?? []).some(x => x.event === 'settled' && x.role === 'venue');
          if (contested) resolve({ result: 'disputed', errors: contested });
          else if (!result) resolve({ result: 'unrevealed' });
          else if (!legs.length) resolve({ result: 'unfilled', price: result.price });
          else resolve({ result: 'filled', qty: legs.reduce((s, l) => s + l.qty, 0), price: result.price!, settled, ...(disputed ? { disputed: true as const } : {}) });
        }
        return;
      }
      // сделка расчёта, где мы продавец: покупатель её открыл, деньги нам — сверить и перенести бумаги
      const leg = legs.find(l => l.settle === e.escrow);
      if (leg && e.kind === 'line') trySell(leg);
    };
    const off = agent.onDeals(on, { replay: true });
    R.offs.add(off);
    // заявка закрылась, пока агент был выключен (снимок сети закрытые сделки не повторяет): исход — по её фактам
    const d = party.deal(id);
    if (d?.closed) { for (const f of d.facts) on({ escrow: id, kind: 'fact', change: { kind: 'fact', fact: f as unknown as Json } } as DealEvent); on({ escrow: id, kind: 'closed', change: { kind: 'closed' } } as DealEvent); }
    // продавец: деньги покупателя уже в сделке расчёта (событие могло прийти раньше нашей отметки «filled») — переносим бумаги
    const sold = new Set<string>();
    function trySell(leg: Leg) {
      const r = result, d = party.deal(leg.settle);
      if (leg.side !== 'sell' || o.settle === false || !r || !d || sold.has(leg.settle)) return;
      const op = d.lines.find(x => x?.payout === SETTLE_PAYOUT.seller && x.opening?.recipient.owner === agent.payTo().owner)?.opening;
      if (!op) return;
      sold.add(leg.settle);
      const f = r.fills.find(x => settleId(t.market, x) === leg.settle)!;
      const commit = settleCommit(leg.qty, t.asset, settleSalt(t.market, f, r.orders.find(x => x.deal === f.sell)!.salt!));
      if (op.currency !== t.currency || op.cap !== leg.qty * r.price!) { console.error(`расчёт ${leg.settle}: покупатель перенёс не ту сумму`); return; }
      if (!samePlan(d.plan, settlePlan({ settle_ms: t.settle_ms, commit })) || d.keys.seller !== leg.me.key) { console.error(`расчёт ${leg.settle}: сделка не по итогу`); return; }
      if (d.lines.some(x => x?.payout === SETTLE_PAYOUT.buyer)) return;
      void moveLeg(leg, r).catch(err => console.error((err as Error).message));
    }
    sellNow = () => legs.forEach(trySell);
  });

  if (rec.reveal && !facts().some(x => x.event === 'reveal' && x.role === 'investor')) later(Date.parse(t.closes_at) - Date.now() + 300, () => void (async () => {
    const op = party.opening(id, 0);
    const r = await agent.deals.fact(id, 'reveal', { order: o.order as unknown as Json, salt, cover: (op ? await encryptFor(op, c.venue) : null) as unknown as Json }, 'investor') as { ok: boolean; error?: string };
    if (!r.ok) console.error(`раскрытие ${id}: ${r.error}`);
  })());
  return done;
}

/**
 * Спор по заявке: факт «disputed» останавливает выплату штрафа; вносим гарантию платы арбитру (платит проигравший) и
 * подаём заявление; доказательства — вторым сообщением.
 */
export async function disputeOrder(agent: Agent, id: HashId, reason: string, evidence: Json = null) {
  const a = agent.deals.agreement(id);
  const arb = a?.offer.roles.arbiter;
  if (!a || a.offer.profile !== PROFILE || !arb) throw new Error('нет такой заявки');
  const t = a.offer.terms as unknown as { arbiter_url: string; payment: { pay_to: Record<string, Json> } };
  const fee = arbiterQuoteFee(a.offer.quotes.find(q => q.issuer === arb)!);
  const f = await agent.deals.fact(id, 'disputed', { reason }, 'investor') as { ok: boolean; error?: string | null };
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: ORDER_PAYOUT.arbiter, cap: fee, to: t.payment.pay_to.arbiter as never }], 'investor') as { ok: boolean; error?: string | null };
  if (!d.ok) throw new Error(`плата арбитру не внесена: ${d.error}`);
  const ch = new HttpChannel(t.arbiter_url);
  const c = await openDispute(ch, agent.keys, arb, id, reason);
  return evidence === null ? c : sendEvidence(ch, agent.keys, arb, id, 'доказательства', evidence);
}
