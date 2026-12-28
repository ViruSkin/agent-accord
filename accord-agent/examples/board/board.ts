// Classifieds board at a person's agent (board/v0, ADR 0018). The person is the listing's author and the seller: they need no
// node of their own, their agent (gateway) handles quotes and agreements. The buyer is also a person with their own agent.
import { factBy } from '../../../accord-chain/src/index.ts';
import { AccordError, verifyOffer, verifyQuote, commonArbiters, pickArbiter, arbiterQuoteFee, openDispute, HttpChannel, type Did, type Json, type HashId, type Quote, type Offer, type SignedRecord, type DealBehavior, type ProximityLink, writeJson, readJson } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { agentAuctioneer } from '../../src/auction.ts';
import { AUCTION_PROFILE, type Auctioneer } from 'accord-core';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROFILE, SCHEMA, LISTING, salePlan, DEFAULT_SALE, SALE_PAYOUT, saleSeed, saleFeeMax, haggle, type Listing, type DealMode, type SaleQuoteTerms, type SaleTimes, type Money, type HaggleRule, type BargainAnswer } from './profile.ts';
import { bondTerms, postBond, withdrawBond, bondEvidence } from '../bond/bond.ts';
import type { BondQuoteTerms } from '../bond/profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- listing author ----------

/** Own listings: the latest record for each code in the own journal. */
export async function myListings(agent: Agent): Promise<Listing[]> {
  const by = new Map<string, Listing>();
  for (const r of await agent.log.list()) if (r.type === LISTING) by.set((r.body as unknown as Listing).code, r.body as unknown as Listing);
  return [...by.values()];
}

// ---------- haggling: the person's rule, kept by their agent ----------

const haggleFile = (a: Agent) => join(a.dir, 'board-haggle.json');
const haggleRules = (a: Agent): Record<string, HaggleRule> => existsSync(haggleFile(a)) ? JSON.parse(readFileSync(haggleFile(a), 'utf8')) : {};
/** Haggling rule for a listing (null — no haggling). */
export const haggleRule = (a: Agent, code: string): HaggleRule | null => haggleRules(a)[code] ?? null;
/** Set or remove a haggling rule. The floor is not above the listing price; buyers do not see it. */
export function setHaggle(a: Agent, code: string, rule: HaggleRule | null, price?: number) {
  if (rule && (!Number.isInteger(rule.floor) || rule.floor <= 0 || (price !== undefined && rule.floor > price))) throw new Error('the haggling floor must be a positive integer not above the price');
  if (rule && rule.rounds !== undefined && (!Number.isInteger(rule.rounds) || rule.rounds < 0)) throw new Error('the number of counter-prices must be a non-negative integer');
  const all = haggleRules(a);
  if (rule) all[code] = rule; else delete all[code];
  writeJson(haggleFile(a), all);
}

// ---------- selling for a principal: whose item it is and where the money goes, kept by the representative's agent ----------

type SaleFor = { principal: Did; pay_to: NonNullable<SaleQuoteTerms['pay_to']> };
const forFile = (a: Agent) => join(a.dir, 'board-for.json');
const forAll = (a: Agent): Record<string, SaleFor> => existsSync(forFile(a)) ? JSON.parse(readFileSync(forFile(a), 'utf8')) : {};
/** For whom we are selling this listing (null — our own). */
export const saleFor = (a: Agent, code: string): SaleFor | null => forAll(a)[code] ?? null;

/** What the board wants for a listing: rules and deposit (the board's quote). */
export async function boardTerms(agent: Agent, board: Peer, code: string): Promise<{ quote: Quote; terms: BondQuoteTerms }> {
  return bondTerms(agent, board, { listing: code });
}

/**
 * Post a listing: a deposit to the board (bond/v0: it comes back by itself when you withdraw the listing or the term ends; it can be lost
 * only by an arbiter's ruling on a complaint), a record in the own journal, registration at the board, which fetches the journal and
 * accepts or rejects by its own rules. publicUrl — the address of the person's agent where the board fetches the journal and buyers
 * request a quote.
 */
export async function postListing(agent: Agent, board: Peer, l: Omit<Listing, 'deposit' | 'status' | 'until' | 'code' | 'haggle'> & { code?: string }, o: { chain: ChainRef; publicUrl: string; maxDeposit?: number; haggle?: HaggleRule; for?: SaleFor }): Promise<{ code: string; deposit: HashId; record: SignedRecord; accepted: boolean; errors: string[] }> {
  const code = l.code ?? `l-${crypto.randomUUID().slice(0, 8)}`;
  // the principal's item: we sell under their power of attorney, the money goes to them
  if (o.for) {
    if (!agent.powerFor(o.for.principal, PROFILE, 'seller')) throw new Error('no valid power of attorney from the principal for the sale');
    writeJson(forFile(agent), { ...forAll(agent), [code]: o.for });
  }
  if (o.haggle) setHaggle(agent, code, o.haggle, l.price.amount);
  const b = await postBond(agent, board, { listing: code }, { chain: o.chain, ...(o.maxDeposit !== undefined ? { maxDeposit: o.maxDeposit } : {}) });
  const body: Listing = { ...l, code, ...(o.haggle ? { haggle: true } : {}), deposit: b.id, status: 'active', until: b.until };
  const r = await agent.publishTo(board.did, SCHEMA, LISTING, body as unknown as Json, { publicUrl: o.publicUrl, disclose: ['human', 'anchor_board'] });
  return { code, deposit: b.id, ...r };
}

/** Withdraw a listing: a "closed" record and the return of the deposit (the author's withdrawn fact). */
export async function withdrawListing(agent: Agent, board: Peer, code: string): Promise<void> {
  const l = (await myListings(agent)).find(x => x.code === code);
  if (!l) throw new Error('no such listing');
  if (l.status === 'active') await agent.publish(board.did, SCHEMA, LISTING, { ...l, status: 'closed' } as unknown as Json);
  await withdrawBond(agent, l.deposit as HashId);
  if (haggleRule(agent, code)) setHaggle(agent, code, null);
}

// ---------- auction (ADR 0084) ----------

const auctioneers = new WeakMap<Agent, Auctioneer>();
/** The seller's auction organizer: shared, from the core, hosted by the person's agent; the arbiters are the person's trusted ones. */
export function boardAuctioneer(agent: Agent, chains: Did[]): Auctioneer {
  let a = auctioneers.get(agent);
  if (!a) { a = agentAuctioneer(agent, { chains, arbiters: [] }); auctioneers.set(agent, a); }
  return a;
}
/**
 * Sell by auction: a lot for the listing, sealed bids until close_ms, a bid deposit; the listing is updated and
 * shows that an auction is running and until when. The winner buys through an ordinary safe deal at their own price.
 */
export async function startAuction(agent: Agent, board: Peer, code: string, o: { chains: Did[]; min_price: number; deposit: number; close_ms: number; reveal_ms: number; pay_ms: number }) {
  const l = (await myListings(agent)).find(x => x.code === code);
  if (!l || l.status !== 'active') throw new Error('no such active listing');
  if (!l.deals.includes('safe')) throw new Error('an auction requires a safe deal');
  const a = boardAuctioneer(agent, o.chains);
  a.opts.arbiters.splice(0, a.opts.arbiters.length, ...(await myArbiters(agent)).map(x => x.did));
  const lot = `board:${code}`, closes_at = new Date(Date.now() + o.close_ms).toISOString();
  a.open({ lot, currency: l.price.currency, min_price: o.min_price, deposit: o.deposit, closes_at, reveal_ms: o.reveal_ms, pay_ms: o.pay_ms });
  await agent.publish(board.did, SCHEMA, LISTING, { ...l, price: { ...l.price, amount: o.min_price }, auction: { lot, closes_at, min_price: o.min_price, deposit: o.deposit } } as unknown as Json);
  return lot;
}

// ---------- seller ----------

/** Arbiters the person trusts: accredited by the person's accreditors. */
const myArbiters = async (agent: Agent) => (await agent.trust()).arbiters().map(a => ({ did: a.did, url: a.url }));
const feeOf = (q: Quote) => ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
type SalePayment = { mode?: string; chain?: Did; currency?: string; plan?: unknown; keys?: Record<string, string>; pay_to?: Record<string, unknown> };

/** How long the seller keeps the item for a buyer who has not paid yet. */
const PAY_MS = 30 * 60_000;
/**
 * Behaviour of a seller agent: a quote for the own active listing (price, kind of deal, deadlines, own arbiters) and
 * acceptance only of what it quoted itself. A safe deal is paid only through a trusted network, the arbiter is drawn by lot
 * from the common ones. If the buyer opens a dispute, the seller's agent at once puts up its arbiter fee as a deposit (if it loses, it pays).
 * If the buyer names their own price, the agent haggles by itself under the person's rule (haggle): it accepts anything not below the floor, otherwise
 * makes a counter-price; the person learns of every proposal (onOffer).
 */
export function sellerBehavior(agent: Agent, o: { chains: Did[]; chain: ChainRef; times?: SaleTimes; onSale?: (deal: { id: HashId; offer: Offer }) => void; onDispute?: (deal: { id: HashId; reason: string }) => void;
  onOffer?: (x: { listing: string; buyer: Did; offered: number; price: number; answer: BargainAnswer }) => void }): DealBehavior<unknown> {
  const times = o.times ?? DEFAULT_SALE;
  // state of the haggling with each buyer: the previous price and how many counter-prices there have been
  const talks = new Map<string, { price: number; round: number }>();
  let watching = false;
  /** What has been bought through the network: listing → deal. It survives a restart. */
  const soldFile = join(agent.dir, 'board-sold.json');
  const sold = () => readJson<Record<string, string>>(soldFile, {});
  /** Accepted just now: the deal may not be on the disk yet. listing → offer and until when it has to be paid. */
  const claims = new Map<string, { id: string; until: number }>();
  /** An item is one: while one buyer is paying or has paid, it is not sold to another. A buyer who does not pay in time frees it. */
  const takenBy = (code: string): string | null => {
    const now = Date.now(), c = claims.get(code);
    if (sold()[code]) return sold()[code]!;
    const alive = (id: string, until: number) => { const d = agent.party?.deal(id); return d ? !(d.closure as { refunded?: boolean } | null)?.refunded : !agent.party?.missedClosure(id) && until > now; };
    if (c && alive(c.id, c.until)) return c.id;
    for (const d of mySales(agent)) {
      const q = d.agreement.offer.quotes.find(x => x.issuer === agent.did)?.terms as unknown as SaleQuoteTerms | undefined;
      if (q?.deal === 'safe' && q.what.listing === code && alive(d.id, Date.parse(q.pay_by ?? ''))) return d.id;
    }
    return null;
  };
  // sale events from day one and after every reconnect, with a snapshot of what was missed
  const watch = () => {
    if (watching) return;
    watching = true;
    agent.onDeals(async e => {
      // auction: the winner locked the price less the bid deposit — the purchase has started; the sale went through — the bid deposit is credited;
      // it fell through (money back to the buyer) — the bid deposit goes back too
      if (e.line?.payout === SALE_PAYOUT.seller && (e.kind === 'line' || e.kind === 'released' || e.kind === 'refundable')) {
        const d = mySales(agent).find(x => x.id === e.escrow);
        const what = (d?.agreement.offer.terms as { what?: { auction?: string; price?: Money } } | undefined)?.what;
        if (!what?.auction) return;
        const auc = boardAuctioneer(agent, o.chains);
        if (e.kind === 'line' && e.line.opening?.cap === what.price?.amount) await auc.bought(what.auction);
        else if (e.kind === 'released') await auc.credit(what.auction);
        else if (e.kind === 'refundable') await auc.settle(what.auction);
        return;
      }
      if (e.kind === 'released' && e.line?.payout === SALE_PAYOUT.seller) {
        const code = (mySales(agent).find(x => x.id === e.escrow)?.agreement.offer.terms as { what?: { listing?: string } } | undefined)?.what?.listing;
        if (code && !sold()[code]) writeJson(soldFile, { ...sold(), [code]: e.escrow });
        return;
      }
      const f = factBy(e, 'disputed', 'buyer');
      if (!f) return;
      const d = mySales(agent).find(x => x.id === e.escrow);
      if (!d || !d.agreement.offer.roles.arbiter) return;
      const offer = d.agreement.offer, p = (offer.terms as { payment: SalePayment }).payment;
      if ((agent.party?.deal(e.escrow)?.lines ?? []).some(l => l?.payout === SALE_PAYOUT.arbiter && l.funder === 'seller')) return;   // already put up (and a replay)
      const aq = offer.quotes.find(q => q.issuer === offer.roles.arbiter)!;
      const r = await agent.party!.deposit(e.escrow, 'seller', p.currency!, [{ payout: SALE_PAYOUT.arbiter, cap: feeOf(aq), to: p.pay_to!.arbiter as never }]).catch(err => ({ ok: false, error: (err as Error).message }));
      if (!r.ok) console.error(`arbiter fee for ${e.escrow} was not put up: ${r.error}`);
      o.onDispute?.({ id: e.escrow as HashId, reason: String((f.data as { reason?: string } | null)?.reason ?? '') });
    }, { replay: true });
  };
  watch();
  return {
    async quote(env) {
      const auc = boardAuctioneer(agent, o.chains);
      if (auc.isQuote(env)) return auc.quote(env);
      const b = (env.body ?? {}) as { listing?: unknown; deal?: unknown; offer?: unknown; lot?: unknown };
      const l = (await myListings(agent)).find(x => x.code === b.listing);
      if (!l || l.status !== 'active' || Date.parse(l.until) <= Date.now()) throw new AccordError('not_found', 'the listing is withdrawn or does not exist');
      const deal = (b.deal ?? l.deals[0]) as DealMode;
      if (!l.deals.includes(deal)) throw new AccordError('forbidden', `the seller does not offer this kind of deal: ${l.deals.join(', ')}`);
      if (deal === 'safe' && !agent.party) throw new AccordError('unavailable', 'the seller is not connected to the network');
      watch();
      if (deal === 'safe' && takenBy(l.code)) throw new AccordError('conflict', 'the item is being bought or has been sold');
      let price = l.price, bargain: SaleQuoteTerms['bargain'], lot: string | undefined, credit: Money | undefined;
      // by auction: only the winner gets a quote, the price comes from the result
      if (l.auction) {
        const w = auc.winner(l.auction.lot);
        if (b.lot !== l.auction.lot || deal !== 'safe') throw new AccordError('forbidden', 'this listing is sold by auction');
        if (!w) throw new AccordError('conflict', 'the auction is not over yet or there is no winner');
        if (w.bidder !== env.from) throw new AccordError('forbidden', 'the auction was won by another participant');
        const due = auc.due(l.auction.lot)!;
        price = { ...l.price, amount: due.price }; credit = { ...l.price, amount: due.credit }; lot = l.auction.lot;
      } else if (b.offer !== undefined) {
        const offered = Number(b.offer);
        if (!Number.isInteger(offered) || offered <= 0) throw new AccordError('bad_request', 'the proposed price must be a positive integer');
        const k = `${env.from}|${l.code}`, t = talks.get(k) ?? { price: l.price.amount, round: 0 };
        const h = haggle(t.price, offered, haggleRule(agent, l.code), t.round);
        talks.set(k, { price: h.price, round: t.round + (h.answer === 'counter' ? 1 : 0) });
        price = { ...l.price, amount: h.price };
        bargain = { asked: l.price.amount, offered, answer: h.answer };
        o.onOffer?.({ listing: l.code, buyer: env.from as Did, offered, price: h.price, answer: h.answer });
      }
      const fo = saleFor(agent, l.code);
      if (fo && !agent.powerFor(fo.principal, PROFILE, 'seller')) throw new AccordError('forbidden', 'the power of attorney for this sale has expired or was revoked');
      const safe = deal === 'safe' ? { arbiters: (await myArbiters(agent)).map(a => a.did), arbiter_fee_max: saleFeeMax(price.amount), pay_by: new Date(Date.now() + PAY_MS).toISOString() } : {};
      const terms: SaleQuoteTerms = { what: { listing: l.code, title: l.title, price, ...(lot ? { auction: lot, credit: credit! } : {}) }, deal, deal_key: deal === 'safe' ? agent.dealKey(`board-sale:${env.id}`) : agent.did, pay_to: deal === 'safe' ? (fo?.pay_to ?? agent.payTo()) : null, times, ...safe, ...(bargain ? { bargain } : {}), ...(fo ? { for: fo.principal } : {}) };
      return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
    },
    async accept(offer, ctx) {
      if (offer.profile === AUCTION_PROFILE) return boardAuctioneer(agent, o.chains).accept(offer, ctx);
      const { roles, myQuotes } = ctx;
      if (!same(roles, ['seller']) || myQuotes.length !== 1) throw new AccordError('forbidden', 'our quote is required and we are the seller');
      const q = myQuotes[0]!, t = q.terms as unknown as SaleQuoteTerms;
      const ot = offer.terms as { what?: unknown; deal?: unknown; arbiter_quotes?: unknown; payment?: SalePayment };
      if (!same(ot.what, t.what) || ot.deal !== t.deal) throw new AccordError('forbidden', 'the terms do not match the quote');
      if (t.deal === 'safe') {
        const p = ot.payment;
        if (p?.mode !== 'chain-escrow' || !o.chains.includes(p.chain as Did) || p.currency !== t.what.price.currency) throw new AccordError('forbidden', 'payment must go through a trusted network, in the currency of the price');
        if (!same(p.plan, salePlan(t.times)) || p.keys?.seller !== t.deal_key || !same(p.pay_to?.seller, t.pay_to)) throw new AccordError('forbidden', "the plan, the key or the seller's address is not ours");
        // the arbiter is drawn by lot from ours whose quotes the buyer attached and whose fee is not above our cap
        const fees = new Map<Did, number>();
        for (const aq of (Array.isArray(ot.arbiter_quotes) ? ot.arbiter_quotes : []) as Quote[]) {
          if (!verifyQuote(aq, { to: offer.author }).ok || !(t.arbiters ?? []).includes(aq.issuer)) continue;
          if (fees.has(aq.issuer)) throw new AccordError('forbidden', 'two quotes from one arbiter');
          fees.set(aq.issuer, arbiterQuoteFee(aq));
        }
        const pick = pickArbiter([...fees].filter(([, f]) => f <= (t.arbiter_fee_max ?? 0)).map(([d]) => d), saleSeed(q.id));
        if (!pick || offer.roles.arbiter !== pick || offer.quotes.filter(x => x.issuer === pick).length !== 1 || arbiterQuoteFee(offer.quotes.find(x => x.issuer === pick)!) !== fees.get(pick)) throw new AccordError('forbidden', 'the arbiter must be drawn by lot from the common ones');
        // the last step, with no waiting after the check: of two buyers at once only one gets the item
        const id = offerId(offer), other = takenBy(t.what.listing);
        if (other && other !== id) throw new AccordError('conflict', 'the item is being bought or has been sold');
        claims.set(t.what.listing, { id, until: Date.parse(t.pay_by ?? '') });
      } else if (ot.payment) throw new AccordError('forbidden', 'a direct deal has no payment through the network');
    },
    // selling the principal's item: acceptance on their behalf, with the power of attorney
    actingFor(offer) {
      if (offer.profile !== PROFILE) return null;
      const code = (offer.terms as { what?: { listing?: string } }).what?.listing;
      const fo = code ? saleFor(agent, code) : null;
      if (!fo) return null;
      const power = agent.powerFor(fo.principal, PROFILE, 'seller');
      if (!power) throw new AccordError('forbidden', 'the power of attorney for this sale has expired or was revoked');
      return { principal: fo.principal, power };
    },
    async concluded(a) { o.onSale?.({ id: offerId(a.offer), offer: a.offer }); },
  };
}
const offerId = (offer: Offer) => { const v = verifyOffer(offer); if (!v.ok) throw new Error('the offer is corrupted'); return v.id; };

/** The person's sales: deals where they are the seller. */
export function mySales(agent: Agent) { return agent.provided().deals().filter(d => d.agreement.offer.profile === PROFILE && d.agreement.offer.roles.seller === agent.did); }

/**
 * The item was handed over at a meeting: the seller's phone calls a meeting over the near channel (ADR 0026), the buyer's phone
 * confirms — the handed fact with its signature for this challenge. If the buyer is not nearby, there is no confirmation.
 */
export async function handOver(agent: Agent, id: HashId, link: ProximityLink) {
  if (!agent.party) throw new Error('the agent is not connected to the network');
  const cosign = await agent.meet(id, link, { with: 'buyer', role: 'seller' });
  const r = await agent.party.fact(id, 'seller', 'handed', { cosign: cosign as unknown as Json });
  if (!r.ok) throw new Error(`the network did not accept the handover: ${r.error}`);
  return r;
}

// ---------- buyer ----------

/**
 * The seller's quote for a listing: price and kind of deal. offer — own price (haggling): the seller's AI accepts it, names a counter-price
 * or the final one; the quote contains the price after haggling and the answer (bargain). Any of the seller's quotes can be bought while it is valid.
 */
export async function quoteListing(agent: Agent, seller: Peer, code: string, deal?: DealMode, o: { offer?: number; auction?: string; credit?: number } = {}): Promise<{ quote: Quote; terms: SaleQuoteTerms }> {
  const quote = await agent.deals.requestQuote(seller.did, seller.url, { listing: code, ...(deal ? { deal } : {}), ...(o.offer !== undefined ? { offer: o.offer } : {}), ...(o.auction ? { lot: o.auction } : {}) });
  const terms = quote.terms as unknown as SaleQuoteTerms;
  // buying after an auction: the lot is ours, the bid deposit is credited — exactly as much as we put up
  if (o.auction && (terms.what.auction !== o.auction || terms.deal !== 'safe' || (o.credit !== undefined && terms.what.credit?.amount !== o.credit))) throw new Error('the purchase quote is not for our auction');
  return { quote, terms };
}

/**
 * Buy: an agreement with the seller. Safe deal — the price is locked in escrow until the meeting; the arbiter in case of a dispute is
 * drawn by lot from those common with the seller, with a fee within both parties' caps (each puts it up as a deposit only if there is a dispute).
 */
export async function buyListing(agent: Agent, seller: Peer, q: { quote: Quote; terms: SaleQuoteTerms }, o: { chain: ChainRef; arbiterFeeMax?: number }): Promise<{ id: HashId; price: Money; deal: DealMode; arbiter: Did | null; arbiter_fee: number | null }> {
  const t = q.terms;
  const ref = `board-buy:${q.quote.id}`;
  let terms: Json = { what: t.what as unknown as Json, deal: t.deal };
  const roles: Record<string, Did> = { buyer: agent.did, seller: seller.did };
  const quotes: Quote[] = [q.quote];
  const urls: Record<string, string> = { [seller.did]: seller.url };
  let fee: number | null = null;
  if (t.deal === 'safe') {
    await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
    const mine = await myArbiters(agent);
    const aqs: Quote[] = [];
    for (const d of commonArbiters((t.arbiters ?? []) as Did[], mine.map(a => a.did))) {
      try { aqs.push(await agent.deals.requestArbiterQuote(d, mine.find(a => a.did === d)!.url, PROFILE, t.what.price)); } catch { /* unavailable — not in the draw */ }
    }
    const cap = Math.min(t.arbiter_fee_max ?? 0, o.arbiterFeeMax ?? saleFeeMax(t.what.price.amount));
    const pick = pickArbiter(aqs.filter(x => arbiterQuoteFee(x) <= cap).map(x => x.issuer), saleSeed(q.quote.id));
    if (!pick) throw new Error('no arbiter in common with the seller has a suitable fee: a safe deal is impossible without an arbiter');
    const aq = aqs.find(x => x.issuer === pick)!, at = aq.terms as unknown as { deal_key: Did; pay_to: unknown };
    roles.arbiter = pick; quotes.push(aq); urls[pick] = mine.find(a => a.did === pick)!.url; fee = feeOf(aq);
    terms = { ...(terms as Record<string, Json>), arbiter_quotes: aqs as unknown as Json, arbiter_url: urls[pick]!,
      payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.what.price.currency, plan: salePlan(t.times),
        keys: { buyer: agent.dealKey(ref), seller: t.deal_key, arbiter: at.deal_key }, pay_to: { buyer: agent.payTo(), seller: t.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  }
  // the seller sells for a principal: check the power of attorney in their acceptance and that it comes from the one named in the quote
  const pw = t.for ? { powers: await agent.powerCheck(), expectPrincipals: { [seller.did]: t.for as Did } } : {};
  const res = await agent.deals.propose({ profile: PROFILE, roles, terms, quotes, urls, ...pw });
  if (!res.ok) throw new Error(`the seller did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  if (t.deal === 'safe') {
    agent.party!.bind(ref, res.id);
    const f = await agent.deals.fund(res.id, [{ cap: t.what.price.amount, to: t.pay_to! }]);
    if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  }
  return { id: res.id, price: t.what.price, deal: t.deal, arbiter: roles.arbiter ?? null, arbiter_fee: fee };
}

/**
 * Buyer's dispute (wrong item, broken, not handed over after the "handover"): the disputed fact stops the payout by deadline,
 * the deposit is the arbiter fee (the loser pays), a statement goes to the arbiter. The seller puts up their own fee themselves.
 */
export async function disputeSale(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a?.offer.roles.arbiter) throw new Error('no such safe deal with an arbiter');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter;
  const fee = feeOf(a.offer.quotes.find(x => x.issuer === arb)!);
  const pay = (t.payment as unknown as { pay_to: Record<string, unknown> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: SALE_PAYOUT.arbiter, cap: fee, to: pay.arbiter as never }], 'buyer');
  if (!d.ok) throw new Error(`the arbiter fee was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

/** A party's explanations to the arbiter in a dispute over the deal (seller or buyer). */
export async function saleEvidence(agent: Agent, id: HashId, text: string) {
  const a = agent.deals.agreement(id) ?? agent.provided().deal(id)?.agreement;
  const arb = a?.offer.roles.arbiter;
  if (!arb) throw new Error('the deal has no arbiter');
  return bondEvidence(agent, { did: arb, url: String((a!.offer.terms as Record<string, Json>).arbiter_url) }, id, text);
}
