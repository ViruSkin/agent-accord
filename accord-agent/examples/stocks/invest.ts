// An investor at a person's agent (profile stocks/v0, ADR 0093): the venue's quote for a period (with a passport and a license),
// an order is a deal with the venue and an arbiter: the terms contain only a commitment, the order's cover is locked from submission (money at the
// limit, or securities), and the venue gets the opening of the cover only with the reveal. The reveal is a one-shot trigger at the moment
// of closing. On "filled" the agent itself checks the result, the fills and the settlement deals and moves the cover there (ADR 0094):
// the buyer — the money to the seller (opens the settlement deal), the seller — the securities as a deposit with a hidden condition.
import { verifyCredentialBundle, verifyCallResult, orderCommit, commonArbiters, arbiterQuoteFee, openDispute, sendEvidence, HttpChannel, toB64u,
  type Did, type Json, type Quote, type HashId, type CallOrder, type CallResult, writeJson, atTime } from 'accord-core';
import { encryptFor, type DealEvent } from '../../../accord-chain/src/index.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, VENUE_CLAIM, SETTLE_PAYOUT, ORDER_PAYOUT, legErrors, orderPlan, coverOf, settleId, settleSalt, settleCommit, settlePlan, settleKeys, movesOf, samePlan,
  type PeriodTerms, type Leg, type Move } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedPeriod { venue: Did; url: string; quote: Quote; terms: PeriodTerms }
/** Order outcome: not filled; filled (how many and at what price, whether settled); the mark does not follow the result — a dispute. */
export type OrderOutcome = { result: 'unfilled'; price: number | null } | { result: 'filled'; qty: number; price: number; settled: boolean; disputed?: true }
  | { result: 'disputed'; errors: string[] } | { result: 'unrevealed' };

/** An order in the agent's file: everything needed to continue from the same place after a restart (resumeOrders). */
interface OrderRec { id: HashId; venue: Did; terms: PeriodTerms; order: CallOrder; salt: string; commit: string; reveal_ms: number; ref: string; sref: string; reveal: boolean; settle: boolean }
const ordersFile = (a: Agent) => join(a.dir, 'stocks-orders.json');
const loadOrders = (a: Agent): Record<string, OrderRec> => existsSync(ordersFile(a)) ? JSON.parse(readFileSync(ordersFile(a), 'utf8')) : {};
const saveOrder = (a: Agent, r: OrderRec) => writeJson(ordersFile(a), { ...loadOrders(a), [r.id]: r });
/** What the agent is running now: triggers, subscriptions, orders. */
const running = new WeakMap<Agent, { timers: Set<() => void>; offs: Set<() => void>; ids: Set<string> }>();
const rt = (a: Agent) => { let r = running.get(a); if (!r) running.set(a, r = { timers: new Set(), offs: new Set(), ids: new Set() }); return r; };
/** Stop running orders (as when the agent shuts down): triggers and subscriptions are removed. */
export function stopOrders(a: Agent) { const r = running.get(a); if (!r) return; for (const cancel of r.timers) cancel(); for (const off of r.offs) off(); running.delete(a); }
/** After a restart: continue the orders from the file (reveal, move, dispute — by the network snapshot). Outcomes by order id. */
export function resumeOrders(a: Agent): Record<string, Promise<OrderOutcome>> {
  const out: Record<string, Promise<OrderOutcome>> = {};
  for (const r of Object.values(loadOrders(a))) if (!rt(a).ids.has(r.id)) out[r.id] = follow(a, r);
  return out;
}

/** A quote for a period in a security: a licensed venue, the period is open, the right security. */
export async function quotePeriod(agent: Agent, o: { venue: Did; url: string; asset: string }): Promise<CheckedPeriod> {
  const quote = await agent.deals.requestQuote(o.venue, o.url, { call: o.asset });
  const t = quote.terms as unknown as PeriodTerms;
  if (quote.profile !== PROFILE || t.asset !== o.asset) throw new Error('the quote is not for this security');
  const v = verifyCredentialBundle(t.credential, o.venue, (await agent.trust()).view);
  if (!v.ok) throw new Error(`venue's passport: ${v.errors.join('; ')}`);
  if (v.claims[VENUE_CLAIM] !== true) throw new Error('the venue has no trading organizer license');
  if (!(Date.parse(t.closes_at) > Date.now())) throw new Error('order entry is closed');
  return { venue: o.venue, url: o.url, quote, terms: t };
}

/**
 * Submit an order. reveal: false — do not reveal; settle: false — do not move the cover (this is how the penalty is tested). done —
 * the outcome after settlement.
 */
export async function placeOrder(agent: Agent, c: CheckedPeriod, o: { order: CallOrder; chain: ChainRef; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean; settle?: boolean }):
  Promise<{ id: HashId; cover: { currency: string; cap: number }; done: Promise<OrderOutcome> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const t = c.terms, party = agent.party!;
  const arb = commonArbiters(t.arbiters, o.arbiters.trusted.map(a => a.did))[0];
  if (!arb) throw new Error('there is no arbiter in common with the venue');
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
  if (!res.ok) throw new Error(`the order was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  party.bind(ref, id);
  const rec: OrderRec = { id, venue: c.venue, terms: t, order: o.order, salt, commit, reveal_ms, ref, sref, reveal: o.reveal !== false, settle: o.settle !== false };
  saveOrder(agent, rec);
  // the cover is a line to the venue without an opening: the venue learns the side and the size only from the reveal
  const lk = await party.lock(id, { plan, keys, currency: cover.currency, lines: [{ cap: cover.cap, to: t.pay_to }], seal: false });
  if (!lk.ok) throw new Error(`the cover was not locked: ${lk.error}`);
  return { id, cover, done: follow(agent, rec) };
}

/**
 * Run an order: reveal at the moment of closing; on "filled" check the result and move the cover into the settlement deals; a dispute
 * if the mark does not follow the result or the venue did not mark the settlement. After a restart, the same by the network snapshot: what is already
 * done (reveal, move, dispute) is not repeated.
 */
function follow(agent: Agent, rec: OrderRec): Promise<OrderOutcome> {
  const party = agent.party!, t = rec.terms, id = rec.id, sref = rec.sref, salt = rec.salt, commit = rec.commit, reveal_ms = rec.reveal_ms;
  const o = { order: rec.order, settle: rec.settle };
  const c = { venue: rec.venue };
  const R = rt(agent); R.ids.add(id);
  const later = (ms: number, fn: () => void) => { const cancel = atTime(Date.now() + ms, () => { R.timers.delete(cancel); fn(); }); R.timers.add(cancel); };
  party.bind(rec.ref, id);
  const facts = () => party.deal(id)?.facts ?? [];

  let legs: Leg[] = [], result: CallResult | null = null, disputed = false, contested: string[] | null = null;
  // moves from one cover line go one after another: each leaves the remainder as a new line
  let chain: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => Promise<unknown>) => (chain = chain.then(fn, fn));
  const coverLine = () => (party.deal(id)?.lines ?? []).findIndex((l, i, all) => l?.payout === ORDER_PAYOUT.venue && l.state === 'locked' && !!l.opening
    && all.slice(i + 1).every(x => x?.payout !== ORDER_PAYOUT.venue));
  const guard = async () => {
    const d = party.deal(id);
    if (!d || d.closed || d.facts.some(x => (x.event === 'settled' && x.role === 'venue') || (x.event === 'disputed' && x.role === 'investor'))) return;
    if (!legs.every(l => { const s = party.deal(l.settle); return !!s?.closed && !(s.closure as { refunded?: boolean } | null)?.refunded; })) return;
    const certs = await Promise.all(legs.map(l => party.closureCert(l.settle)));
    disputed = true;
    await disputeOrder(agent, id, 'all fills were settled, but the venue did not mark "settled"', { legs, certs } as unknown as Json);
  };
  /** Move part of the cover into the settlement deal of a fill. */
  const moveLeg = (l: Leg, r: CallResult) => serial(async () => {
    const f = r.fills.find(x => settleId(t.market, x) === l.settle)!;
    const sellerSalt = r.orders.find(x => x.deal === f.sell)!.salt!;
    const csalt = settleSalt(t.market, f, sellerSalt), commit = settleCommit(l.qty, t.asset, csalt);
    party.bind(sref, l.settle);
    const line = coverLine();
    if (line < 0) throw new Error('there is no cover line to move');
    const res = l.side === 'buy'
      ? await party.move({ escrow: id, line }, { escrow: l.settle, plan: settlePlan({ settle_ms: t.settle_ms, commit }), keys: settleKeys(l) }, [{ payout: SETTLE_PAYOUT.seller, cap: l.qty * r.price!, to: l.counter.pay_to }])
      : await party.move({ escrow: id, line }, { escrow: l.settle, role: 'seller' }, [{ payout: SETTLE_PAYOUT.buyer, cap: l.qty, to: l.counter.pay_to }], { min: l.qty, salt: csalt });
    if (!res.ok) throw new Error(`move into settlement ${l.settle}: ${res.error}`);
    // the next move is from the remainder: wait until the network marks the line as moved
    await new Promise<void>(ok => { const moved = () => party.deal(id)?.lines[line]?.state === 'claimed' && coverLine() >= 0 || !!party.deal(id)?.closed;
      if (moved()) return ok(); const off = agent.onDeals(e => { if (e.escrow === id && moved()) { off(); ok(); } }); });
  });

  let sellNow = () => {};
  const done = new Promise<OrderOutcome>(resolve => {
    const on = (e: DealEvent) => {
      if (e.escrow === id) {
        const f = e.change.fact as { event?: string; role?: string; data?: { result?: unknown; legs?: Leg[]; moves?: Move[] } } | undefined;
        if (e.kind === 'fact' && f?.role === 'venue' && !result && !contested && (f.event === 'filled' || f.event === 'unfilled')) {
          const v = verifyCallResult(f.data?.result, { organizer: c.venue, market: t.market, mine: { deal: id, commit, order: o.order } });
          let errs = !v.ok ? v.errors : f.event === 'unfilled' ? (v.mine?.qty ? ['by the result the order was filled, but the venue marked "unfilled"'] : [])
            : legErrors(t.market, (v as { result: CallResult }).result, id, f.data?.legs ?? [], v.mine?.fills ?? []);
          // the settlement deals to move into are exactly those derived from the result (plan, keys)
          if (!errs.length && v.ok && f.event === 'filled' && JSON.stringify(movesOf(t, v.result, f.data!.legs!)) !== JSON.stringify(f.data?.moves ?? null)) errs = ['the settlement deals in the mark do not follow the result'];
          if (errs.length) {
            // the mark does not follow the result: we do not move the cover; until the penalty is taken — a dispute, with the result and our order as evidence
            contested = errs;
            if (f.event === 'filled' && !facts().some(x => x.event === 'disputed' && x.role === 'investor')) void disputeOrder(agent, id, errs.join('; '), { result: f.data?.result ?? null, order: o.order, salt, legs: f.data?.legs ?? [] } as unknown as Json)
              .catch(err => console.error(`dispute ${id}: ${(err as Error).message}`));
            return;
          }
          if (!v.ok) return;
          result = v.result;
          if (f.event === 'unfilled') return;
          legs = f.data!.legs!;
          if (o.settle !== false && !party.deal(id)?.closed) {
            // the buyer opens the settlement deals at once; the seller — when the buyer has opened them (their money is already there)
            for (const l of legs) { party.bind(sref, l.settle); if (l.side === 'buy' && !(party.deal(l.settle)?.lines ?? []).some(x => x?.funder === 'buyer')) void moveLeg(l, v.result).catch(err => console.error((err as Error).message)); }
            sellNow();
            // one-shot trigger before the penalty deadline: settled, but the venue did not mark it — a dispute
            const P = (party.deal(id)?.funded_at ?? Date.now()) + reveal_ms + 3 * t.settle_ms;
            later(P - t.settle_ms / 2 - Date.now(), () => void guard().catch(err => console.error(`dispute ${id}: ${(err as Error).message}`)));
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
      // a settlement deal where we are the seller: the buyer opened it, the money is for us — check it and move the securities
      const leg = legs.find(l => l.settle === e.escrow);
      if (leg && e.kind === 'line') trySell(leg);
    };
    const off = agent.onDeals(on, { replay: true });
    R.offs.add(off);
    // the order closed while the agent was off (the network snapshot does not repeat closed deals): the outcome comes from its facts
    const d = party.deal(id);
    if (d?.closed) { for (const f of d.facts) on({ escrow: id, kind: 'fact', change: { kind: 'fact', fact: f as unknown as Json } } as DealEvent); on({ escrow: id, kind: 'closed', change: { kind: 'closed' } } as DealEvent); }
    // seller: the buyer's money is already in the settlement deal (the event may have come before our "filled" mark) — move the securities
    const sold = new Set<string>();
    function trySell(leg: Leg) {
      const r = result, d = party.deal(leg.settle);
      if (leg.side !== 'sell' || o.settle === false || !r || !d || sold.has(leg.settle)) return;
      const op = d.lines.find(x => x?.payout === SETTLE_PAYOUT.seller && x.opening && agent.paysUs(x.opening.recipient.owner))?.opening;
      if (!op) return;
      sold.add(leg.settle);
      const f = r.fills.find(x => settleId(t.market, x) === leg.settle)!;
      const commit = settleCommit(leg.qty, t.asset, settleSalt(t.market, f, r.orders.find(x => x.deal === f.sell)!.salt!));
      if (op.currency !== t.currency || op.cap !== leg.qty * r.price!) { console.error(`settlement ${leg.settle}: the buyer moved the wrong amount`); return; }
      if (!samePlan(d.plan, settlePlan({ settle_ms: t.settle_ms, commit })) || d.keys.seller !== leg.me.key) { console.error(`settlement ${leg.settle}: the deal does not follow the result`); return; }
      if (d.lines.some(x => x?.payout === SETTLE_PAYOUT.buyer)) return;
      void moveLeg(leg, r).catch(err => console.error((err as Error).message));
    }
    sellNow = () => legs.forEach(trySell);
  });

  if (rec.reveal && !facts().some(x => x.event === 'reveal' && x.role === 'investor')) later(Date.parse(t.closes_at) - Date.now() + 300, () => void (async () => {
    const op = party.opening(id, 0);
    const r = await agent.deals.fact(id, 'reveal', { order: o.order as unknown as Json, salt, cover: (op ? await encryptFor(op, c.venue) : null) as unknown as Json }, 'investor') as { ok: boolean; error?: string };
    if (!r.ok) console.error(`reveal ${id}: ${r.error}`);
  })());
  return done;
}

/**
 * A dispute over an order: the "disputed" fact stops the penalty payout; we put up a guarantee of the arbiter fee (the loser pays) and
 * file a statement; the evidence goes in a second message.
 */
export async function disputeOrder(agent: Agent, id: HashId, reason: string, evidence: Json = null) {
  const a = agent.deals.agreement(id);
  const arb = a?.offer.roles.arbiter;
  if (!a || a.offer.profile !== PROFILE || !arb) throw new Error('no such order');
  const t = a.offer.terms as unknown as { arbiter_url: string; payment: { pay_to: Record<string, Json> } };
  const fee = arbiterQuoteFee(a.offer.quotes.find(q => q.issuer === arb)!);
  const f = await agent.deals.fact(id, 'disputed', { reason }, 'investor') as { ok: boolean; error?: string | null };
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: ORDER_PAYOUT.arbiter, cap: fee, to: t.payment.pay_to.arbiter as never }], 'investor') as { ok: boolean; error?: string | null };
  if (!d.ok) throw new Error(`the arbiter fee was not put up: ${d.error}`);
  const ch = new HttpChannel(t.arbiter_url);
  const c = await openDispute(ch, agent.keys, arb, id, reason);
  return evidence === null ? c : sendEvidence(ch, agent.keys, arb, id, 'evidence', evidence);
}
