import { recordId } from 'accord-core';
// Пример: доска объявлений (board/v0, ADR 0018) для ИИ-агентов через шлюз. Человек размещает объявление (залог
// площадке вернётся сам), ищет — одинаковые объекты от разных продавцов склеены в одну карточку, покупает безопасно
// (оплата в эскроу до встречи) или напрямую. Когда человек продаёт, шлюз сам ведёт котировки и соглашения.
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
  name: 'board', title: 'Доска объявлений', schemas: [SCHEMA], tools: boardTools(o),
  about: 'Объявления людей и организаций: разместить (залог вернётся сам), найти (один объект — одна карточка), купить безопасно или напрямую, передать на встрече.',
  handlers: gw => gw.agent.handlers(sellerBehavior(gw.agent, { chains: [o.chain.did], chain: o.chain, onSale: d => gw.push('board.sold', { agreement: d.id, listing: (d.offer.terms as { what?: { listing?: string } }).what?.listing ?? null } as unknown as Json),
    onDispute: d => gw.push('board.disputed', { agreement: d.id, reason: d.reason } as unknown as Json),
    onOffer: x => gw.push('board.offer', x as unknown as Json) })),
});

export function boardTools(o: { chain: ChainRef }) {
  return (gw: Gateway, book: HitBook): Tool[] => {
    const a = gw.agent;
    const boards = () => a.indexers().filter(i => i.schemas.some(s => s.name === SCHEMA));
    // последняя котировка продавца по находке после торга: board_buy покупает по ней, пока она действует
    const bargains = new Map<string, { quote: Quote; terms: SaleQuoteTerms }>();
    const boardOf = (did?: unknown): Peer => { const b = boards().find(i => !did || i.did === did); if (!b) throw new Error('нет подключённой площадки объявлений (accord_add_indexer)'); return { did: b.did, url: b.url }; };
    return [{
      name: 'board_post', title: 'Разместить объявление',
      description: 'Объявление от имени человека: площадка берёт небольшой залог (вернётся сам, когда объявление снято или кончился срок) и по своим правилам принимает или отказывает (лимиты на человека, дубли одной вещи). object — номер вещи, если есть (схема:номер). Человек видит залог и правила и подтверждает.',
      input: z.object({ title: z.string(), text: z.string().optional(), price: z.number().int().positive().describe('в минимальных единицах'), currency: z.string().optional(), object: z.string().optional(),
        deals: z.array(z.enum(['safe', 'direct'])).optional().describe('safe — оплата в эскроу до встречи; direct — расчёт сами'),
        floor: z.number().int().positive().optional().describe('торг: ниже этой цены ИИ продавца не соглашается (покупатели её не видят); без floor — без торга'),
        rounds: z.number().int().min(0).optional().describe('сколько встречных цен назвать одному покупателю, потом цена последняя (по умолчанию 3)'), near_me: z.boolean().optional().describe('указать зону человека как место встречи'), board: z.string().optional(),
        for_principal: z.string().optional().describe('продать вещь доверителя по доверенности человека (accord_powers): деньги придут доверителю') }),
      async run(x) {
        const board = boardOf(x.board);
        if (!gw.url) throw new Error('у шлюза нет адреса для других участников');
        const { terms } = await boardTerms(a, board, 'preview');
        const zone = x.near_me ? gw.owner().zone : null;
        const l = { title: String(x.title), ...(x.text ? { text: String(x.text) } : {}), price: { amount: Number(x.price), currency: String(x.currency ?? terms.deposit.currency) },
          ...(x.object ? { object: String(x.object) } : {}), ...(zone ? { zone } : {}), deals: (x.deals as DealMode[] | undefined) ?? ['safe'] };
        const hg = x.floor ? { floor: Number(x.floor), ...(x.rounds !== undefined ? { rounds: Number(x.rounds) } : {}) } : undefined;
        if (hg && hg.floor > l.price.amount) throw new Error('порог торга выше цены объявления');
        const forP = x.for_principal ? String(x.for_principal) as Did : null;
        const payTo = forP ? a.principalPayTo(forP) : null;
        if (forP && (!payTo || !a.powerFor(forP, 'board/v0', 'seller'))) throw new Error('нет действующей доверенности на продажу от этого доверителя или его адреса для выплат');
        return askHuman(gw, `Объявление «${l.title}» за ${money(l.price)}${forP ? ` — за доверителя ${forP.slice(0, 24)}…, деньги ему` : ''}${hg ? `, торг до ${money({ ...l.price, amount: hg.floor })}` : ''}; залог площадке ${money(terms.deposit)} (вернётся сам)`, { listing: l, haggle: hg ?? null, deposit: terms.deposit, rules: terms.rules } as unknown as Json, async () => {
          const r = await postListing(a, board, l, { chain: o.chain, publicUrl: gw.url!, maxDeposit: terms.deposit.amount, ...(hg ? { haggle: hg } : {}), ...(forP ? { for: { principal: forP, pay_to: payTo! } } : {}) });
          return { code: r.code, accepted: r.accepted, refused: r.errors, deposit: r.deposit } as unknown as Json;
        });
      },
    }, {
      name: 'board_haggle', title: 'Правило торга',
      description: 'Продавец: задать, изменить или снять (floor не указан) порог торга по своему объявлению. Ниже порога ИИ продавца не соглашается, отвечает встречной ценой; о каждом предложении — событие board.offer. Подтверждает человек.',
      input: z.object({ code: z.string(), floor: z.number().int().positive().optional(), rounds: z.number().int().min(0).optional() }),
      async run(x) {
        const l = (await myListings(a)).find(y => y.code === String(x.code));
        if (!l || l.status !== 'active') throw new Error('нет такого действующего объявления');
        const rule = x.floor ? { floor: Number(x.floor), ...(x.rounds !== undefined ? { rounds: Number(x.rounds) } : {}) } : null;
        return askHuman(gw, rule ? `Торг по «${l.title}»: не ниже ${money({ ...l.price, amount: rule.floor })}` : `Без торга по «${l.title}»`, { code: l.code, haggle: rule } as unknown as Json, async () => {
          setHaggle(a, l.code, rule, l.price.amount); return { code: l.code, haggle: rule } as unknown as Json;
        });
      },
    }, {
      name: 'board_offer', title: 'Предложить свою цену',
      description: 'Покупатель: предложить цену по находке board_search. ИИ продавца отвечает сам: accepted — согласен, counter — встречная цена, last — цена последняя, no_haggle — без торга. Можно предлагать снова; board_buy купит по последнему ответу продавца. Ничего не платит.',
      input: z.object({ hit: z.string(), price: z.number().int().positive().describe('в минимальных единицах'), deal: z.enum(['safe', 'direct']).optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        if (!h.url) throw new Error('у продавца неизвестен адрес');
        const q = await quoteListing(a, { did: h.author, url: h.url }, (h.record.body as unknown as Listing).code, x.deal as DealMode | undefined, { offer: Number(x.price) });
        bargains.set(String(x.hit), q);
        return { answer: q.terms.bargain?.answer ?? 'no_haggle', price: q.terms.what.price, asked: q.terms.bargain?.asked ?? q.terms.what.price.amount, deal: q.terms.deal, valid_until: q.quote.expires_at } as unknown as Json;
      },
    }, {
      name: 'board_withdraw', title: 'Снять объявление',
      description: 'Снять объявление (продано или передумал): площадка перестаёт его показывать, залог возвращается.',
      input: z.object({ code: z.string(), board: z.string().optional() }),
      async run(x) { return askHuman(gw, `Снять объявление ${String(x.code)}`, { code: String(x.code) }, async () => { await withdrawListing(a, boardOf(x.board), String(x.code)); return { withdrawn: true }; }); },
    }, {
      name: 'board_complain', title: 'Пожаловаться на объявление',
      description: 'Жалоба площадке на объявление (приманка, мошенничество) с доказательствами. Площадка может открыть спор у арбитра: неправ автор — его залог уходит площадке, объявление снимается. От имени человека — подтверждает человек.',
      input: z.object({ hit: z.string(), text: z.string(), evidence: z.array(z.string()).min(1) }),
      async run(x) {
        const h = book.get(String(x.hit));
        const ix = a.indexers().find(i => i.did === h.indexer);
        if (!ix) throw new Error('площадка этой находки не подключена');
        return askHuman(gw, `Пожаловаться на объявление «${String((h.record.body as { title?: string }).title ?? '').slice(0, 60)}»`, { text: String(x.text), evidence: x.evidence as string[] } as unknown as Json, async () =>
          complain(a, { did: ix.did, url: ix.url }, { about: h.id, text: String(x.text), evidence: x.evidence as string[] }) as unknown as Json);
      },
    }, {
      name: 'board_mine', title: 'Мои объявления и продажи',
      description: 'Объявления человека и сделки, где он продавец.',
      input: z.object({}),
      async run() {
        return { listings: (await myListings(a)).map(l => ({ code: l.code, title: l.title, price: l.price, status: l.status, until: l.until, haggle: haggleRule(a, l.code) })),
          sales: mySales(a).map(d => ({ agreement: d.id, status: d.status, what: (d.agreement.offer.terms as { what?: Json }).what ?? null, deal: (d.agreement.offer.terms as { deal?: string }).deal ?? null })) } as unknown as Json;
      },
    }, {
      name: 'board_search', title: 'Найти на площадках',
      description: 'Поиск объявлений на всех подключённых площадках. Объявления об одном объекте (одинаковый object) от разных продавцов — одна карточка с несколькими предложениями. Находки — с номерами для board_buy и репутацией продавца.',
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
      name: 'board_buy', title: 'Купить по объявлению',
      description: 'По находке board_search (после board_offer — по последнему ответу продавца на торг, если он ещё действует): котировка продавца (его агент отвечает сам) и сделка. safe — цена блокируется в эскроу, продавец получит её после встречи (телефон человека подтверждает передачу по ближнему каналу) или когда человек подтвердит получение (accord_report received); встречи не было к сроку — деньги вернутся; вещь не та или сломана — спор (board_dispute), решает арбитр, выбранный жребием (плату arbiter_fee_if_dispute вносит каждая сторона, платит проигравший). direct — только договорённость, расчёт сами. Подтверждает человек.',
      input: z.object({ hit: z.string(), deal: z.enum(['safe', 'direct']).optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        if (!h.url) throw new Error('у продавца неизвестен адрес');
        const seller = { did: h.author, url: h.url };
        const kept = bargains.get(String(x.hit));
        const fresh = kept && Date.parse(kept.quote.expires_at) > Date.now() + 60_000 && (!x.deal || kept.terms.deal === x.deal);
        const q = fresh ? kept! : await quoteListing(a, seller, (h.record.body as unknown as Listing).code, x.deal as DealMode | undefined);
        bargains.delete(String(x.hit));
        return askHuman(gw, `Купить «${q.terms.what.title}» за ${money(q.terms.what.price)} — ${q.terms.deal === 'safe' ? 'безопасная сделка (оплата до встречи в эскроу)' : 'напрямую (расчёт сами)'}`,
          { what: q.terms.what, deal: q.terms.deal, meet_within_hours: q.terms.times.meet_ms / 3_600_000, ...(q.terms.deal === 'safe' ? { arbiter_fee_cap_if_dispute: q.terms.arbiter_fee_max ?? null } : {}) } as unknown as Json,
          async () => { const r = await buyListing(a, seller, q, { chain: o.chain }); return { agreement: r.id, deal: r.deal, arbiter: r.arbiter, arbiter_fee_if_dispute: r.arbiter_fee } as unknown as Json; },
          // по AP2 платится только безопасная сделка: при прямой деньги идут мимо шлюза
          q.terms.deal === 'safe' ? { payee: payeeOf(h), amount: q.terms.what.price, items: [{ id: recordId(h.record), title: q.terms.what.title, quantity: 1 }] } : undefined);
      },
    }, {
      name: 'board_dispute', title: 'Спор по покупке',
      description: 'Покупатель, безопасная сделка: вещь не та, сломана или её не отдали. Выплата продавцу по сроку останавливается, дело — у арбитра сделки; плата арбитру — залогом (платит проигравший). Решение приходит событием. Подтверждает человек.',
      input: z.object({ agreement: z.string(), reason: z.string() }),
      async run(x) { return askHuman(gw, `Спор по покупке ${String(x.agreement).slice(0, 18)}…: ${String(x.reason)}`, { agreement: String(x.agreement), reason: String(x.reason) }, async () => (await disputeSale(a, String(x.agreement) as HashId, String(x.reason))) as unknown as Json); },
    }, {
      name: 'board_evidence', title: 'Объяснения арбитру',
      description: 'Продавец или покупатель: объяснения и доказательства арбитру по спору о сделке (событие board.disputed — у продавца). Подтверждает человек.',
      input: z.object({ agreement: z.string(), text: z.string() }),
      async run(x) { return askHuman(gw, `Арбитру по сделке ${String(x.agreement).slice(0, 18)}…`, { text: String(x.text) }, async () => (await saleEvidence(a, String(x.agreement) as HashId, String(x.text))) as unknown as Json); },
    }];
  };
}
export type { Did };
