// Human-readable one-liners for protocol messages and records (English, for the demo).
import type { Envelope } from './types'

type Body = Record<string, unknown>
const obj = (x: unknown): Body => (x && typeof x === 'object' ? x as Body : {})
export const money = (amount: unknown, currency: unknown = 'SGD') =>
  typeof amount === 'number' ? `${currency === 'SGD' ? 'S$' : String(currency) + ' '}${(amount / 100).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'

/** Kind of message for colour and filtering. */
export type Category = 'trust' | 'catalog' | 'search' | 'deal' | 'money' | 'dispute' | 'journal' | 'other'

export function category(type: string): Category {
  if (/^(verifier|accreditor)\./.test(type)) return 'trust'
  if (/^indexer\.(search|results)/.test(type)) return 'search'
  if (/^indexer\./.test(type)) return 'catalog'
  if (/^(node\.quote|agreement)/.test(type)) return 'deal'
  if (/^ledger\./.test(type)) return 'money'
  if (/^arbiter\./.test(type)) return 'dispute'
  if (/^aox\.log/.test(type)) return 'journal'
  return 'other'
}

export const CATEGORY_COLOR: Record<Category, string> = {
  trust: '#7c3aed', catalog: '#0891b2', search: '#2563eb', deal: '#ea580c', money: '#16a34a', dispute: '#dc2626', journal: '#64748b', other: '#94a3b8',
}

export function describe(env: Envelope): string {
  const b = obj(env.body)
  switch (env.type) {
    case 'verifier.apply': return `applies for a ${b.kind ?? ''} passport`
    case 'verifier.application': return `passport application: ${b.status}`
    case 'accreditor.apply': return `applies for accreditation as ${b.role ?? 'verifier'}`
    case 'accreditor.application': return `accreditation: ${b.status}`
    case 'indexer.register': return 'registers with the index'
    case 'indexer.receipt': return 'index receipt'
    case 'indexer.search': { const q = obj(b.query); return `search ${q.type ?? ''}${q.text ? ` "${q.text}"` : ''}${Array.isArray(q.filters) ? ` (${q.filters.length} filters)` : ''}` }
    case 'indexer.results': return `${Array.isArray(b.hits) ? b.hits.length : '?'} results`
    case 'node.quote.request': return b.parcel ? `delivery quote request (${(obj(b.parcel).weight_g as number) / 1000} kg)` : b.coverage ? 'insurance quote request' : b.total ? 'arbitration quote request' : `quote request: ${(b.items as unknown[] | undefined)?.length ?? '?'} item(s)`
    case 'node.quote': { const t = obj(obj(b.quote).terms); return t.goods_max_total ? `quote: goods up to ${money(obj(t.goods_max_total).amount)}` : t.price ? `delivery quote: ${money(obj(t.price).amount)}, ${t.eta_hours} h` : t.fee ? `arbiter fee ${money(obj(t.fee).amount)}` : t.premium ? `insurance premium ${money(obj(t.premium).amount)}` : 'quote' }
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
    case 'ledger.stake': return `locks a stake of ${money(b.amount)}`
    case 'arbiter.dispute': return `opens a dispute: "${b.statement}"`
    case 'arbiter.case': return `case ${b.status}`
    case 'aox.log.subscribe': return 'subscribes to the journal'
    case 'aox.log.push': return `journal: ${(b.records as unknown[] | undefined)?.length ?? 0} new record(s)`
    case 'aox.error': return `error: ${String(b.code).replaceAll('_', ' ')}`
    default: return env.type
  }
}

export const ROLE_COLOR: Record<string, string> = {
  shop: '#ea580c', carrier: '#0891b2', buyer: '#2563eb', indexer: '#7c3aed', ledger: '#16a34a',
  arbiter: '#dc2626', insurer: '#ca8a04', accreditor: '#4f46e5', verifier: '#9333ea',
}
