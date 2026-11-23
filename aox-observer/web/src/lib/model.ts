// Pure derivations from the observer stream: messages, deals, balances, journals, point of view.
import type { Did, Envelope, ObservedEvent, ParticipantInfo, Registry, SignedRecord } from './types'

/** Whose eyes we look through: the whole world ("god") or one participant. */
export type View = { kind: 'god' } | { kind: 'participant'; did: Did }

export interface Message {
  key: string; seq: number; at: string; env: Envelope; channel: 'http' | 'ws'
  /** Participants whose code saw this message (sender and/or recipient). */
  seenBy: Did[]
  /** Event seq to ask the hub to reveal sealed parts. */
  revealSeq: number
}

/** Events visible from a point of view: god sees everything, a participant only what its own code saw. */
export function visible(events: ObservedEvent[], view: View): ObservedEvent[] {
  return view.kind === 'god' ? events : events.filter(e => e.seen_by === view.did)
}

/** One entry per envelope: the same message seen by sender and recipient is shown once. */
export function messages(events: ObservedEvent[]): Message[] {
  const byId = new Map<string, Message>()
  const out: Message[] = []
  for (const e of events) {
    if (!e.envelope) continue
    const m = byId.get(e.envelope.id)
    if (m) { if (!m.seenBy.includes(e.seen_by)) m.seenBy.push(e.seen_by); continue }
    const n: Message = { key: e.envelope.id, seq: e.seq, at: e.at, env: e.envelope, channel: e.channel as 'http' | 'ws', seenBy: [e.seen_by], revealSeq: e.seq }
    byId.set(e.envelope.id, n)
    out.push(n)
  }
  return out
}

export function records(events: ObservedEvent[]): (SignedRecord & { seq: number; at: string })[] {
  const seen = new Set<string>()
  const out: (SignedRecord & { seq: number; at: string })[] = []
  for (const e of events) {
    if (e.dir !== 'record' || !e.record) continue
    const k = `${e.record.author}#${e.record.seq}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ ...e.record, seq: e.record.seq, at: e.at })
  }
  return out
}

// ---------- deals ----------

export interface EscrowView {
  id: string; state: string; currency: string; locked: number
  payouts: { role: string; to: Did; cap: number; paid: number | null; cancelled: boolean }[]
  deposits: { role: string; party: Did; amount: number; returned: number | null }[]
  refunded: number
  facts: { event: string; role: string; party: Did; received_at: string; data: unknown }[]
  closure: unknown | null
}
export interface Deal {
  id: string
  roles: Record<string, Did>
  title: string | null
  total: number | null
  currency: string | null
  escrow: EscrowView | null
  timeline: { at: string; what: string }[]
  updatedAt: string
}

type Body = Record<string, unknown>
const obj = (x: unknown): Body => (x && typeof x === 'object' ? x as Body : {})

/**
 * Deals: the ledger is the source of truth (escrow id = agreement id). What was bought comes from
 * the agreement the payer sent when opening the escrow (ledger.escrow.open → reply ledger.escrow).
 */
export function deals(msgs: Message[]): Deal[] {
  const byId = new Map(msgs.map(m => [m.env.id, m]))
  const map = new Map<string, Deal>()
  const get = (id: string, at: string) => {
    let d = map.get(id)
    if (!d) { d = { id, roles: {}, title: null, total: null, currency: null, escrow: null, timeline: [], updatedAt: at }; map.set(id, d) }
    d.updatedAt = at
    return d
  }
  const describe = (d: Deal, offer: Body) => {
    d.roles = (offer.roles as Record<string, Did>) ?? d.roles
    const t = obj(offer.terms)
    const items = (t.items as { title?: string; quantity?: number }[] | undefined) ?? []
    d.title = items.map(i => `${i.title ?? '?'}${i.quantity && i.quantity > 1 ? ` ×${i.quantity}` : ''}`).join(', ') || d.title
    const tm = obj(t.total_max)
    if (typeof tm.amount === 'number') { d.total = tm.amount; d.currency = tm.currency as string }
  }
  for (const m of msgs) {
    const b = obj(m.env.body)
    if (m.env.type !== 'ledger.update' && m.env.type !== 'ledger.escrow') continue
    const esc = obj(m.env.type === 'ledger.update' ? b.escrow : b) as unknown as EscrowView
    if (!esc.id) continue
    const d = get(esc.id, m.at)
    d.escrow = esc
    if (m.env.type === 'ledger.escrow' && m.env.reply_to) {
      const req = byId.get(m.env.reply_to)
      if (req?.env.type === 'ledger.escrow.open') { describe(d, obj(obj(obj(req.env.body).agreement).offer)); d.timeline.push({ at: m.at, what: 'payment locked' }) }
    }
    const ch = obj(b.change)
    if (m.env.type === 'ledger.update' && ch.kind && ch.kind !== 'snapshot' && ch.kind !== 'opened') {
      const what = ch.kind === 'fact' ? `${obj(ch.fact).event} (${obj(ch.fact).role})` : ch.kind === 'payout' ? `paid to ${ch.role}` : ch.kind === 'closed' ? `closed: ${ch.state}` : ch.kind === 'deposit' ? `deposit by ${ch.role}` : String(ch.kind)
      if (!d.timeline.some(x => x.what === what)) d.timeline.push({ at: m.at, what })
    }
  }
  return [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

// ---------- balances ----------

/** Latest known balances per account (from ledger account updates). */
export function balances(msgs: Message[]): Map<Did, Record<string, number>> {
  const out = new Map<Did, Record<string, number>>()
  for (const m of msgs) {
    if (m.env.type !== 'ledger.account') continue
    const b = obj(m.env.body)
    if (typeof b.did === 'string' && b.balances) out.set(b.did, b.balances as Record<string, number>)
  }
  return out
}

// ---------- participants ----------

export function byDid(reg: Registry): Map<Did, ParticipantInfo> { return new Map(reg.participants.map(p => [p.did, p])) }

export function nameOf(reg: Map<Did, ParticipantInfo>, did: Did | null | undefined): string {
  if (!did) return '—'
  return reg.get(did)?.name ?? `${did.slice(8, 16)}…`
}

/** Does the value contain sealed data (encrypted for specific recipients)? */
export function hasSealed(x: unknown): boolean {
  if (!x || typeof x !== 'object') return false
  const o = x as Body
  if (o.alg && Array.isArray(o.recipients) && typeof o.ciphertext === 'string') return true
  return Object.values(o).some(hasSealed)
}
