// Доска объявлений у агента человека (board/v0, ADR 0018). Человек — автор объявления и продавец: своего узла ему не
// нужно, котировки и соглашения ведёт его агент (шлюз). Покупатель — тоже человек со своим агентом.
import { AoxError, meetingFromQr, verifyOffer, type Did, type Json, type HashId, type Quote, type Offer, type SignedRecord, type DealBehavior } from 'aox-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, SCHEMA, LISTING, salePlan, DEFAULT_SALE, type Listing, type DealMode, type SaleQuoteTerms, type SaleTimes, type Money } from './profile.ts';
import { bondTerms, postBond, withdrawBond } from '../bond/bond.ts';
import type { BondQuoteTerms } from '../bond/profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- автор объявления ----------

/** Свои объявления: последняя запись по каждому коду в своём журнале. */
export async function myListings(agent: Agent): Promise<Listing[]> {
  const by = new Map<string, Listing>();
  for (const r of await agent.log.list()) if (r.type === LISTING) by.set((r.body as unknown as Listing).code, r.body as unknown as Listing);
  return [...by.values()];
}

/** Что площадка хочет за размещение: правила и залог (котировка площадки). */
export async function boardTerms(agent: Agent, board: Peer, code: string): Promise<{ quote: Quote; terms: BondQuoteTerms }> {
  return bondTerms(agent, board, { listing: code });
}

/**
 * Разместить объявление: залог площадке (bond/v0: вернётся сам, когда снимешь объявление или кончится срок; потерять —
 * только по решению арбитра по жалобе), запись в свой журнал, регистрация у площадки — она заберёт журнал и по своим
 * правилам примет или откажет. publicUrl — адрес агента человека, по которому площадка забирает журнал, а покупатели
 * просят котировку.
 */
export async function postListing(agent: Agent, board: Peer, l: Omit<Listing, 'deposit' | 'status' | 'until' | 'code'> & { code?: string }, o: { chain: ChainRef; publicUrl: string; maxDeposit?: number }): Promise<{ code: string; deposit: HashId; record: SignedRecord; accepted: boolean; errors: string[] }> {
  const code = l.code ?? `l-${crypto.randomUUID().slice(0, 8)}`;
  const b = await postBond(agent, board, { listing: code }, { chain: o.chain, ...(o.maxDeposit !== undefined ? { maxDeposit: o.maxDeposit } : {}) });
  const body: Listing = { ...l, code, deposit: b.id, status: 'active', until: b.until };
  const r = await agent.publishTo(board.did, SCHEMA, LISTING, body as unknown as Json, { publicUrl: o.publicUrl, disclose: ['human', 'anchor_board'] });
  return { code, deposit: b.id, ...r };
}

/** Снять объявление: запись «закрыто» и возврат залога (факт автора withdrawn). */
export async function withdrawListing(agent: Agent, board: Peer, code: string): Promise<void> {
  const l = (await myListings(agent)).find(x => x.code === code);
  if (!l) throw new Error('нет такого объявления');
  if (l.status === 'active') await agent.publish(board.did, SCHEMA, LISTING, { ...l, status: 'closed' } as unknown as Json);
  await withdrawBond(agent, l.deposit as HashId);
}

// ---------- продавец ----------

/**
 * Поведение агента-продавца: котировка по своему действующему объявлению (цена, вид сделки, сроки) и согласие только
 * на то, что сам котировал. Платёж безопасной сделки — только через доверенную сеть.
 */
export function sellerBehavior(agent: Agent, o: { chains: Did[]; chain: ChainRef; times?: SaleTimes; onSale?: (deal: { id: HashId; offer: Offer }) => void }): DealBehavior<unknown> {
  const times = o.times ?? DEFAULT_SALE;
  return {
    async quote(env) {
      const b = (env.body ?? {}) as { listing?: unknown; deal?: unknown };
      const l = (await myListings(agent)).find(x => x.code === b.listing);
      if (!l || l.status !== 'active' || Date.parse(l.until) <= Date.now()) throw new AoxError('not_found', 'объявление снято или его нет');
      const deal = (b.deal ?? l.deals[0]) as DealMode;
      if (!l.deals.includes(deal)) throw new AoxError('forbidden', `продавец не предлагает такую сделку: ${l.deals.join(', ')}`);
      if (deal === 'safe' && !agent.party) throw new AoxError('unavailable', 'продавец не подключён к сети');
      const terms: SaleQuoteTerms = { what: { listing: l.code, title: l.title, price: l.price }, deal, deal_key: deal === 'safe' ? agent.dealKey(`board-sale:${env.id}`) : agent.did, pay_to: deal === 'safe' ? agent.payTo() : null, times };
      return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
    },
    async accept(offer, { roles, myQuotes }) {
      if (!same(roles, ['seller']) || myQuotes.length !== 1) throw new AoxError('forbidden', 'нужна наша котировка, мы — продавец');
      const t = myQuotes[0]!.terms as unknown as SaleQuoteTerms;
      const ot = offer.terms as { what?: unknown; deal?: unknown; payment?: { mode?: string; chain?: Did; plan?: unknown; keys?: Record<string, string>; pay_to?: Record<string, unknown> } };
      if (!same(ot.what, t.what) || ot.deal !== t.deal) throw new AoxError('forbidden', 'условия не совпадают с котировкой');
      if (t.deal === 'safe') {
        const p = ot.payment;
        if (p?.mode !== 'chain-escrow' || !o.chains.includes(p.chain as Did)) throw new AoxError('forbidden', 'оплата — через доверенную сеть');
        if (!same(p.plan, salePlan(t.times)) || p.keys?.seller !== t.deal_key || !same(p.pay_to?.seller, t.pay_to)) throw new AoxError('forbidden', 'план, ключ или адрес продавца не наши');
      } else if (ot.payment) throw new AoxError('forbidden', 'в сделке напрямую нет оплаты через сеть');
    },
    async concluded(a) { o.onSale?.({ id: offerId(a.offer), offer: a.offer }); },
  };
}
const offerId = (offer: Offer) => { const v = verifyOffer(offer); if (!v.ok) throw new Error('предложение испорчено'); return v.id; };

/** Продажи человека: сделки, где он продавец. */
export function mySales(agent: Agent) { return agent.provided().deals().filter(d => d.agreement.offer.profile === PROFILE && d.agreement.offer.roles.seller === agent.did); }

/** Передал вещь на встрече: код покупателя подтверждает передачу (факт handed с подписью покупателя). */
export async function handOver(agent: Agent, id: HashId, buyerCode: string) {
  if (!agent.party) throw new Error('агент не подключён к сети');
  const r = await agent.party.fact(id, 'seller', 'handed', { cosign: meetingFromQr(buyerCode) as unknown as Json });
  if (!r.ok) throw new Error(`сеть не приняла передачу: ${r.error}`);
  return r;
}

// ---------- покупатель ----------

/** Котировка продавца по объявлению: цена и вид сделки. */
export async function quoteListing(agent: Agent, seller: Peer, code: string, deal?: DealMode): Promise<{ quote: Quote; terms: SaleQuoteTerms }> {
  const quote = await agent.deals.requestQuote(seller.did, seller.url, { listing: code, ...(deal ? { deal } : {}) });
  return { quote, terms: quote.terms as unknown as SaleQuoteTerms };
}

/** Купить: соглашение с продавцом; безопасная сделка — цена блокируется в эскроу до встречи. */
export async function buyListing(agent: Agent, seller: Peer, q: { quote: Quote; terms: SaleQuoteTerms }, o: { chain: ChainRef }): Promise<{ id: HashId; price: Money; deal: DealMode }> {
  const t = q.terms;
  const ref = `board-buy:${q.quote.id}`;
  let terms: Json = { what: t.what as unknown as Json, deal: t.deal };
  if (t.deal === 'safe') {
    await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
    terms = { ...(terms as Record<string, Json>), payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.what.price.currency, plan: salePlan(t.times),
      keys: { buyer: agent.dealKey(ref), seller: t.deal_key }, pay_to: { buyer: agent.payTo(), seller: t.pay_to } } } as unknown as Json;
  }
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, seller: seller.did }, terms, quotes: [q.quote], urls: { [seller.did]: seller.url } });
  if (!res.ok) throw new Error(`продавец не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  if (t.deal === 'safe') {
    agent.party!.bind(ref, res.id);
    const f = await agent.deals.fund(res.id, [{ cap: t.what.price.amount, to: t.pay_to! }]);
    if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  }
  return { id: res.id, price: t.what.price, deal: t.deal };
}
