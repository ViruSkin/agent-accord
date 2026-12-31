// Live world model built incrementally from the observer stream: every event is processed once.
// Orders, shopping trails, balances, catalogs and reviews — what each participant's own code saw.
import type { Did, Envelope, ObservedEvent, ParticipantInfo, Registry, Revealed, SignedRecord } from './types'

type Body = Record<string, unknown>
const obj = (x: unknown): Body => (x && typeof x === 'object' ? x as Body : {})
const num = (x: unknown) => (typeof x === 'number' ? x : null)
const amt = (x: unknown) => num(obj(x).amount)
const isSealed = (x: unknown) => Array.isArray(obj(x).recipients)
const itemsOf = (x: unknown): Item[] => ((x as Body[] | undefined) ?? []).map(i => ({ title: String(i.title ?? '?'), sku: String(i.sku ?? ''), product_code: String(i.product_code ?? ''), quantity: Number(i.quantity ?? 1),
  sale_unit: String(i.sale_unit ?? 'piece'), unit_price: amt(i.unit_price), total: amt(i.total ?? i.max_total) }))

export interface Msg { key: string; seq: number; at: string; env: Envelope; channel: string; seenBy: Did[]; seqBy: Record<Did, number> }

export interface Item { title: string; sku: string; product_code: string; quantity: number; sale_unit: string; unit_price: number | null; total: number | null; attributes?: Record<string, unknown> }
export interface EscrowState {
  id: string; state: string; currency: string; locked: number; refunded: number
  payouts: { role: string; to: Did; cap: number; paid: number | null; paid_at?: string; cancelled: boolean }[]
  deposits: { role: string; party?: Did; amount: number; returned?: number | null }[]
  facts: { event: string; role: string; party: Did; received_at: string; data: unknown }[]
  closure: Body | null
}
export type Status = 'agreed' | 'paid' | 'shipped' | 'delivered' | 'completed' | 'disputed' | 'resolved' | 'settled' | 'refunded'
export interface Order {
  key: string; id: string | null; offerId: string
  createdAt: string; updatedAt: string
  /** The sphere: the profile of the agreement without the version. */
  sphere: string; terms: Body; proposeSeq: number
  /** What it is about, for the spheres where the open part of the quotes says it. */
  title?: string
  roles: Record<string, Did>
  items: Item[]
  from: { code: string; name: string } | null
  delivery: { price: number; eta_hours: number; service: string } | null
  goods: number; total: number; currency: string
  arbiterFee: number | null
  /** Payout plan in the same order as escrow payouts: who gets paid and from whose deposit (null — from the buyer's payment). */
  plan: { to: string; from_deposit: string | null }[]
  parcel: { weight_g: number; max_side_mm: number; fragile: boolean; storage: string } | null
  escrow: EscrowState | null
  status: Status
  dispute: { statement: string; at: string; by: Did } | null
  ruling: { at: string; data: Body } | null
  reviews: { role: string; rating: number; text: string; at: string }[]
  msgs: Msg[]
  /** Hub event seq of the offer as each party received it (to open sealed parts with that party's key). */
  offerSeq: Record<Did, number>
  trail: Trail | null
}
export interface Step { at: string; kind: 'search' | 'results' | 'ask' | 'quote' | 'declined' | 'propose' | 'signed' | 'paid'; text: string; who: Did | null; msg: string }
/** A block of the network as a stranger reads it; `seen` — what only the sides know (the demonstration adds it, the network has none of it). */
export interface ChainTx { id: string; type: string; from: Did; at: number; bytes: number; ok: boolean; error: string | null; body: Body
  seen: { who?: Did; paid?: number; rest?: number; currency?: string } }
export interface ChainBlock { height: number; id: string; prev: string | null; time: number; proposer: Did; state: string; random: string; txs: ChainTx[]
  deals: { escrow: string; kind: string; line?: number; lines?: { index: number; payout: number; funder: string }[]; closure?: Body }[] }
export interface MoneyLine { index: number; payout: number; funder: string; state: 'locked' | 'released' | 'refundable' | 'paid' | 'returned' | 'moved'; amount?: number; paid?: number; rest?: number; currency: string }
export interface Fact { event: string; role: string; at: number; height: number; tx: string; data: Body }
/** A deal as it stands on the network: conditions, one-time keys, lines of money, facts. */
export interface ChainDeal { id: string; at: number; height: number; keys: Record<string, Did>; plan: Body; lines: MoneyLine[]; facts: Fact[]; txs: { height: number; tx: ChainTx }[]; closed: { at: number; height: number; closure: Body } | null; who: Record<string, Did> }
export interface Trail { key: string; buyer: Did; startedAt: string; need: string; steps: Step[]; order: string | null }
/** What a device agent (a refrigerator, a car) told its owner's agent. */
export interface DeviceNeed { id: string; state: 'working' | 'asked' | 'done' | 'refused' | 'failed'; title?: string; reason?: string; amount?: { amount: number; currency: string }; agreement?: string; at: string; problem?: string }
export interface DeviceQuestion { id: string; need?: string; title: string; why: string; says?: string; amount?: { amount: number; currency: string }; at: string; answer?: { ok: boolean; at: string } }
export interface DeviceState { needs: Map<string, DeviceNeed>; questions: Map<string, DeviceQuestion>; notices: { at: string; title: string }[] }
export interface Listing { author: Did; seq: number; at: string; body: Body }

const STATUS_ORDER: Status[] = ['agreed', 'paid', 'shipped', 'delivered', 'disputed', 'completed', 'resolved', 'settled', 'refunded']

export class WorldStore {
  registry: Registry = { participants: [] }
  byDid = new Map<Did, ParticipantInfo>()
  byId = new Map<string, ParticipantInfo>()
  msgs = new Map<string, Msg>()
  msgList: Msg[] = []
  orders = new Map<string, Order>()          // by offer id
  orderAlias = new Map<string, string>()     // agreement id / propose envelope id → offer id
  orderList: Order[] = []
  trails = new Map<Did, Trail[]>()
  balances = new Map<Did, Record<string, number>>()
  /** The participant's account at the issuing bank (outside the network, ADR 0102): they pay from it at the moment of a deal and cash out to it. */
  bank = new Map<Did, Record<string, number>>()
  listings = new Map<Did, Map<string, Listing>>()
  devices = new Map<Did, DeviceState>()
  blocks: ChainBlock[] = []
  chainDeals = new Map<string, ChainDeal>()
  /** Sums of the lines: only the sides open them, each for itself. */
  private sums = new Map<string, { cap: number; currency: string }>()
  records: (SignedRecord & { at: string })[] = []
  /** What each participant has sent ('>type'), received ('<type') and written in its journal ('+type'), times. */
  tally = new Map<Did, Record<string, number>>()
  private recSeen = new Set<string>()
  version = 0
  /** Called when the goods in an offer are sealed: the screen opens them through the hub and passes them to unsealOrder. */
  onSealed?: (orderKey: string, seq: number) => void
  private listeners = new Set<() => void>()

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  getVersion = () => this.version
  private count(did: Did, k: string) { let t = this.tally.get(did); if (!t) this.tally.set(did, t = {}); t[k] = (t[k] ?? 0) + 1 }
  /** The hub remembers more than the messages it has given: take its numbers. */
  setTally(t: Record<Did, Record<string, number>>) { for (const [d, x] of Object.entries(t)) this.tally.set(d as Did, { ...x }) }
  notify() { this.version++; for (const fn of this.listeners) fn() }

  setRegistry(r: Registry) {
    this.registry = r
    this.byDid = new Map(r.participants.map(p => [p.did, p]))
    this.byId = new Map(r.participants.map(p => [p.id, p]))
  }
  reset() {
    this.msgs.clear(); this.msgList = []; this.orders.clear(); this.orderAlias.clear(); this.orderList = []
    this.trails.clear(); this.balances.clear(); this.bank.clear(); this.listings.clear(); this.devices.clear(); this.blocks = []; this.chainDeals.clear(); this.sums.clear(); this.records = []; this.recSeen.clear(); this.tally.clear()
  }
  name(did: Did | null | undefined) { return did ? this.byDid.get(did)?.name ?? did.slice(did.lastIndexOf(':') + 1).slice(0, 8) + '…' : '—' }
  role(did: Did | null | undefined) { return did ? this.byDid.get(did)?.role ?? '' : '' }
  currency() { return this.registry.world?.currency ?? 'THB' }

  order(key: string): Order | undefined {
    const k = this.orderAlias.get(key) ?? key
    return this.orders.get(k)
  }
  ordersOf(did: Did): Order[] { return this.orderList.filter(o => Object.values(o.roles).includes(did)) }
  /** Things that order by themselves for this person. */
  thingsOf(owner: Did): ParticipantInfo[] { return this.registry.participants.filter(p => p.role === 'device' && p.profile?.owner === owner) }
  /** The person's orders: their own and those their things made for them. */
  boughtFor(did: Did): Order[] { const mine = new Set([did, ...this.thingsOf(did).map(p => p.did)]); return this.orderList.filter(o => mine.has(o.roles.buyer ?? '')) }
  device(did: Did): DeviceState {
    let d = this.devices.get(did)
    if (!d) { d = { needs: new Map(), questions: new Map(), notices: [] }; this.devices.set(did, d) }
    return d
  }
  /** Variant attributes from the shop's published listing (size, colour, storage…). */
  variant(seller: Did | undefined, productCode: string, sku: string): Record<string, unknown> | undefined {
    const l = seller ? this.listings.get(seller)?.get(productCode) : undefined
    return ((l?.body.variants as Body[] | undefined) ?? []).find(v => v.sku === sku)?.attributes as Record<string, unknown> | undefined
  }

  ingest(e: ObservedEvent) {
    if (e.dir === 'record' && e.record) return this.record(e.record, e.at)
    const known = this.msgs.get(e.envelope?.id ?? e.ref ?? '')
    if (!e.envelope && !known) return
    const env = e.envelope ?? known!.env
    if (known) {
      if (!known.seenBy.includes(e.seen_by)) { known.seenBy.push(e.seen_by); known.seqBy[e.seen_by] = e.seq }
      if (env.type === 'agreement.propose' && e.dir === 'in') { const o = this.order(env.id); if (o) o.offerSeq[e.seen_by] = e.seq }
      return
    }
    const m: Msg = { key: env.id, seq: e.seq, at: e.at, env, channel: e.channel, seenBy: [e.seen_by], seqBy: { [e.seen_by]: e.seq } }
    this.msgs.set(env.id, m)
    this.msgList.push(m)
    this.count(env.from, '>' + env.type); this.count(env.to, '<' + env.type)
    this.message(m, e)
    this.prune()
  }

  /** Keep the browser light on long runs: the latest orders and messages only. */
  private prune() {
    if (this.msgList.length > 120_000) for (const m of this.msgList.splice(0, 40_000)) this.msgs.delete(m.key)
    if (this.orderList.length > 800) for (const o of this.orderList.splice(600)) { this.orders.delete(o.offerId); if (o.trail) o.trail.order = o.trail.order }
  }

  private record(r: SignedRecord, at: string) {
    const k = r.author + '#' + r.seq
    if (this.recSeen.has(k)) return
    this.recSeen.add(k)
    this.count(r.author, '+' + r.type)
    this.records.push({ ...r, at })
    const b = obj(r.body)
    if (r.type === 'commerce.listing' && typeof b.product_code === 'string') {
      let m = this.listings.get(r.author)
      if (!m) { m = new Map(); this.listings.set(r.author, m) }
      m.set(b.product_code, { author: r.author, seq: r.seq, at, body: b })
    }
    if (r.type === 'accord.review') {
      const o = typeof b.agreement === 'string' ? this.order(b.agreement) : undefined
      if (o && !o.reviews.some(x => x.role === b.role)) { o.reviews.push({ role: String(b.role), rating: Number(b.rating), text: String(b.text ?? ''), at }); o.updatedAt = at }
    }
  }

  /** The parts of an offer opened by the hub (goods, delivery price, total) go into the order. */
  unsealOrder(key: string, values: Revealed[]) {
    const o = this.order(key)
    if (!o) return
    const at = (path: string) => values.find(v => v.path === path && v.value != null)?.value as Body | undefined
    const g = at('offer.terms.goods'), dp = at('offer.terms.delivery.price'), tm = at('offer.terms.total_max')
    if (g) { o.items = itemsOf(g.items); o.goods = amt(g.goods_max_total) ?? amt(g.goods_total) ?? o.goods }
    const price = dp ? amt(dp.price) : null
    if (price != null) o.delivery = o.delivery ? { ...o.delivery, price } : { price, eta_hours: 0, service: '' }
    o.total = amt(tm) ?? o.goods + (o.delivery?.price ?? 0)
  }

  private attach(o: Order, m: Msg) { if (!o.msgs.includes(m)) o.msgs.push(m); o.updatedAt = m.at }

  private message(m: Msg, e: ObservedEvent) {
    const env = m.env, b = obj(env.body)
    switch (env.type) {
      case 'ledger.account': case 'chain.balance': if (typeof b.did === 'string') this.balances.set(b.did, obj(b.balances) as Record<string, number>); return
      case 'chain.bank': if (typeof b.did === 'string') this.bank.set(b.did, obj(b.balances) as Record<string, number>); return
      case 'device.status': {
        const d = this.device(env.from)
        for (const n of (b.needs as DeviceNeed[] | undefined) ?? []) d.needs.set(n.id, n)
        for (const q of (b.questions as DeviceQuestion[] | undefined) ?? []) if (!d.questions.has(q.id)) d.questions.set(q.id, { ...q, at: m.at })
        for (const n of (b.notices as { at: string; title: string }[] | undefined) ?? []) d.notices.unshift({ at: n.at, title: n.title })
        return
      }
      case 'device.answer': { const q = this.device(env.to).questions.get(String(b.question ?? '')); if (q && !q.answer) q.answer = { ok: b.ok === true, at: m.at }; return }
      case 'chain.deal': return this.chainDeal(m, b)
      case 'chain.block': return this.block(b as unknown as ChainBlock)
      case 'indexer.search': case 'indexer.results': case 'node.quote.request': case 'node.quote': case 'accord.error': this.trailStep(m); return
      case 'agreement.propose': return this.propose(m, e)
      case 'agreement.accept': {
        const o = env.reply_to ? this.order(env.reply_to) : undefined
        const id = String(obj(b.acceptance).offer ?? '')
        if (o) { if (id && !o.id) { o.id = id; this.orderAlias.set(id, o.offerId) } this.attach(o, m); this.step(o, m, 'signed', this.name(env.from) + ' signed the order', env.from) }
        return
      }
      case 'agreement.complete': { const o = this.order(String(obj(obj(b.agreement).offer).id ?? '')); if (o) this.attach(o, m); return }
      case 'agreement.stored': { const o = this.order(String(b.id ?? '')); if (o) this.attach(o, m); return }
      case 'ledger.escrow.open': { const o = this.order(String(obj(obj(b.agreement).offer).id ?? '')); if (o) { this.orderAlias.set(env.id, o.offerId); this.attach(o, m) } return }
      case 'ledger.escrow': {
        const o = (env.reply_to ? this.order(env.reply_to) : undefined) ?? this.order(String(b.id ?? ''))
        if (o) { this.attach(o, m); this.escrow(o, b as unknown as EscrowState); if (env.reply_to && this.order(env.reply_to)) this.step(o, m, 'paid', 'Paid ' + fmt(amt({ amount: b.locked }), String(b.currency)) + ' into escrow — held by the network until delivery', env.to) }
        return
      }
      case 'ledger.update': { const es = obj(b.escrow); const o = this.order(String(es.id ?? '')); if (o) { this.attach(o, m); this.escrow(o, es as unknown as EscrowState) } return }
      case 'ledger.fact': { const o = this.order(String(obj(b.fact).agreement ?? '')); if (o) this.attach(o, m); return }
      case 'ledger.escrow.deposit': { const o = this.order(String(b.agreement ?? '')); if (o) this.attach(o, m); return }
      case 'arbiter.dispute': {
        const o = this.order(String(b.agreement ?? ''))
        if (o) { this.attach(o, m); o.dispute ??= { statement: String(b.statement ?? ''), at: m.at, by: env.from } }
        return
      }
      case 'arbiter.case': { const o = this.order(String(b.agreement ?? '')); if (o) this.attach(o, m); return }
      case 'indexer.review': { const r = obj(obj(b.record).body); const o = this.order(String(r.agreement ?? '')); if (o) this.attach(o, m); return }
    }
  }

  private propose(m: Msg, e: ObservedEvent) {
    const offer = obj(obj(m.env.body).offer), id = String(offer.id ?? '')
    if (!id) return
    let o = this.orders.get(id)
    if (!o) {
      const t = obj(offer.terms), d = obj(t.delivery), pay = obj(t.payment)
      // on the Accord network the goods and prices in the offer are sealed for the parties; they are in the open in the shop's and the carrier's quotes
      const quotes = (offer.quotes as Body[] | undefined) ?? []
      const qt = (role: string) => obj(quotes.find(q => q.issuer === obj(offer.roles)[role])?.terms)
      const st = Array.isArray(t.items) ? t : qt('seller')
      const dprice = amt(d.price) ?? amt(qt('carrier').price)
      const items = itemsOf(st.items)
      const arb = obj(offer.roles).arbiter
      const aq = ((t.arbiter_quotes as Body[] | undefined) ?? []).find(q => q.issuer === arb)
      const sq = ((offer.quotes as Body[] | undefined) ?? []).find(q => q.issuer === obj(offer.roles).seller)
      const pc = obj(obj(sq?.terms).parcel)
      o = { key: id, id: null, offerId: id, createdAt: m.at, updatedAt: m.at, sphere: String(offer.profile ?? '').split('/')[0]!, terms: t, proposeSeq: m.seq, ...(titled(offer) ? { title: titled(offer)! } : {}), roles: obj(offer.roles) as Record<string, Did>, items,
        from: d.from ? { code: String(obj(d.from).code ?? ''), name: String(obj(d.from).name ?? '') } : null,
        delivery: d.price ? { price: dprice ?? 0, eta_hours: Number(d.eta_hours ?? 0), service: String(d.service ?? '') } : null,
        goods: amt(t.goods_max_total) ?? amt(st.goods_max_total) ?? 0, total: amt(t.total_max) ?? ((amt(st.goods_max_total) ?? 0) + (dprice ?? 0)), currency: String(pay.currency ?? obj(t.total_max).currency ?? this.currency()),
        arbiterFee: aq ? amt(obj(aq.terms).fee) : null,
        plan: ((pay.payouts as Body[] | undefined) ?? []).map(p => ({ to: String(p.to), from_deposit: typeof p.from_deposit === 'string' ? p.from_deposit : null })),
        parcel: typeof pc.weight_g === 'number' ? { weight_g: pc.weight_g, max_side_mm: Number(pc.max_side_mm ?? 0), fragile: !!pc.fragile, storage: String(pc.storage ?? 'ambient') } : null,
        escrow: null, status: 'agreed', dispute: null, ruling: null, reviews: [], msgs: [], offerSeq: {}, trail: null }
      this.orders.set(id, o)
      this.orderList.unshift(o)
      // the buyer's shopping trail that led to this order
      const trails = this.trails.get(m.env.from)
      const tr = trails?.[trails.length - 1]
      if (tr && !tr.order) { tr.order = id; o.trail = tr }
      // the goods and prices are sealed for the parties — the screen asks "god mode" to open them with a party's key
      if (!items.length && isSealed(t.goods)) this.onSealed?.(id, m.seq)
      if (o.trail) o.trail.steps.push({ at: m.at, kind: 'propose', text: 'Sent the order to ' + Object.entries(o.roles).filter(([r]) => r !== 'buyer').map(([r, did]) => this.name(did) + ' (' + roleWord(r) + ')').join(', '), who: null, msg: m.key })
    }
    this.orderAlias.set(m.env.id, id)
    if (e.dir === 'in') o.offerSeq[e.seen_by] = e.seq
    this.attach(o, m)
  }

  /**
   * A deal event on the Accord network as a participant saw it: lock, lines, facts, closing. Amounts on the network are hidden —
   * the deal state holds only what everyone can see (who locked, the facts, the outcome).
   */
  private chainDeal(m: Msg, b: Body) {
    const ln = obj(b.line), op = obj(ln.opening)
    if (typeof op.cap === 'number') {
      const key = String(b.escrow) + ':' + ln.index, l = this.chainDeals.get(String(b.escrow))?.lines.find(x => x.index === ln.index)
      this.sums.set(key, { cap: op.cap, currency: String(op.currency) })
      if (l) { l.amount = op.cap; l.currency = String(op.currency) }
      if (this.sums.size > 9000) for (const k of [...this.sums.keys()].slice(0, 3000)) this.sums.delete(k)
    }
    const o = this.order(String(b.escrow ?? ''))
    if (!o) return
    this.attach(o, m)
    const es: EscrowState = o.escrow ?? { id: String(b.escrow), state: 'locked', currency: o.currency, locked: o.total, refunded: 0, payouts: [], deposits: [], facts: [], closure: null }
    const ch = obj(b.change)
    if (b.kind === 'opened' && !o.escrow) this.step(o, m, 'paid', 'Paid into escrow — held by the network until delivery', m.env.to)
    if (b.kind === 'fact') {
      const f = obj(ch.fact)
      if (typeof f.event === 'string' && !es.facts.some(x => x.event === f.event && x.role === f.role))
        es.facts.push({ event: f.event, role: String(f.role ?? ''), party: String(f.party ?? '') as Did, received_at: m.at, data: f.data ?? null })
    }
    if (b.kind === 'closed') { const c = obj(ch.closure); es.closure = c; es.state = c.refunded === true ? 'refunded' : 'settled' }
    this.escrow(o, { ...es, facts: [...es.facts] })
  }

  /** The deals put together from the blocks alone: the same way a stranger could. */
  private block(b: ChainBlock) {
    this.blocks.push(b)
    if (this.blocks.length > 3000) this.blocks.splice(0, 1000)
    for (const tx of b.txs) {
      if (!tx.ok) continue
      const id = String(tx.body.escrow ?? obj(tx.body.fact).agreement ?? '')
      if (tx.body.plan && tx.body.keys && !this.chainDeals.has(id))
        this.chainDeals.set(id, { id, at: b.time, height: b.height, keys: tx.body.keys as Record<string, Did>, plan: obj(tx.body.plan), lines: [], facts: [], txs: [], closed: null, who: {} })
      const d = this.chainDeals.get(id)
      if (!d) continue
      d.txs.push({ height: b.height, tx })
      const role = Object.keys(d.keys).find(r => d.keys[r] === tx.from)
      const f = tx.body.fact ? obj(tx.body.fact) : null
      if (tx.seen.who) d.who[role ?? String(f?.role ?? 'arbiter')] = tx.seen.who
      if (f) d.facts.push({ event: String(f.event), role: String(f.role), at: b.time, height: b.height, tx: tx.id, data: obj(f.data) })
    }
    for (const e of b.deals) {
      const d = this.chainDeals.get(e.escrow)
      if (!d) continue
      for (const l of e.lines ?? []) if (!d.lines.some(x => x.index === l.index)) {
        const known = this.sums.get(e.escrow + ':' + l.index)
        d.lines.push({ index: l.index, payout: l.payout, funder: l.funder, state: 'locked', currency: known?.currency ?? this.currency(), ...(known ? { amount: known.cap } : {}) })
      }
      const line = d.lines.find(l => l.index === e.line)
      if (line && (e.kind === 'released' || e.kind === 'refundable')) line.state = e.kind
      if (line && e.kind === 'moved') line.state = 'moved'
      if (line && e.kind === 'claimed') {
        const t = b.txs.find(x => x.type === 'shield.escrow.claim' && x.body.escrow === e.escrow && x.body.line === e.line)
        line.state = obj(t?.body.inputs).mode === 1 ? 'returned' : 'paid'
        if (t?.seen.paid !== undefined) { line.paid = t.seen.paid; line.rest = t.seen.rest ?? 0 }
      }
      if (e.kind === 'closed' && !d.closed) d.closed = { at: b.time, height: b.height, closure: obj(e.closure) }
    }
    if (this.chainDeals.size > 900) for (const k of [...this.chainDeals.keys()].slice(0, 300)) this.chainDeals.delete(k)
  }
  /** The deal on the network of this order, and the other way round. */
  chainOf(o: Order | undefined): ChainDeal | undefined { return o?.id ? this.chainDeals.get(o.id) : undefined }

  private step(o: Order, m: Msg, kind: Step['kind'], text: string, who: Did | null) {
    if (!o.trail || o.trail.steps.some(s => s.msg === m.key)) return
    o.trail.steps.push({ at: m.at, kind, text, who, msg: m.key })
  }

  private escrow(o: Order, es: EscrowState) {
    if (!es || !es.id) return
    o.escrow = es
    const facts = new Set((es.facts ?? []).map(f => f.event))
    let s: Status = 'paid'
    if (es.state === 'refunded') s = 'refunded'
    else if (es.state === 'settled') s = facts.has('ruling') ? 'resolved' : facts.has('settlement') ? 'settled' : 'completed'
    else if (facts.has('disputed')) s = 'disputed'
    else if (facts.has('delivered')) s = 'delivered'
    else if (facts.has('handed_over')) s = 'shipped'
    if (STATUS_ORDER.indexOf(s) >= STATUS_ORDER.indexOf(o.status) || s === 'disputed') o.status = s
    const r = (es.facts ?? []).find(f => f.event === 'ruling')
    if (r && !o.ruling) o.ruling = { at: r.received_at, data: obj(r.data) }
    const d = (es.facts ?? []).find(f => f.event === 'disputed')
    if (d && !o.dispute) o.dispute = { statement: String(obj(d.data).reason ?? 'Dispute'), at: d.received_at, by: d.party }
  }

  // ---------- the buyer's shopping trail: search → quotes → order ----------
  private trailStep(m: Msg) {
    const env = m.env, b = obj(env.body)
    const buyerOf = (did: Did) => this.role(did) === 'buyer' || this.role(did) === 'device'
    if (env.type === 'indexer.search' && buyerOf(env.from)) {
      const list = this.trails.get(env.from) ?? []
      this.trails.set(env.from, list)
      if (b.type === 'commerce.listing') {
        const tr: Trail = { key: env.id, buyer: env.from, startedAt: m.at, need: describeQuery(b), steps: [], order: null }
        list.push(tr)
        tr.steps.push({ at: m.at, kind: 'search', text: 'Searched ' + this.name(env.to) + ' for ' + tr.need, who: env.to, msg: m.key })
      } else {
        const tr = list[list.length - 1]
        if (tr && !tr.order) tr.steps.push({ at: m.at, kind: 'search', text: 'Looked for delivery that can carry ' + describeCarrierQuery(b), who: env.to, msg: m.key })
      }
      return
    }
    const buyer = buyerOf(env.to) ? env.to : buyerOf(env.from) ? env.from : null
    if (!buyer) return
    const list = this.trails.get(buyer)
    const tr = list?.[list.length - 1]
    if (!tr || tr.order) return
    const who = buyer === env.to ? env.from : env.to
    if (env.type === 'indexer.results') {
      const r = obj(b.response)
      tr.steps.push({ at: m.at, kind: 'results', text: String(r.total ?? (r.items as unknown[] | undefined)?.length ?? 0) + ' offers found', who, msg: m.key })
    } else if (env.type === 'node.quote.request') {
      const role = this.role(who)
      if (role === 'shop') tr.steps.push({ at: m.at, kind: 'ask', text: 'Asked ' + this.name(who) + ' for a price and stock', who, msg: m.key })
    } else if (env.type === 'node.quote') {
      const t = obj(obj(b.quote).terms), role = this.role(who), cur = this.currency()
      if (role === 'shop') {
        const it = ((t.items as Body[] | undefined) ?? [])[0]
        tr.steps.push({ at: m.at, kind: 'quote', text: this.name(who) + ': ' + String(it?.title ?? 'item') + ' — ' + fmt(amt(t.goods_max_total), cur) + (t.ship_from ? ', ships from ' + String(obj(t.ship_from).name ?? '') : ''), who, msg: m.key })
      } else if (role === 'carrier') tr.steps.push({ at: m.at, kind: 'quote', text: this.name(who) + ': delivery ' + fmt(amt(t.price), cur) + ', about ' + String(t.eta_hours) + ' h', who, msg: m.key })
      else if (role === 'arbiter') tr.steps.push({ at: m.at, kind: 'quote', text: this.name(who) + ': would judge a dispute for ' + fmt(amt(t.fee), cur), who, msg: m.key })
      else if (role === 'insurer') tr.steps.push({ at: m.at, kind: 'quote', text: this.name(who) + ': cargo insurance ' + fmt(amt(t.premium), cur), who, msg: m.key })
    } else if (env.type === 'accord.error' && buyer === env.to) {
      tr.steps.push({ at: m.at, kind: 'declined', text: this.name(who) + ' declined: ' + errorText(String(b.code ?? '')), who, msg: m.key })
    }
  }
}

/** The shares of the companies of the demo world: an amount of them is a number of shares, not money. */
const COMPANY: Record<string, string> = { TH0000AAA018: 'Andaman Ports', TH0000BBB020: 'Bay Energy' }
export const fmt = (amount: number | null | undefined, currency = 'THB') => {
  if (typeof amount !== 'number') return '—'
  if (/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(currency)) return `${amount.toLocaleString('en-US')} ${amount === 1 ? 'share' : 'shares'} of ${COMPANY[currency] ?? currency}`
  const v = amount / 100
  const s = v.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })
  return currency === 'THB' ? '฿' + s : currency === 'EUR' ? '€' + s : currency + ' ' + s
}

export function roleWord(role: string) {
  return ({ seller: 'shop', carrier: 'delivery', arbiter: 'arbiter', insurer: 'insurer', buyer: 'buyer' } as Record<string, string>)[role] ?? role
}

export function errorText(code: string) {
  return ({ cannot_carry: "can't carry this parcel", out_of_zone: 'outside delivery area', out_of_stock: 'out of stock', bad_request: 'request not accepted' } as Record<string, string>)[code] ?? code.replaceAll('_', ' ')
}

const CATEGORY: Record<string, string> = {
  'food.dairy': 'dairy', 'food.drinks': 'drinks', 'food.snacks': 'snacks', 'food.bakery': 'bread', 'food.produce': 'fruit & vegetables', 'food.meat': 'meat', 'food.seafood': 'seafood',
  'food.grocery': 'pantry staples', 'food.frozen': 'frozen food', 'food.eggs': 'eggs', 'food.sweets': 'sweets',
  'apparel.tshirts': 'T-shirts', 'apparel.shorts': 'shorts', 'apparel.hoodies': 'hoodies', 'apparel.outerwear': 'jackets', 'apparel.sportswear': 'sportswear', 'apparel.shoes': 'shoes',
  'electronics.phones': 'smartphones', 'electronics.laptops': 'laptops', 'electronics.tablets': 'tablets', 'electronics.audio': 'headphones & speakers', 'electronics.accessories': 'accessories',
  'electronics.kitchen': 'kitchen appliances', 'electronics.climate': 'fans & air purifiers', 'electronics.cleaning': 'vacuum cleaners', 'electronics.appliances': 'large appliances',
  'home.furniture': 'furniture', 'home.textile': 'bedding', 'home.lighting': 'lamps', 'paint.interior': 'paint', 'lighting.bulbs': 'light bulbs', 'tools.power': 'power tools', 'garden.hoses': 'garden hoses', 'fasteners.screws': 'screws & nails',
}
export const categoryWord = (c: string) => CATEGORY[c] ?? c.split('.').pop() ?? c

export function describeQuery(b: Body): string {
  const parts: string[] = []
  for (const f of (b.filters as Body[] | undefined) ?? []) {
    const path = String(f.path)
    if (path === 'category') parts.unshift(categoryWord(String(f.value)))
    else if (path.endsWith('attributes.size')) parts.push('size ' + String(f.value))
    else if (path.endsWith('size_eu')) parts.push('EU size ' + String(f.min ?? f.value))
    else if (f.op === 'none') parts.push('without ' + ((f.values as string[] | undefined) ?? []).join(' and '))
    else if (path.endsWith('weight_g')) parts.push('over ' + Number(f.min) / 1000 + ' kg')
    else if (path.endsWith('volume_l')) parts.push('at least ' + String(f.min) + ' L')
  }
  return parts.join(', ') || 'products'
}
function describeCarrierQuery(b: Body): string {
  const parts: string[] = []
  for (const f of (b.filters as Body[] | undefined) ?? []) {
    if (f.path === 'max_weight_g') parts.push(Number(f.min) / 1000 + ' kg')
    if (f.path === 'fragile') parts.push('fragile')
    if (f.path === 'storage') parts.push(String(f.value))
  }
  return parts.join(', ') || 'the parcel'
}

/** The subject of a deal from the open part of its offer; the prices in it are sealed. */
function titled(offer: Body): string | undefined {
  const t = obj(offer.terms), q = ((offer.quotes as Body[] | undefined) ?? []).map(x => obj(x.terms)), list = (v: unknown) => (Array.isArray(v) ? v : []) as Body[]
  const plain = (s: unknown) => { const x = String(s ?? '').replaceAll('-', ' '); return x ? x[0]!.toUpperCase() + x.slice(1) : x }
  switch (String(offer.profile ?? '').split('/')[0]) {
    case 'taxi': return `A ride of ${(Number(obj(t.route).distance_m) / 1000).toFixed(1)} km`
    case 'food': return q.flatMap(x => list(x.items)).map(i => plain(i.code) + (Number(i.qty) > 1 ? ' × ' + i.qty : '')).join(', ')
    case 'appointment': return q[0] ? list(q[0].services).map(plain).join(' and ') + ' with ' + String(q[0].master) : undefined
    case 'rental': { const u = obj(q[0]?.unit), m = list(u.disclosures).find(d => d.name === 'model')?.value; return `${String(m ?? t.plate)} for ${String(t.days)} ${Number(t.days) === 1 ? 'day' : 'days'}` }
    case 'tickets': { const n = list(t.seats).length; return `${String(obj(q[0]?.session).title ?? 'Tickets')}, ${n} ${n === 1 ? 'ticket' : 'tickets'}` }
    case 'stay': { const h = q[0] ?? {}; return `${String(h.room_type ?? 'A room')}, ${String(h.nights)} ${Number(h.nights) === 1 ? 'night' : 'nights'}` }
    case 'clinic': return String(obj(q[0]?.service).title ?? '') || undefined
    case 'board': return String(obj(q[0]?.what ?? t.what).title ?? '') || undefined
    case 'bond': return 'Deposit for a listing'
    case 'lease': return t.month === undefined ? String(q[0]?.unit ?? t.unit ?? '') || undefined : `Rent, month ${Number(t.month) + 1}`
    case 'telecom': return t.period === undefined ? String(obj(q[0]?.plan).code ?? '') || undefined : `Mobile, month ${Number(t.period) + 1}`
    case 'gov': return String(obj(q[0]).title ?? '') || undefined
    case 'tours': return String(obj(q[0]?.trip).title ?? '') || undefined
    case 'fund': return String(obj(q[0]?.campaign).title ?? '') || undefined
    case 'property': return String(q.find(x => x.description)?.description ?? '') || undefined
    case 'credit': return `A loan of ฿${(Number(obj(q[0]?.principal).amount) / 100).toLocaleString('en-US')}`
    case 'insurance': return q[0]?.what === 'payout' ? 'An insurance payment' : `Insurance: ${String(q[0]?.object ?? 'a policy')}`
    case 'savings': return `A deposit of ฿${(Number(obj(q[0]?.principal).amount) / 100).toLocaleString('en-US')}`
    case 'care': { const n = list(q[0]?.days).length; return `A nursery, ${n} ${n === 1 ? 'day' : 'days'}` }
    case 'exchange': return `${fmt(Number(obj(q[0]?.give).amount), String(obj(q[0]?.give).currency))} to ${obj(q[0]?.get).currency === 'THB' ? 'baht' : String(obj(q[0]?.get).currency)}`
    case 'stocks': return `Shares of ${COMPANY[String(q[0]?.asset)] ?? String(q[0]?.asset ?? 'a company')}, a sealed order`
    case 'payroll': return t.period === undefined ? `Work: ${String(q[0]?.position ?? '')}` : `The salary for month ${Number(t.period) + 1}`
    case 'benefits': return String(obj(q[0]?.program).title ?? '') || undefined
    case 'supply': return String(obj(t.about).title ?? obj(q[0]?.about).title ?? t.title ?? '') || (t.batch === undefined ? 'A supply contract' : `A batch, number ${Number(t.batch) + 1}`)
    case 'auction': return 'A sealed bid'
    case 'hire': return String(obj(q[0]?.vacancy).title ?? q[0]?.title ?? q[0]?.position ?? '') || undefined
    case 'works': return list(q[0]?.stages).map(x => String(x.title)).join(', ') || undefined
    case 'transit': return 'A day in the city'
    case 'media': return String(obj(q[0]?.what).title ?? '') || undefined
    case 'utility': return t.period === undefined ? 'Electricity: the contract' : `Electricity, month ${Number(t.period) + 1}`
    case 'parcel': return `A parcel of ${Number(obj(t.parcel).weight_g) / 1000} kg`
    case 'travel': { const p = obj(q[0]?.plan), name = (k: string) => { const code = String(obj(obj(p[k]).call).station); return String(list(obj(obj(q[0]?.stations)[code]).disclosures).find(x => x.name === 'legal_name')?.value ?? code) }; return `${name('departure')} → ${name('arrival')}` }
    default: return undefined
  }
}
