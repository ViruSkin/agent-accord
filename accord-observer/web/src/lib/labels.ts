// Human-readable one-liners for protocol messages and records (English, for the demo).
import type { Envelope } from './types'

type Body = Record<string, unknown>
const obj = (x: unknown): Body => (x && typeof x === 'object' ? x as Body : {})
import { describeQuery, errorText, fmt } from './store'
export const money = (amount: unknown, currency: unknown = 'THB') => fmt(typeof amount === 'number' ? amount : null, String(currency))

/** Kind of message for colour and filtering. */
export type Category = 'device' | 'trust' | 'catalog' | 'search' | 'deal' | 'money' | 'dispute' | 'journal' | 'other'

export function category(type: string): Category {
  if (/^(verifier|accreditor)\./.test(type)) return 'trust'
  if (/^indexer\.(search|results)/.test(type)) return 'search'
  if (/^indexer\./.test(type)) return 'catalog'
  if (/^(node\.quote|agreement)/.test(type)) return 'deal'
  if (/^(ledger|chain|issuer)\./.test(type)) return 'money'
  if (/^arbiter\./.test(type)) return 'dispute'
  if (/^device\./.test(type)) return 'device'
  if (/^accord\.log/.test(type)) return 'journal'
  return 'other'
}

export const CATEGORY_COLOR: Record<Category, string> = {
  device: '#db2777', trust: '#7c3aed', catalog: '#0891b2', search: '#2563eb', deal: '#ea580c', money: '#16a34a', dispute: '#dc2626', journal: '#64748b', other: '#94a3b8',
}

export function describe(env: Envelope): string {
  const b = obj(env.body)
  switch (env.type) {
    case 'verifier.apply': return `applies for a passport of ${b.kind === 'organization' ? 'an organization' : 'a ' + (b.kind ?? 'person')}`
    case 'verifier.application': return `passport application: ${b.status}`
    case 'accreditor.apply': return `applies for accreditation as ${b.role ?? 'verifier'}`
    case 'accreditor.application': return `accreditation: ${b.status}`
    case 'indexer.register': return 'registers with the index'
    case 'indexer.receipt': return 'index receipt'
    case 'indexer.search': return b.type === 'commerce.carrier' ? 'search for delivery services' : 'search: ' + describeQuery(b)
    case 'indexer.results': return String(obj(b.response).total ?? '?') + ' results'
    case 'node.quote.request': return b.parcel ? `delivery quote request (${(obj(b.parcel).weight_g as number) / 1000} kg)` : b.coverage ? 'insurance quote request' : b.total ? 'arbitration quote request' : `quote request: ${(b.items as unknown[] | undefined)?.length ?? '?'} item(s)`
    case 'node.quote': { const t = obj(obj(b.quote).terms); return t.goods_max_total ? `quote: goods up to ${money(obj(t.goods_max_total).amount)}` : t.price ? `delivery quote: ${money(obj(t.price).amount)}, ${t.eta_hours} h` : t.fee ? `arbiter fee ${money(obj(t.fee).amount)}` : t.premium ? `insurance premium ${money(obj(t.premium).amount)}` : 'quote' }
    case 'agreement.stored': return 'stores the signed agreement'
    case 'indexer.review': return `publishes a review: ${String(obj(obj(obj(b.record).body)).rating ?? '?')}★`
    case 'indexer.schemas': return 'asks for the index schemas'
    case 'indexer.schema_list': return 'index schemas'
    case 'indexer.watch': return 'asks the index to follow its journal'
    case 'verifier.watch': case 'accreditor.watch': return 'waits for the decision'
    case 'storage.mirror': return 'asks to keep a copy of its catalog'
    case 'storage.mirroring': return 'the copy is kept and stays up to date'
    case 'storage.sealed': return 'leaves closed copies of private records'
    case 'storage.sealed.stored': return 'closed copies are kept'
    case 'audit.disclose': return 'asks for a share of the key under a warrant'
    case 'audit.shares': return 'gives its share for this deal only'
    case 'audit.tagkey': return env.body && obj(env.body).sealed ? 'gives the wallet its key for the copies' : 'a wallet asks for its key for the copies'
    case 'accord.log.get': return 'reads a journal'
    case 'accord.log.records': return `journal records: ${(b.records as unknown[] | undefined)?.length ?? 0}`
    case 'ledger.stake.receipt': return 'stake receipt'
    case 'ledger.stake.resolve': return 'resolves a stake'
    case 'agreement.propose': return `proposes a deal to ${Object.keys(obj(obj(b.offer).roles)).length} parties`
    case 'agreement.accept': return 'accepts and signs'
    case 'agreement.complete': return 'deal concluded — all parties signed'
    case 'ledger.escrow.open': return 'locks payment in escrow'
    case 'ledger.escrow': return `escrow ${b.state}: ${money(b.locked, b.currency)}`
    case 'ledger.fact': { const f = obj(b.fact); return `reports "${f.event}" as ${f.role}` }
    case 'ledger.escrow.deposit': return `deposit ${money(b.amount)}`
    case 'ledger.update': { const c = obj(b.change); return c.kind === 'payout' ? `payout ${money(c.amount)} → ${c.role}` : c.kind === 'fact' ? `fact "${obj(c.fact).event}" recorded` : c.kind === 'closed' ? `deal closed: ${c.state}` : `escrow update: ${c.kind}` }
    case 'ledger.account': { const bal = obj(b.balances); return `balance ${Object.entries(bal).map(([c, a]) => money(a, c)).join(', ') || '0'}` }
    case 'ledger.subscribe': return 'subscribes to its account and deals'
    case 'chain.balance': { const bal = obj(b.balances); return `balance ${Object.entries(bal).map(([c, a]) => money(a, c)).join(', ') || '0'}` }
    case 'issuer.fund': return `asks the bank to fund the wallet: ${money(b.amount, b.currency)}`
    case 'issuer.funded': return 'bank funds the wallet from the account'
    case 'issuer.cashout': return 'cashes out to the bank account'
    case 'issuer.cashed': return `bank credits the account: ${money(b.amount, b.currency)}`
    case 'chain.bank': { const bal = obj(b.balances); return `bank account ${Object.entries(bal).map(([c, a]) => money(a, c)).join(', ') || '0'}` }
    case 'chain.block': return `block ${b.height}: ${(b.txs as unknown[] | undefined)?.length ?? 0} operations`
    case 'chain.deal': { const c = obj(b.change); return b.kind === 'fact' ? `network: fact "${obj(c.fact).event}" recorded` : b.kind === 'closed' ? (obj(c.closure).refunded === true ? 'network: deal refunded' : 'network: deal closed') : `network: deal ${String(b.kind)}` }
    case 'ledger.stake': return `locks a stake of ${money(b.amount)}`
    case 'arbiter.dispute': return `opens a dispute: "${b.statement}"`
    case 'arbiter.case': return `case ${b.status}`
    case 'device.pair': return 'takes the device as their own'
    case 'device.grant': return 'gives the device rules, a power of attorney and an allowance'
    case 'device.watch': return 'listens to the device'
    case 'device.status': { const q = (b.questions as Body[] | undefined)?.[0], n = (b.needs as Body[] | undefined)?.[0], t = (b.notices as Body[] | undefined)?.[0]
      return q ? `asks the owner: ${q.title}` : t ? `tells the owner: ${t.title}` : n ? `order ${n.title ?? n.id}: ${n.state}` : 'has nothing new' }
    case 'device.answer': return `the owner answers: ${b.ok === true ? 'yes' : 'no'}`
    case 'device.problem': return `reports a problem: "${b.reason}"`
    case 'device.hello': return 'the device is online'
    case 'accord.log.subscribe': return 'subscribes to the journal'
    case 'accord.log.push': return `journal: ${(b.records as unknown[] | undefined)?.length ?? 0} new record(s)`
    case 'accord.error': return 'declined: ' + errorText(String(b.code))
    default: return env.type
  }
}

export const ROLE_COLOR: Record<string, string> = {
  shop: '#ea580c', carrier: '#0891b2', buyer: '#2563eb', indexer: '#7c3aed', ledger: '#16a34a',
  arbiter: '#dc2626', insurer: '#ca8a04', accreditor: '#4f46e5', verifier: '#9333ea', issuer: '#059669',
  device: '#db2777', person: '#2563eb', driver: '#0891b2', kitchen: '#ea580c', courier: '#0891b2', salon: '#c026d3', rental: '#65a30d', cinema: '#e11d48', workshop: '#b45309', parking: '#0369a1', hotel: '#0d9488', clinic: '#059669', 'health-insurer': '#ca8a04', post: '#0891b2', transport: '#0369a1', station: '#475569', contractor: '#b45309', media: '#7c3aed', landlord: '#0f766e', operator: '#0284c7', guide: '#0891b2', organizer: '#65a30d', dealer: '#b45309', lender: '#1d4ed8', exchanger: '#0f766e', venue: '#7c3aed', auditor: '#475569', newsroom: '#9f1239', storage: '#0e7490', gateway: '#be185d', employer: '#c2410c', purse: '#db2777', enterprise: '#334155', supplier: '#0369a1', school: '#a16207', pharmacy: '#16a34a', utility: '#ca8a04', office: '#475569', assessor: '#0f766e', nursery: '#db2777',
}
