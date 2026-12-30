// Small building blocks for the participant screens: money, statuses, progress, stars.
import { Badge } from '#/components/ui/badge'
import { fmt, type Order, type Status } from '#/lib/store'
import type { ParticipantInfo } from '#/lib/types'
import { cn } from '#/lib/utils'

export const thingIcon = (p: ParticipantInfo) => p.profile?.kind === 'refrigerator' ? '🧊' : p.profile?.kind === 'car' ? '🚗' : '🤖'
export type Side = 'buyer' | 'shop' | 'carrier'

export const Money = ({ v, cur = 'THB', className }: { v: number | null | undefined; cur?: string; className?: string }) =>
  <span className={cn('tabular-nums', className)}>{fmt(v, cur)}</span>

const TEXT: Record<Side, Record<Status, string>> = {
  buyer: { agreed: 'Placing order…', paid: 'Waiting for the shop', shipped: 'On the way', delivered: 'Delivered', completed: 'Completed', disputed: 'Dispute open', resolved: 'Resolved by arbiter', settled: 'Partial refund agreed', refunded: 'Refunded' },
  shop: { agreed: 'Signing…', paid: 'New — hand over to courier', shipped: 'With courier', delivered: 'Delivered — awaiting buyer', completed: 'Paid out', disputed: 'Dispute', resolved: 'Arbiter ruled', settled: 'Settled by agreement', refunded: 'Refunded to buyer' },
  carrier: { agreed: 'Signing…', paid: 'To pick up', shipped: 'Delivering', delivered: 'Delivered', completed: 'Paid', disputed: 'Dispute', resolved: 'Arbiter ruled', settled: 'Settled', refunded: 'Refunded' },
}
const TONE: Record<Status, string> = {
  agreed: 'bg-slate-100 text-slate-700', paid: 'bg-amber-100 text-amber-800', shipped: 'bg-sky-100 text-sky-800', delivered: 'bg-indigo-100 text-indigo-800',
  completed: 'bg-emerald-100 text-emerald-800', disputed: 'bg-red-100 text-red-800', resolved: 'bg-violet-100 text-violet-800', settled: 'bg-teal-100 text-teal-800', refunded: 'bg-slate-200 text-slate-800',
}
export const statusText = (s: Status, side: Side) => TEXT[side][s]
export function StatusBadge({ s, side }: { s: Status; side: Side }) {
  return <Badge variant="outline" className={cn('border-0 font-medium', TONE[s])}>{TEXT[side][s]}</Badge>
}
export const isOpen = (s: Status) => s === 'agreed' || s === 'paid' || s === 'shipped' || s === 'delivered' || s === 'disputed'

/** Progress: ordered → handed to courier → delivered → done (or how it ended). */
export function Progress({ o }: { o: Order }) {
  const facts = new Set((o.escrow?.facts ?? []).map(f => f.event))
  const at = (ev: string) => o.escrow?.facts.find(f => f.event === ev)?.received_at
  const end = o.status === 'refunded' ? 'Refunded' : o.status === 'resolved' ? 'Resolved' : o.status === 'settled' ? 'Settled' : 'Completed'
  const steps = [
    { label: 'Ordered & paid', done: !!o.escrow, at: o.createdAt },
    { label: 'Handed to courier', done: facts.has('handed_over'), at: at('handed_over') },
    { label: !facts.has('delivered') && !isOpen(o.status) ? 'Not delivered' : 'Delivered', done: facts.has('delivered'), at: at('delivered'), bad: !facts.has('delivered') && !isOpen(o.status) },
    { label: end, done: !isOpen(o.status), at: o.escrow?.closure ? String(o.escrow.closure.closed_at ?? '') : undefined },
  ]
  return (
    <ol className="flex items-start gap-0">
      {steps.map((s, i) => (
        <li key={i} className="flex flex-1 flex-col items-center text-center">
          <div className="flex w-full items-center">
            <div className={cn('h-0.5 flex-1', i === 0 ? 'invisible' : steps[i]!.done ? 'bg-emerald-500' : 'bg-muted')} />
            <div className={cn('flex size-6 items-center justify-center rounded-full text-[11px] font-semibold', s.bad ? 'bg-red-500 text-white' : s.done ? 'bg-emerald-500 text-white' : 'bg-muted text-muted-foreground')}>{s.bad ? '!' : s.done ? '✓' : i + 1}</div>
            <div className={cn('h-0.5 flex-1', i === steps.length - 1 ? 'invisible' : steps[i + 1]!.done ? 'bg-emerald-500' : 'bg-muted')} />
          </div>
          <div className="mt-1 text-xs font-medium">{s.label}</div>
          {s.done && s.at ? <div className="text-[11px] text-muted-foreground">{clock(s.at)}</div> : null}
        </li>
      ))}
    </ol>
  )
}

export const clock = (iso: string) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '')
export const Stars = ({ n }: { n: number }) => <span className="text-amber-500" title={n + ' of 5'}>{'★'.repeat(n)}<span className="text-muted">{'★'.repeat(Math.max(0, 5 - n))}</span></span>

/**
 * Paid to a role out of the buyer's payment. Amounts are hidden on the network: a deal that has gone as agreed pays what the order says,
 * after a dispute or a settlement the sum is known only to the sides (undefined).
 */
export const paidTo = (o: Order, role: string): number | undefined => {
  if (o.escrow?.payouts.length) return o.escrow.payouts.reduce((s, p, i) => s + (p.role === role && !o.plan[i]?.from_deposit ? p.paid ?? 0 : 0), 0)
  if (o.status === 'completed') return role === 'seller' ? o.goods : role === 'carrier' ? o.delivery?.price ?? 0 : 0
  return o.status === 'resolved' || o.status === 'settled' ? undefined : 0
}
/** Paid to a role from another party's deposit (e.g. insurer → seller), with the payer role. */
export const compensation = (o: Order, role: string) => (o.escrow?.payouts ?? []).reduce((s, p, i) => s + (p.role === role && o.plan[i]?.from_deposit ? p.paid ?? 0 : 0), 0)
export const depositOf = (o: Order, role: string) => (o.escrow?.deposits ?? []).filter(d => d.role === role).reduce((s, d) => s + d.amount, 0)
export const shortDid = (did: string) => did.slice(did.lastIndexOf(':') + 1).slice(0, 6) + '…' + did.slice(-4)

export function Row({ k, v, strong }: { k: React.ReactNode; v: React.ReactNode; strong?: boolean }) {
  return <div className={cn('flex items-baseline justify-between gap-4 py-0.5', strong && 'font-semibold')}><span className={strong ? '' : 'text-muted-foreground'}>{k}</span><span className="text-right">{v}</span></div>
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{children}</div>
}

/** Item variant in human words, e.g. "EU 42 · white" or "256 GB · black". */
export function variantText(attrs: Record<string, unknown> | undefined): string {
  if (!attrs) return ''
  const p: string[] = []
  if (attrs.size) p.push('size ' + String(attrs.size))
  if (attrs.size_eu) p.push('EU ' + String(attrs.size_eu))
  if (attrs.storage_gb) p.push(String(attrs.storage_gb) + ' GB')
  if (attrs.volume) p.push((Number(attrs.volume) >= 1000 ? Number(attrs.volume) / 1000 + ' L' : String(attrs.volume) + ' ml'))
  if (attrs.net_weight_g) p.push(Number(attrs.net_weight_g) >= 1000 ? Number(attrs.net_weight_g) / 1000 + ' kg' : String(attrs.net_weight_g) + ' g')
  if (attrs.length) p.push(String(attrs.length) + ' m')
  if (attrs.color_temp_k) p.push(String(attrs.color_temp_k) + ' K')
  if (attrs.color) p.push(String(attrs.color))
  return p.join(' · ')
}
