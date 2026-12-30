// A common purse: the people, their votes and the book of what was put in and spent.
import { Link } from '@tanstack/react-router'
import type { WorldStore } from '#/lib/store'
import { fmt } from '#/lib/store'
import type { ParticipantInfo } from '#/lib/types'
import { cn } from '#/lib/utils'

export interface Purse {
  id: string; name: string; icon: string; description: string; currency: string; balance: number; rules: string[]
  members: { name: string; did: string; put: number; share?: number }[]
  entries: { at: string; by: string; kind: 'put' | 'spent' | 'paid'; title: string; amount: number; deal?: string; outcome?: 'done' | 'returned' }[]
  motions: { title: string; state: string; yes: string; no: string; by: string; votes: { name: string; vote: boolean | null }[] }[]
  asks: { at: string; who: string; title: string; by: string; ok: boolean }[]
}
export const purseFrom = (p: ParticipantInfo): Purse => {
  const x = (p.profile ?? {}) as Partial<Purse> & { kind?: string }
  return { currency: 'THB', balance: 0, rules: [], members: [], entries: [], motions: [], asks: [], description: '', ...x, id: p.id, name: p.name, icon: x.kind === 'family' ? '👨‍👩‍👧' : '🏢' }
}
/** The purse that has paid for this deal. */
export const purseOf = (store: WorldStore, deal: string | null | undefined): Purse | null =>
  deal ? store.registry.participants.filter(p => p.role === 'purse').map(purseFrom).find(p => p.entries.some(e => e.deal === deal)) ?? null : null

export const motionState = (s: string): [string, string] => s === 'adopted' ? ['adopted', 'bg-emerald-100 text-emerald-800'] : s === 'open' ? ['voting now', 'bg-amber-100 text-amber-800'] : [s, 'bg-slate-200 text-slate-700']

export function Votes({ votes, open }: { votes: Purse['motions'][number]['votes']; open: boolean }) {
  return (
    <div className="flex flex-wrap gap-1.5">{votes.map(v => (
      <span key={v.name} className={cn('rounded-full px-2.5 py-1 text-xs font-medium', v.vote === null ? 'bg-slate-100 text-slate-500' : v.vote ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800')}>
        {v.vote === null ? (open ? '⏳ ' : '— ') : v.vote ? '👍 ' : '👎 '}{v.name}
      </span>
    ))}</div>
  )
}

export function PurseCard({ p }: { p: ParticipantInfo }) {
  const x = purseFrom(p), m = x.motions[0], a = x.asks[0], last = x.entries.find(e => e.kind !== 'put')
  return (
    <Link to="/purse/$id" params={{ id: x.id }} className="block min-w-0 rounded-2xl border bg-white p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-300 hover:shadow-md">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0"><div className="truncate font-semibold">{x.icon} {x.name}</div><div className="text-xs text-slate-500">{x.description}</div></div>
        <div className="shrink-0 text-right"><div className="font-semibold tabular-nums">{fmt(x.balance, x.currency)}</div><div className="text-[11px] text-slate-500">in the purse</div></div>
      </div>
      <div className="mt-3 border-t pt-3 text-sm">
        {m ? <><div className="mb-2 flex items-center justify-between gap-2"><span className="truncate">🗳️ {m.title}</span><span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', motionState(m.state)[1])}>{motionState(m.state)[0]}</span></div><Votes votes={m.votes} open={m.state === 'open'} /></>
          : a ? <span>🙋 {a.who} asked for “{a.title}”, {a.by} {a.ok ? 'agreed' : 'refused'}</span>
          : last ? <span>🧾 {last.by}: {last.title}, {fmt(last.amount, x.currency)}</span> : <span className="text-slate-500">Nothing has been spent yet.</span>}
      </div>
    </Link>
  )
}

export function PurseNote({ store, deal }: { store: WorldStore; deal: string | null }) {
  const p = purseOf(store, deal)
  if (!p) return null
  const e = p.entries.find(x => x.deal === deal)!, m = p.motions.find(x => x.title === e.title), a = p.asks.find(x => x.title === e.title && x.who === e.by)
  return (
    <Link to="/purse/$id" params={{ id: p.id }} className="block rounded-2xl border border-pink-200 bg-pink-50 p-4 text-sm transition hover:border-pink-400">
      <div className="font-semibold text-pink-900">{p.icon} Paid from the common purse of {p.name}</div>
      <p className="mt-1 text-pink-950">{e.by} spent {fmt(e.amount, p.currency)} on “{e.title}”. {m ? `The members voted: ${m.yes} for, ${m.no} against.` : a ? `It was above the limit, and ${a.by} ${a.ok ? 'agreed' : 'refused'}.` : 'It was within the rules, nobody had to be asked.'} The other side of the deal sees none of this.</p>
    </Link>
  )
}
