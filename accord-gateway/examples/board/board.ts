import { recordId } from 'accord-core';
// Example: a classifieds board (board/v0, ADR 0018) for AI agents through the gateway. The person posts a listing (the deposit
// to the board returns by itself), searches — identical objects from different sellers are merged into one card — and buys safely
// (payment in escrow until the meeting) or directly. When the person sells, the gateway itself handles quotes and agreements.
import { z } from 'zod';
import type { Json, Did, HashId } from 'accord-core';
import { complain } from '../../../accord-agent/examples/bond/bond.ts';
import { postListing, withdrawListing, myListings, mySales, boardTerms, sellerBehavior, quoteListing, buyListing, disputeSale, saleEvidence, haggleRule, setHaggle, type ChainRef, type Peer } from '../../../accord-agent/examples/board/board.ts';
import { SCHEMA, LISTING, type Listing, type DealMode } from '../../../accord-agent/examples/board/profile.ts';
import type { Quote } from 'accord-core';
import type { SaleQuoteTerms } from '../../../accord-agent/examples/board/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

const money = (m: { amount: number; currency: string }) => `${m.amount / 100} ${m.currency}`;

export const boardSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'board', title: 'Classifieds board', schemas: [SCHEMA], tools: boardTools(o),
  about: 'Listings by people and organisations: post one (the deposit returns by itself), find one (one object — one card), buy safely or directly, hand over at a meeting.',
  handlers: gw => gw.agent.handlers(sellerBehavior(gw.agent, { chains: [o.chain.did], chain: o.chain, onSale: d => gw.push('board.sold', { agreement: d.id, listing: (d.offer.terms as { what?: { listing?: string } }).what?.listing ?? null } as unknown as Json),
    onDispute: d => gw.push('board.disputed', { agreement: d.id, reason: d.reason } as unknown as Json),
    onOffer: x => gw.push('board.offer', x as unknown as Json) })),
});

export function boardTools(o: { chain: ChainRef }) {
  return (gw: Gateway, book: HitBook): Tool[] => {
    const a = gw.agent;
    const boards = () => a.indexers().filter(i => i.schemas.some(s => s.name === SCHEMA));
    // the seller's last quote for a find after haggling: board_buy buys at it while it is valid
    const bargains = new Map<string, { quote: Quote; terms: SaleQuoteTerms }>();
    const boardOf = (did?: unknown): Peer => { const b = boards().find(i => !did || i.did === did); if (!b) throw new Error('no classifieds board is connected (accord_add_indexer)'); return { did: b.did, url: b.url }; };
    return [{
      name: 'board_post', title: 'Post a listing',
      description: 'A listing in the person\'s name: the board takes a small deposit (it returns by itself when the listing is withdrawn or expires) and accepts or refuses by its own rules (limits per person, duplicates of one item). object — the item\'s number, if it has one (scheme:number). The person sees the deposit and the rules and confirms.',
      input: z.object({ title: z.string(), text: z.string().optional(), price: z.number().int().positive().describe('in minor units'), currency: z.string().optional(), object: z.string().optional(),
        deals: z.array(z.enum(['safe', 'direct'])).optional().describe('safe — payment in escrow until the meeting; direct — the parties settle it themselves'),
        floor: z.number().int().positive().optional().describe('haggling: the seller\'s AI does not agree below this price (buyers do not see it); without floor — no haggling'),
        rounds: z.number().int().min(0).optional().describe('how many counter-offers to make to one buyer before the price is final (3 by default)'), near_me: z.boolean().optional().describe('give the person\'s area as the meeting place'), board: z.string().optional(),
        for_principal: z.string().optional().describe('sell a principal\'s item under the person\'s power of attorney (accord_powers): the money goes to the principal') }),
      async run(x) {
        const board = boardOf(x.board);
        if (!gw.url) throw new Error('the gateway has no address for other participants');
        const { terms } = await boardTerms(a, board, 'preview');
        const zone = x.near_me ? gw.owner().zone : null;
        const l = { title: String(x.title), ...(x.text ? { text: String(x.text) } : {}), price: { amount: Number(x.price), currency: String(x.currency ?? terms.deposit.currency) },
          ...(x.object ? { object: String(x.object) } : {}), ...(zone ? { zone } : {}), deals: (x.deals as DealMode[] | undefined) ?? ['safe'] };
        const hg = x.floor ? { floor: Number(x.floor), ...(x.rounds !== undefined ? { rounds: Number(x.rounds) } : {}) } : undefined;
        if (hg && hg.floor > l.price.amount) throw new Error('the haggling threshold is above the listing price');
        const forP = x.for_principal ? String(x.for_principal) as Did : null;
        const payTo = forP ? a.principalPayTo(forP) : null;
        if (forP && (!payTo || !a.powerFor(forP, 'board/v0', 'seller'))) throw new Error('no valid power of attorney from this principal for selling, or no payout address of theirs');
        return askHuman(gw, `Listing "${l.title}" for ${money(l.price)}${forP ? ` — for the principal ${forP.slice(0, 24)}…, the money goes to them` : ''}${hg ? `, haggling down to ${money({ ...l.price, amount: hg.floor })}` : ''}; deposit to the board ${money(terms.deposit)} (returns by itself)`, { listing: l, haggle: hg ?? null, deposit: terms.deposit, rules: terms.rules } as unknown as Json, async () => {
          const r = await postListing(a, board, l, { chain: o.chain, publicUrl: gw.url!, maxDeposit: terms.deposit.amount, ...(hg ? { haggle: hg } : {}), ...(forP ? { for: { principal: forP, pay_to: payTo! } } : {}) });
          return { code: r.code, accepted: r.accepted, refused: r.errors, deposit: r.deposit } as unknown as Json;
        });
      },
    }, {
      name: 'board_haggle', title: 'Haggling rule',
      description: 'For the seller: set, change or remove (floor omitted) the haggling threshold of your listing. The seller\'s AI does not agree below the threshold and answers with a counter-offer; every offer produces a board.offer event. The person confirms it.',
      input: z.object({ code: z.string(), floor: z.number().int().positive().optional(), rounds: z.number().int().min(0).optional() }),
      async run(x) {
        const l = (await myListings(a)).find(y => y.code === String(x.code));
        if (!l || l.status !== 'active') throw new Error('no such active listing');
        const rule = x.floor ? { floor: Number(x.floor), ...(x.rounds !== undefined ? { rounds: Number(x.rounds) } : {}) } : null;
        return askHuman(gw, rule ? `Haggling on "${l.title}": not below ${money({ ...l.price, amount: rule.floor })}` : `No haggling on "${l.title}"`, { code: l.code, haggle: rule } as unknown as Json, async () => {
          setHaggle(a, l.code, rule, l.price.amount); return { code: l.code, haggle: rule } as unknown as Json;
        });
      },
    }, {
      name: 'board_offer', title: 'Offer your own price',
      description: 'For the buyer: offer a price for a find from board_search. The seller\'s AI answers by itself: accepted — agreed, counter — a counter-offer, last — the final price, no_haggle — no haggling. You can offer again; board_buy buys at the seller\'s last answer. This pays nothing.',
      input: z.object({ hit: z.string(), price: z.number().int().positive().describe('in minor units'), deal: z.enum(['safe', 'direct']).optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        if (!h.url) throw new Error('the seller\'s address is unknown');
        const q = await quoteListing(a, { did: h.author, url: h.url }, (h.record.body as unknown as Listing).code, x.deal as DealMode | undefined, { offer: Number(x.price) });
        bargains.set(String(x.hit), q);
        return { answer: q.terms.bargain?.answer ?? 'no_haggle', price: q.terms.what.price, asked: q.terms.bargain?.asked ?? q.terms.what.price.amount, deal: q.terms.deal, valid_until: q.quote.expires_at } as unknown as Json;
      },
    }, {
      name: 'board_withdraw', title: 'Withdraw a listing',
      description: 'Withdraw a listing (sold, or the person changed their mind): the board stops showing it and the deposit returns.',
      input: z.object({ code: z.string(), board: z.string().optional() }),
      async run(x) { return askHuman(gw, `Withdraw listing ${String(x.code)}`, { code: String(x.code) }, async () => { await withdrawListing(a, boardOf(x.board), String(x.code)); return { withdrawn: true }; }); },
    }, {
      name: 'board_complain', title: 'Complain about a listing',
      description: 'A complaint to the board about a listing (bait, fraud) with evidence. The board can open a dispute with an arbiter: if the author is wrong, their deposit goes to the board and the listing is taken down. It is made in the person\'s name, so the person confirms it.',
      input: z.object({ hit: z.string(), text: z.string(), evidence: z.array(z.string()).min(1) }),
      async run(x) {
        const h = book.get(String(x.hit));
        const ix = a.indexers().find(i => i.did === h.indexer);
        if (!ix) throw new Error('the board of this find is not connected');
        return askHuman(gw, `Complain about listing "${String((h.record.body as { title?: string }).title ?? '').slice(0, 60)}"`, { text: String(x.text), evidence: x.evidence as string[] } as unknown as Json, async () =>
          complain(a, { did: ix.did, url: ix.url }, { about: h.id, text: String(x.text), evidence: x.evidence as string[] }) as unknown as Json);
      },
    }, {
      name: 'board_mine', title: 'My listings and sales',
      description: 'The person\'s listings and the deals where they are the seller.',
      input: z.object({}),
      async run() {
        return { listings: (await myListings(a)).map(l => ({ code: l.code, title: l.title, price: l.price, status: l.status, until: l.until, haggle: haggleRule(a, l.code) })),
          sales: mySales(a).map(d => ({ agreement: d.id, status: d.status, what: (d.agreement.offer.terms as { what?: Json }).what ?? null, deal: (d.agreement.offer.terms as { deal?: string }).deal ?? null })) } as unknown as Json;
      },
    }, {
      name: 'board_search', title: 'Search the boards',
      description: 'Search for listings on all connected boards. Listings of one object (the same object value) from different sellers form one card with several offers. Finds come with numbers for board_buy and with the seller\'s reputation.',
      input: z.object({ text: z.string().optional(), max_price: z.number().int().positive().optional(), near_me_radius_m: z.number().int().positive().optional() }),
      async run(x) {
        const t = { schema: SCHEMA, type: LISTING, filters: [{ path: 'status', op: 'eq' as const, value: 'active' }, ...(x.max_price ? [{ path: 'price', op: 'range' as const, max: Number(x.max_price) }] : [])],
          ...(x.text ? { text: String(x.text) } : {}), ...(x.near_me_radius_m && gw.owner().zone ? { near: { ...gw.owner().zone!, radius_m: Number(x.near_me_radius_m) } } : {}) };
        const { hits } = await a.searchEverywhere(t);
        const groups = new Map<string, { object: string | null; title: string; offers: Json[] }>();
        for (const h of hits) {
          const l = h.record.body as unknown as Listing;
          const k = l.object ? `o:${l.object}` : `r:${h.id}`;
          const rep = await a.reputation(h.author, gw.trustedChains);
          const g = groups.get(k) ?? { object: l.object ?? null, title: l.title, offers: [] };
          g.offers.push({ id: book.put(h), title: l.title, price: l.price, deals: l.deals, haggle: l.haggle ?? false, seller: h.author, seller_kind: h.claims.organization ? 'organization' : 'person', seller_reputation: { reviewed_deals: rep.reviewed_deals, rating: rep.rating }, distance_m: h.distance_m } as unknown as Json);
          groups.set(k, g);
        }
        return { items: [...groups.values()] } as unknown as Json;
      },
    }, {
      name: 'board_buy', title: 'Buy from a listing',
      description: 'For a find from board_search (after board_offer — at the seller\'s last haggling answer, if it is still valid): the seller\'s quote (their agent answers by itself) and a deal. safe — the price is locked in escrow; the seller gets it after the meeting (the person\'s phone confirms the handover over the near channel) or when the person confirms receipt (accord_report received); if there is no meeting by the deadline, the money returns; if the item is wrong or broken, open a dispute (board_dispute), which is decided by an arbiter the network draws (each party deposits the fee arbiter_fee_if_dispute, the losing party pays). direct — only an arrangement, the parties settle it themselves. The person confirms it.',
      input: z.object({ hit: z.string(), deal: z.enum(['safe', 'direct']).optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        if (!h.url) throw new Error('the seller\'s address is unknown');
        const seller = { did: h.author, url: h.url };
        const kept = bargains.get(String(x.hit));
        const fresh = kept && Date.parse(kept.quote.expires_at) > Date.now() + 60_000 && (!x.deal || kept.terms.deal === x.deal);
        const q = fresh ? kept! : await quoteListing(a, seller, (h.record.body as unknown as Listing).code, x.deal as DealMode | undefined);
        bargains.delete(String(x.hit));
        return askHuman(gw, `Buy "${q.terms.what.title}" for ${money(q.terms.what.price)} — ${q.terms.deal === 'safe' ? 'safe deal (payment in escrow until the meeting)' : 'directly (you settle it yourselves)'}`,
          { what: q.terms.what, deal: q.terms.deal, meet_within_hours: q.terms.times.meet_ms / 3_600_000, ...(q.terms.deal === 'safe' ? { arbiter_fee_cap_if_dispute: q.terms.arbiter_fee_cap?.max ?? null } : {}) } as unknown as Json,
          async () => { const r = await buyListing(a, seller, q, { chain: o.chain }); return { agreement: r.id, deal: r.deal, arbiters: r.arbiters, arbiter_fee_if_dispute: r.arbiter_fee } as unknown as Json; },
          // only a safe deal is paid through AP2: in a direct one the money bypasses the gateway
          q.terms.deal === 'safe' ? { payee: payeeOf(h), amount: q.terms.what.price, items: [{ id: recordId(h.record), title: q.terms.what.title, quantity: 1 }] } : undefined);
      },
    }, {
      name: 'board_dispute', title: 'Dispute a purchase',
      description: 'For the buyer, in a safe deal: the item is wrong, broken or was not handed over. The seller\'s payout at the deadline is stopped and the case goes to the deal\'s arbiter; the arbiter\'s fee is placed as a deposit (the losing party pays). The ruling arrives as an event. The person confirms it.',
      input: z.object({ agreement: z.string(), reason: z.string() }),
      async run(x) { return askHuman(gw, `Dispute about purchase ${String(x.agreement).slice(0, 18)}…: ${String(x.reason)}`, { agreement: String(x.agreement), reason: String(x.reason) }, async () => (await disputeSale(a, String(x.agreement) as HashId, String(x.reason))) as unknown as Json); },
    }, {
      name: 'board_evidence', title: 'Explanations to the arbiter',
      description: 'For the seller or the buyer: explanations and evidence to the arbiter in a dispute about a deal (the seller gets the board.disputed event). The person confirms it.',
      input: z.object({ agreement: z.string(), text: z.string() }),
      async run(x) { return askHuman(gw, `To the arbiter on deal ${String(x.agreement).slice(0, 18)}…`, { text: String(x.text) }, async () => (await saleEvidence(a, String(x.agreement) as HashId, String(x.text))) as unknown as Json); },
    }];
  };
}
export type { Did };
