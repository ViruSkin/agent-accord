// Visitors of the public demo: anybody may get an agent of their own for half an hour, with play money, buy something and decide
// about the deal. The agent is an ordinary gateway of a person: the visitor's page confirms, and the visitor's own AI can work with it by a key.
// Nothing a visitor writes is shown to others: they choose among what the world sells and answer yes or no.
import { atTime, toB64u, type HashId, type Json } from 'accord-core';
import { rmSync } from 'node:fs';
import { coreTools, HitBook, mcpHandler, type Gateway, type Tool } from '../../accord-gateway/src/index.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';
import type { Director, Plan } from './director.ts';
import type { SimWorld } from './world.ts';

const LIFE_MS = 30 * 60_000, DOOR_MS = 90_000, WAIT_MS = 45_000, HOUR_MS = 3_600_000;
const NAMES = ['Mango', 'Coconut', 'Papaya', 'Lychee', 'Banana', 'Guava', 'Durian', 'Pomelo', 'Rambutan', 'Tamarind', 'Jackfruit', 'Longan'];
/** What the visitor's own AI may do. Everything else needs addresses from outside or lets it write something others would see. */
const ALLOWED = new Set(['accord_whoami', 'accord_schemas', 'accord_search', 'accord_deals', 'accord_report', 'accord_reputation', 'accord_next_event', 'accord_money', 'commerce_prepare_purchase', 'commerce_dispute']);
const COMPLAINT = 'The buyer says that something is wrong with the order';
const SMALL = new Set('a an and any for from get give i in is it like me my need of on one or please some something the to want with would buy order home some new good best cheap'.split(' '));

export interface VisitorsOptions {
  port: number;
  /** At the same time, new ones an hour from everybody and from one address, purchases of one visitor. */
  live?: number; hourly?: number; per_address?: number; purchases?: number;
  log?: (s: string) => void;
}
interface Offer { hit: string; title: string; variant: string; price: number; currency: string; shop: string; by_weight: boolean }
interface Order { id: HashId; title: string; stage: string; ask: 'door' | 'check' | null; plan: Plan }
interface Guest {
  token: string; id: string; name: string; gw: Gateway; key: string; until: number; tools: Map<string, Tool>; mcp: ReturnType<typeof mcpHandler>;
  offers: Offer[]; asked: string | null; found: boolean; busy: string | null; notes: string[]; orders: Order[]; door: Map<string, () => void>; bought: number; calls: number;
  screens: Set<ReadableStreamDefaultController<Uint8Array>>; stops: (() => void)[]; leave(): void;
}
type Quoted = { goods_max?: { amount: number; currency: string }; delivery?: { amount: number }; total_max?: { amount: number }; ship_from?: string; eta_hours?: number };

export function startVisitors(w: SimWorld, director: Director, o: VisitorsOptions) {
  const live = o.live ?? 6, hourly = o.hourly ?? 40, perAddress = o.per_address ?? 4, purchases = o.purchases ?? 4, log = o.log ?? (() => {});
  const guests = new Map<string, Guest>(), enc = new TextEncoder();
  const came: { at: number; from: string }[] = [];
  let count = 0, stopped = false;

  /** Somebody new is ready before they are asked for: a passport and an account on the network take some seconds. */
  type Ready = Awaited<ReturnType<SimWorld['visitor']>> & { id: string; name: string };
  let next: Promise<Ready> | null = null;
  const prepare = (): Promise<Ready> => {
    const n = ++count, name = `Guest ${NAMES[(n - 1) % NAMES.length]}${n > NAMES.length ? ' ' + Math.ceil(n / NAMES.length) : ''}`, id = `guest-${n}`;
    const p = w.visitor({ id, name }).then(v => ({ ...v, id, name }));
    p.catch(e => { log(`visitor: ${(e as Error).message}`); if (next === p) next = null; });
    return p;
  };
  next = prepare();

  const view = (g: Guest) => ({
    name: g.name, id: g.id, until: g.until, money: w.balance(g.gw.did), currency: w.spec.currency, busy: g.busy, asked: g.asked, found: g.found, offers: g.offers, notes: g.notes.slice(-8),
    left: purchases - g.bought,
    confirm: g.gw.confirmations().filter(c => c.status === 'pending').map(c => { const d = c.details as unknown as Quoted; return { id: c.id, title: c.title, ...(c.payment ? { goods: d.goods_max?.amount ?? 0, delivery: d.delivery?.amount ?? 0, total: d.total_max?.amount ?? c.payment.amount.amount, from: d.ship_from ?? null } : {}) }; }),
    orders: g.orders.map(({ plan: _p, ...x }) => x),
  });
  const show = (g: Guest) => { const s = enc.encode(`data: ${JSON.stringify(view(g))}\n\n`); for (const c of g.screens) { try { c.enqueue(s); } catch { g.screens.delete(c); } } };
  const note = (g: Guest, s: string) => { g.notes.push(s); if (g.notes.length > 30) g.notes.shift(); show(g); };
  /** One thing at a time: the page is told what is going on, and a failure is told in words. */
  async function doing(g: Guest, what: string, fn: () => Promise<unknown>) {
    if (g.busy) throw new Error('one thing at a time: the agent is still busy');
    g.busy = what; show(g);
    try { await fn(); } catch (e) { note(g, `It did not work: ${(e as Error).message}`); }
    finally { g.busy = null; show(g); }
  }

  /** The order has been concluded: the shop and the courier of this world serve it, and the visitor decides at the door and after it. */
  function adopt(g: Guest, id: HashId, title: string, q: Quoted) {
    const plan: Plan = { story: 'happy', buyer: null, title, goods: q.goods_max?.amount ?? 0, delivery: q.delivery?.amount ?? 0, meet: link => g.gw.agent.answerMeeting(link, r => r.escrow === id),
      door: () => new Promise<void>(open => {
        // nobody opens for a minute and a half: a neighbor takes the parcel, the courier does not stand there forever
        const late = atTime(Date.now() + DOOR_MS, () => done()), done = () => { late(); g.door.delete(id); order.ask = null; show(g); open(); };
        g.door.set(id, done); order.ask = 'door'; order.stage = 'The courier is at your door'; show(g);
      }) };
    const order: Order = { id, title, stage: 'The money is locked, the shop is packing', ask: null, plan };
    g.orders.unshift(order); g.bought++;
    log(`${g.name} bought ${title}`);
    director.adopt(id, plan);
    show(g);
  }

  async function begin(): Promise<Guest> {
    const mine = next ?? prepare();
    next = null;
    const v = await mine, gw = v.gw, book = new HitBook();
    if (guests.size + 1 < live && !stopped) next = prepare();
    const tools = [...coreTools(gw, book), ...commerceTools({ chain: w.chain, arbiters: v.arbiters, policy: w.policy })(gw, book)].filter(t => ALLOWED.has(t.name)).map(t => own(t));
    const g: Guest = { token: toB64u(crypto.getRandomValues(new Uint8Array(24))), id: v.id, name: v.name, gw, key: gw.addClient('the visitor’s own AI').token, until: Date.now() + LIFE_MS, tools: new Map(tools.map(t => [t.name, t])), mcp: mcpHandler(gw, () => tools),
      offers: [], asked: null, found: true, busy: null, notes: [], orders: [], door: new Map(), bought: 0, calls: 0, screens: new Set(), stops: [], leave: v.leave };
    function own(t: Tool): Tool {
      if (t.name === 'commerce_dispute') return { ...t, run: x => t.run({ ...x, reason: COMPLAINT }) };
      if (t.name === 'accord_report') return { ...t, run: async x => { if (x.event !== 'received' && x.event !== 'cancel') throw new Error('here only received or cancel can be reported'); return t.run({ agreement: x.agreement, event: x.event }); } };
      if (t.name === 'commerce_prepare_purchase') return { ...t, run: async x => { if (g.bought >= purchases) throw new Error('enough for one visit: this agent has used up its purchases'); return t.run({ ...x, fulfillment: 'delivery' }); } };
      // proxies on the way drop a request that is silent for too long
      if (t.name === 'accord_next_event') return { ...t, run: x => new Promise<Json>((ok, no) => { const late = atTime(Date.now() + WAIT_MS, () => ok({ nothing_yet: true, next: 'call again with the same number' } as Json)); t.run(x).then(ok, no).finally(late); }) };
      return t;
    }
    // both the page and the visitor's AI ask for a confirmation in the same way: what has been paid is an order of this world
    g.stops.push(gw.onPush(e => {
      const d = e.data as { id?: string; result?: { ok?: boolean; agreementId?: string; error?: string }; error?: string };
      if (e.kind === 'action.done' && d.result?.agreementId && d.result.ok !== false) { const c = gw.confirmation(d.id!); adopt(g, d.result.agreementId as HashId, c?.payment?.items?.[0]?.title ?? 'An order', (c?.details ?? {}) as Quoted); }
      else if (e.kind === 'action.done' && d.result?.ok === false) note(g, 'The deal was not made: somebody has refused. No money has left you.');
      else if (e.kind === 'action.failed') note(g, `It did not work: ${d.error}`);
      show(g);
    }));
    g.stops.push(gw.agent.onDeals(e => {
      const x = g.orders.find(y => y.id === e.escrow), f = e.kind === 'fact' ? e.change.fact as { event?: string } | null : null;
      if (!x) return;
      if (f?.event === 'handed_over') x.stage = 'The courier is on the way';
      if (f?.event === 'delivered') { x.stage = 'Delivered. Is everything all right? Without an answer the shop is paid in a minute'; x.ask = 'check'; }
      if (f?.event === 'received') { x.stage = 'You said it is fine: the money is on its way to the shop and the courier'; x.ask = null; }
      if (f?.event === 'disputed') { x.stage = 'A dispute: the payout is stopped, an arbiter drawn by lot is looking into it'; x.ask = null; }
      if (f?.event === 'ruling') x.stage = 'The arbiter has decided';
      if (e.kind === 'closed') { x.ask = null; x.stage = f?.event === 'ruling' || gw.agent.party?.deal(x.id)?.facts.some(y => y.event === 'ruling') ? 'Closed by the arbiter: the price of the goods is back with you' : (e.change.closure as { refunded?: boolean } | null)?.refunded ? 'Cancelled: all the money is back with you' : 'Done: the shop and the courier have been paid'; }
      show(g);
    }));
    g.stops.push(w.bank.accounts.listen(holder => { if (holder === gw.did) show(g); }));
    g.stops.push(atTime(g.until, () => end(g)));
    guests.set(g.token, g);
    w.introduce();
    log(`a visitor has come: ${g.name}`);
    return g;
  }

  function end(g: Guest) {
    if (!guests.delete(g.token)) return;
    for (const open of [...g.door.values()]) open();
    for (const f of g.stops) f();
    for (const c of g.screens) { try { c.close(); } catch { /* the page is gone */ } }
    void g.mcp.close();
    // the courier may still be at the door: the agent goes a little later
    const bye = () => { g.gw.stop(); g.leave(); rmSync(g.gw.dir, { recursive: true, force: true }); };
    if (stopped) bye(); else atTime(Date.now() + 2 * DOOR_MS, bye, { unref: true });
    if (!next && !stopped) next = prepare();
    log(`the visitor has gone: ${g.name}`);
  }

  /** Words of a person against the catalogs: no AI here, the visitor can bring their own. */
  async function search(g: Guest, text: string) {
    const most = /(?:under|below|up to|max|less than)\s*฿?\s*(\d{1,7})/i.exec(text)?.[1];
    const words = [...new Set(text.toLowerCase().replace(/(?:under|below|up to|max|less than)\s*฿?\s*\d+/gi, ' ').split(/[^\p{L}\p{N}]+/u).filter(x => x.length > 1 && !SMALL.has(x)).map(x => x.length > 3 ? x.replace(/s$/, '') : x))].slice(0, 6);
    g.asked = text; g.offers = []; g.found = true;
    if (!words.length) { g.found = false; return; }
    const found = new Map<string, { offer: Offer; hits: number }>();
    // a word may also name a kind of goods: "shoes" is in no title, but it is a category
    const kinds = [...new Set(w.shops.flatMap(s => s.spec.listings.map(l => l.category)))], ofKind = kinds.filter(k => words.some(x => k.split('.').slice(1).some(y => y.startsWith(x))));
    const asks: { text?: string; filters?: Json; exact: boolean }[] = [...(words.length > 1 ? [{ text: words.join(' '), exact: true }] : []), ...(ofKind.length ? [{ filters: [{ path: 'category', op: 'in', values: ofKind }] as unknown as Json, exact: false }] : []), ...words.map(text => ({ text, exact: false }))];
    for (const { exact, ...t } of asks) {
      for (const schema of ['goods', 'food']) {
        const r = await g.tools.get('accord_search')!.run({ schema, type: 'commerce.listing', ...t, group: 'object' }) as unknown as { hits: { id: string; author: string; author_claims: { legal_name?: string }; variants: number[]; record: { title: string; product_code: string; sale_unit?: string; variants: { price: { amount: number; currency: string }; attributes?: Record<string, unknown> }[] } }[] };
        for (const h of r.hits) {
          const k = `${h.author} ${h.record.product_code}`, x = h.record.variants[h.variants[0] ?? 0]!, old = found.get(k);
          if (old) { old.hits++; continue; }
          if (most && x.price.amount > Number(most) * 100) continue;
          found.set(k, { hits: exact ? 10 : 1, offer: { hit: h.id, title: h.record.title, variant: ['color', 'size', 'size_eu'].map(k => x.attributes?.[k]).filter(y => typeof y === 'string' || typeof y === 'number').join(', '), price: x.price.amount, currency: x.price.currency, shop: w.shops.find(s => s.did === h.author)?.name ?? String(h.author_claims.legal_name ?? ''), by_weight: h.record.sale_unit === 'weight' } });
        }
      }
      if (found.size >= 6) break;
    }
    g.offers = [...found.values()].sort((a, b) => b.hits - a.hits || a.offer.price - b.offer.price).slice(0, 6).map(x => x.offer);
    g.found = g.offers.length > 0;
  }

  const order = (g: Guest, id: unknown) => { const x = g.orders.find(y => y.id === id); if (!x) throw new Error('no such order'); return x; };
  async function act(g: Guest, what: string, b: Record<string, unknown>) {
    if (what === 'ask') return doing(g, 'Looking through the shops', () => search(g, String(b.text ?? '').slice(0, 120)));
    if (what === 'choose') {
      const f = g.offers.find(x => x.hit === b.hit);
      if (!f) throw new Error('no such offer');
      for (const c of g.gw.confirmations()) if (c.status === 'pending' && c.payment) await g.gw.decide(c.id, false);
      return doing(g, 'Asking the shop and the couriers for their price', () => g.tools.get('commerce_prepare_purchase')!.run({ hit: f.hit, quantity: f.by_weight ? 500 : 1 }));
    }
    if (what === 'decide') return doing(g, b.yes === true ? 'All sides sign, then the money is locked: some seconds of real cryptography' : 'Cancelling', () => g.gw.decide(String(b.id), b.yes === true));
    if (what === 'open') { const x = order(g, b.id); g.door.get(x.id)?.(); return; }
    if (what === 'fine') { const x = order(g, b.id); return doing(g, 'Signing that you have it', async () => { const r = await g.gw.agent.deals.fact(x.id, 'received'); if (!r.ok) throw new Error(r.error ?? 'the network did not take it'); }); }
    if (what === 'wrong') { const x = order(g, b.id); x.plan.story = 'wrong_item'; return doing(g, 'Stopping the payout and calling an arbiter', () => director.dispute(g.gw, x.id, x.plan, COMPLAINT)); }
    if (what === 'leave') { end(g); return; }
    throw new Error('unknown action');
  }

  const no = (status: number, error: string) => Response.json({ error }, { status });
  const server = Bun.serve({ port: o.port, hostname: '127.0.0.1', idleTimeout: 0, maxRequestBodySize: 256 * 1024,
    async fetch(req) {
      const u = new URL(req.url), path = u.pathname.replace(/^\/visit\/?/, '');
      if (path === '' && req.method === 'GET') return Response.json({ open: guests.size < live, live: guests.size, minutes: LIFE_MS / 60_000 });
      if (path === 'mcp') {
        const key = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1], g = key ? [...guests.values()].find(x => x.key === key) : undefined;
        if (!g) return no(401, 'the key of a visit is required: open the demo and take one there. It works while the visit lasts');
        if (++g.calls > 600) return no(429, 'too many requests for one visit');
        return g.mcp.fetch(req, 'visitor-ai');
      }
      if (path === 'start' && req.method === 'POST') {
        const now = Date.now(), from = req.headers.get('x-visitor') ?? '';
        while (came.length && came[0]!.at < now - HOUR_MS) came.shift();
        if (guests.size >= live) return no(503, 'All the places are taken now. Look at the living world meanwhile and try again in some minutes.');
        if (came.length >= hourly || came.filter(x => x.from === from).length >= perAddress) return no(429, 'Too many new visits in the last hour. Try again later.');
        came.push({ at: now, from });
        try { const g = await begin(); return Response.json({ token: g.token, key: g.key, ...view(g) }); }
        catch (e) { log(`visitor: ${(e as Error).message}`); return no(503, 'The world is still waking up. Try again in a minute.'); }
      }
      const g = guests.get(u.searchParams.get('t') ?? req.headers.get('x-visit') ?? '');
      if (!g) return no(404, 'this visit is over');
      if (path === 'events' && req.method === 'GET') {
        let mine: ReadableStreamDefaultController<Uint8Array>;
        return new Response(new ReadableStream<Uint8Array>({ start(c) { mine = c; g.screens.add(c); c.enqueue(enc.encode(`data: ${JSON.stringify(view(g))}\n\n`)); }, cancel() { g.screens.delete(mine); } }),
          { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
      }
      if (req.method !== 'POST') return no(405, 'POST');
      if (++g.calls > 600) return no(429, 'too many requests for one visit');
      try { await act(g, path, (await req.json().catch(() => ({}))) as Record<string, unknown>); return Response.json({ ok: true }); }
      catch (e) { return no(400, (e as Error).message); }
    } });
  return { url: `http://127.0.0.1:${server.port}`, live: () => guests.size,
    stop() { stopped = true; for (const g of [...guests.values()]) end(g); void next?.then(v => { v.gw.stop(); v.leave(); }).catch(() => {}); server.stop(true); } };
}
