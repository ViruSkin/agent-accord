// A deal in a list: what it is, who is in it, how far it has gone.
import { Link } from '@tanstack/react-router'
import type { Order, WorldStore } from '#/lib/store'
import { fmt } from '#/lib/store'
import { factIcon, role, sphere, titleOf } from '#/lib/words'
import { purseOf } from './purse'
import { cn } from '#/lib/utils'
import { clock } from '../app/bits'

/** Where the deal is now, in one word and one colour. */
/** An agreement that moves no money by itself: a work contract, a subscription whose months are paid one by one. */
export const moneyless = (o: Order) => !!o.id && !(o.terms as { payment?: unknown }).payment
export function stage(store: WorldStore, o: Order): [string, string, boolean] {
  const d = store.chainOf(o)
  if (!d && moneyless(o)) return ['signed', 'bg-emerald-100 text-emerald-800', false]
  if (!d) return ['signing', 'bg-slate-100 text-slate-700', true]
  const has = (e: string) => d.facts.some(f => f.event === e)
  if (d.closed) return d.closed.closure.refunded === true ? ['refunded', 'bg-slate-200 text-slate-700', false] : has('ruling') ? ['decided by the arbiter', 'bg-violet-100 text-violet-800', false] : has('settlement') ? ['settled', 'bg-teal-100 text-teal-800', false] : ['done', 'bg-emerald-100 text-emerald-800', false]
  if (has('disputed')) return ['dispute', 'bg-red-100 text-red-800', true]
  const last = d.facts.at(-1)?.event
  return [!last ? 'money is locked' : last === 'handed_over' ? 'on the way' : last === 'delivered' ? 'delivered' : last.replaceAll('_', ' '), 'bg-amber-100 text-amber-800', true]
}

export function DealCard({ store, o }: { store: WorldStore; o: Order }) {
  const d = store.chainOf(o), [text, tone, open] = stage(store, o), sides = Object.entries(o.roles), purse = purseOf(store, o.id)
  return (
    <Link to="/deal/$id" params={{ id: o.id ?? o.offerId }} className="group flex min-w-0 flex-col rounded-2xl border bg-white p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-300 hover:shadow-md">
      <div className="flex items-center justify-between gap-2 text-xs text-slate-500"><span>{sphere(o.sphere).icon} {sphere(o.sphere).name} · {clock(o.createdAt)}</span><span className={cn('flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium', tone)}>{open ? <span className="size-1.5 animate-pulse rounded-full bg-current" /> : null}{text}</span></div>
      <div className="mt-2 line-clamp-2 font-semibold leading-snug group-hover:text-indigo-700">{titleOf(o)}</div>
      <div className="mt-1 truncate text-sm text-slate-600">{sides.map(([r, did]) => role(r).icon + ' ' + store.name(did)).join('  ·  ')}</div>
      {purse ? <div className="mt-1 truncate text-xs font-medium text-pink-700">{purse.icon} paid from the common purse of {purse.name}</div> : null}
      <div className="mt-3 flex items-center justify-between border-t pt-2.5 text-sm">
        <span className="flex gap-1 text-base leading-none">{d ? <><span title="money is locked">🔐</span>{d.facts.slice(0, 6).map(f => <span key={f.tx} title={f.event}>{factIcon(f.event)}</span>)}{d.closed ? <span title="paid out">💸</span> : null}</> : <span className="text-xs text-slate-400">{moneyless(o) ? 'an agreement without a payment' : 'the agents are signing…'}</span>}</span>
        <span className="font-semibold tabular-nums">{o.total ? fmt(o.total, o.currency) : d?.lines.length && d.lines[0]!.amount ? 'up to ' + fmt(d.lines.filter(l => l.funder === d.plan.payer).reduce((s, l) => s + (l.amount ?? 0), 0), o.currency) : ''}</span>
      </div>
    </Link>
  )
}
