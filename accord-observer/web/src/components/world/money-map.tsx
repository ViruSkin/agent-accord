// Where the money goes: who has put it in, what is locked in the network, who has received it or got it back.
import type { ChainDeal, MoneyLine, Order, WorldStore } from '#/lib/store'
import { fmt } from '#/lib/store'
import { payee, purpose, role } from '#/lib/words'
import { cn } from '#/lib/utils'
import { didOf, Lock, nameThrough, type Lens } from './lens'

const ROW = 66
const STATE: Record<MoneyLine['state'], [string, string]> = {
  locked: ['waiting', 'bg-amber-100 text-amber-800'], released: ['may be taken', 'bg-sky-100 text-sky-800'], refundable: ['may go back', 'bg-slate-200 text-slate-700'],
  moved: ['spent', 'bg-emerald-100 text-emerald-800'], paid: ['paid', 'bg-emerald-100 text-emerald-800'], returned: ['returned', 'bg-slate-200 text-slate-700'],
}
const COLOR: Record<MoneyLine['state'], string> = { locked: '#f59e0b', released: '#0ea5e9', refundable: '#94a3b8', paid: '#10b981', moved: '#10b981', returned: '#94a3b8' }

export function MoneyMap({ store, o, d, lens }: { store: WorldStore; o: Order | undefined; d: ChainDeal; lens: Lens }) {
  const funders = [...new Set(d.lines.map(l => l.funder))]
  const lines = d.lines.filter(l => l.amount !== 0).sort((a, b) => Number(b.funder === d.plan.payer) - Number(a.funder === d.plan.payer) || a.index - b.index)
  const h = Math.max(funders.length, lines.length, 2) * ROW
  const mine = lens === 'all' || lens === 'stranger' ? null : didOf(o, d, lens)
  const sees = (l: MoneyLine) => lens === 'all' || (!!mine && (didOf(o, d, l.funder) === mine || didOf(o, d, payee(d, l)) === mine))
  const y = (i: number, n: number) => (h - n * ROW) / 2 + i * ROW + ROW / 2
  const sum = (v: number | undefined, l: MoneyLine) => (v === undefined ? <span className="text-xs text-slate-400">—</span> : fmt(v, l.currency))
  const open = d.lines.filter(l => l.state === 'locked' || l.state === 'released' || l.state === 'refundable').length
  const card = 'flex w-full flex-col justify-center rounded-xl border bg-white px-3 shadow-sm', box = 'absolute ' + card
  const from = (r: string) => {
    const own = d.lines.filter(l => l.funder === r), all = own.every(sees) && own.every(l => l.amount !== undefined)
    return <>
      <div className="truncate text-sm font-semibold">{role(r).icon} {nameThrough(store, lens, o, d, r)}</div>
      <div className="truncate text-xs text-slate-500">{r === d.plan.payer ? 'pays ' : 'deposits '}{all ? <b className="text-slate-800">{fmt(own.reduce((s, l) => s + l.amount!, 0), own[0]!.currency)}</b> : <Lock />}</div>
    </>
  }
  const into = (x: MoneyLine) => {
    // the receiver has claimed nothing out of it: for the sides the money has simply come back
    const l: MoneyLine = x.state === 'paid' && x.paid === 0 && sees(x) ? { ...x, state: 'returned' } : x
    const to = l.state === 'returned' || l.state === 'refundable' ? l.funder : payee(d, l)
    return <>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-semibold">{role(to).icon} {nameThrough(store, lens, o, d, to)}</span>
        <span className="shrink-0 text-sm font-semibold tabular-nums">{sees(l) ? sum(l.state === 'paid' ? l.paid ?? l.amount : l.amount, l) : <Lock>sum</Lock>}</span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs text-slate-500">{purpose(d, l)}{sees(l) && l.state === 'paid' && l.rest ? `, ${fmt(l.rest, l.currency)} went back` : ''}</span>
        <span className={cn('shrink-0 rounded px-1.5 text-[11px] font-medium', STATE[l.state][1])}>{STATE[l.state][0]}</span>
      </div>
    </>
  }
  const down = <svg viewBox="0 0 10 28" className="mx-auto h-7 w-2.5" aria-hidden><path d="M5 0 V28" stroke="#6366f1" strokeWidth="2.5" className={open ? 'flow' : ''} /></svg>
  return (<>
    <div className="md:hidden">
      <div className="grid gap-2">{funders.map(r => <div key={r} className={cn(card, 'h-14')}>{from(r)}</div>)}</div>
      {down}
      <div className={cn('rounded-2xl px-3 py-2.5 text-center text-sm font-semibold text-white', open ? 'bg-indigo-600' : 'bg-emerald-600')}>{open ? '🔐 Locked in the network' : '🔓 All paid out'}</div>
      {down}
      <div className="grid gap-2">{lines.map(l => <div key={l.index} className={cn(card, 'h-14')}>{into(l)}</div>)}</div>
    </div>
    <div className="hidden md:grid md:grid-cols-[minmax(0,1fr)_90px_120px_90px_minmax(0,1.5fr)]" style={{ height: h }}>
      <div className="relative">{funders.map((r, i) => <div key={r} className={box} style={{ top: y(i, funders.length) - 28, height: 56 }}>{from(r)}</div>)}</div>
      <svg viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" className="size-full" aria-hidden>
        {funders.map((r, i) => <path key={r} d={`M0 ${y(i, funders.length)} C60 ${y(i, funders.length)} 40 ${h / 2} 100 ${h / 2}`} fill="none" stroke={r === d.plan.payer ? '#6366f1' : '#a5b4fc'} strokeWidth="2.5" vectorEffect="non-scaling-stroke" className={open ? 'flow' : ''} />)}
      </svg>
      <div className="flex items-center"><div className={cn('flex w-full flex-col items-center rounded-2xl px-1 py-4 text-center text-white shadow-lg', open ? 'bg-gradient-to-b from-indigo-500 to-indigo-700 shadow-indigo-200' : 'bg-gradient-to-b from-emerald-500 to-emerald-700 shadow-emerald-200')}>
        <span className="text-2xl">{open ? '🔐' : '🔓'}</span><span className="mt-1 text-xs font-semibold leading-tight">{open ? 'Locked in the network' : 'All paid out'}</span><span className="mt-1 hidden text-[10px] leading-tight opacity-80 md:block">{open ? 'nobody can touch it' : 'nothing is left inside'}</span>
      </div></div>
      <svg viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" className="size-full" aria-hidden>
        {lines.map((l, i) => <path key={l.index} d={`M0 ${h / 2} C60 ${h / 2} 40 ${y(i, lines.length)} 100 ${y(i, lines.length)}`} fill="none" stroke={COLOR[l.state]} strokeWidth="2.5" vectorEffect="non-scaling-stroke" className={l.state === 'locked' ? 'opacity-40' : l.state === 'released' || l.state === 'refundable' ? 'flow' : ''} strokeDasharray={l.state === 'locked' ? '3 5' : undefined} />)}
      </svg>
      <div className="relative">{lines.map((l, i) => <div key={l.index} className={box} style={{ top: y(i, lines.length) - 28, height: 56 }}>{into(l)}</div>)}</div>
    </div>
  </>)
}
