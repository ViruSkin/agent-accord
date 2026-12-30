// The blockchain for people: blocks as a chain, an operation in plain words, what a stranger sees in it and what is hidden.
import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { ChainBlock, ChainTx, WorldStore } from '#/lib/store'
import { fmt } from '#/lib/store'
import { explain, purpose } from '#/lib/words'
import { cn } from '#/lib/utils'
import { clock } from '../app/bits'
import { Lock } from './lens'

export const hash = (s: string | null | undefined, n = 10) => (s ? s.replace('sha256:', '').slice(0, n) + '…' : '—')
export const at = (ms: number) => clock(new Date(ms).toISOString())
export const dealIdOf = (tx: ChainTx) => String(tx.body.escrow ?? (tx.body.fact as { agreement?: string } | undefined)?.agreement ?? '')

export function BlockStrip({ blocks, sel, pick }: { blocks: ChainBlock[]; sel?: number; pick?: (h: number) => void }) {
  return (
    <div className="flex gap-0 overflow-x-auto pb-2">
      {blocks.map((b, i) => {
        const x = b.txs[0] ? explain(b.txs[0]) : { icon: '⏰', title: 'A deadline has come' }
        const inner = (
          <>
            <span className="flex w-full items-baseline justify-between"><b className="text-sm tabular-nums">#{b.height}</b><span className="text-[10px] text-slate-400">{at(b.time)}</span></span>
            <span className="mt-2 text-xl leading-none">{x.icon}</span>
            <span className="mt-1.5 line-clamp-2 h-8 text-[11px] leading-4 text-slate-600">{x.title}</span>
            <span className="mt-1.5 font-mono text-[10px] text-slate-400">{hash(b.id, 8)}</span>
          </>
        )
        const cls = cn('flex w-32 shrink-0 flex-col items-start rounded-xl border bg-white p-2.5 text-left shadow-sm transition hover:border-indigo-400', sel === b.height && 'border-indigo-500 ring-2 ring-indigo-200', i === 0 && 'animate-in fade-in slide-in-from-left-4 duration-500')
        return (
          <div key={b.height} className="flex shrink-0 items-center">
            {i ? <span className="h-0.5 w-4 bg-indigo-300" /> : null}
            {pick ? <button className={cls} onClick={() => pick(b.height)}>{inner}</button> : <Link className={cls} to="/chain" search={{ block: b.height }}>{inner}</Link>}
          </div>
        )
      })}
    </div>
  )
}

/** What the sides know about an operation and the network does not. */
function secrets(store: WorldStore, tx: ChainTx): [string, string][] {
  const out: [string, string][] = [], d = store.chainDeals.get(dealIdOf(tx)), o = store.order(dealIdOf(tx))
  if (tx.seen.who) out.push(['Who it is', store.name(tx.seen.who)])
  const role = d && Object.keys(d.keys).find(r => d.keys[r] === tx.from)
  if (d && role && (tx.type === 'shield.escrow.open' || tx.type === 'shield.escrow.deposit' || tx.type === 'shield.escrow.spend')) for (const l of d.lines) if (l.funder === role && l.amount !== undefined) { const p = purpose(d, l); out.push([p[0]!.toUpperCase() + p.slice(1), fmt(l.amount, l.currency)]) }
  if (tx.seen.paid !== undefined) out.push([(tx.body.inputs as { mode?: number } | undefined)?.mode === 1 ? 'Came back' : 'Paid', fmt(tx.seen.paid, tx.seen.currency)])
  if (tx.seen.rest) out.push(['Went back to the payer', fmt(tx.seen.rest, tx.seen.currency)])
  if (o?.items.length && tx.body.plan) out.push(['What is bought', o.items.map(i => i.title).join(', ')])
  return out
}

export function TxView({ store, tx, block, insider, linkDeal = true }: { store: WorldStore; tx: ChainTx; block: number; /** undefined — the viewer decides with a button. */ insider?: boolean; linkDeal?: boolean }) {
  const x = explain(tx), id = dealIdOf(tx), [raw, setRaw] = useState(false), [peek, setPeek] = useState(false)
  const show = insider ?? peek, known = secrets(store, tx)
  return (
    <div className="rounded-2xl border bg-white p-4 shadow-sm">
      <div className="flex items-start gap-3"><span className="text-3xl leading-none">{x.icon}</span><div className="min-w-0"><div className="font-semibold">{x.title}</div>
        <div className="text-xs text-slate-500"><Link to="/chain" search={{ block }} className="underline">block #{block}</Link> · {at(tx.at)} · {Math.round(tx.bytes / 1024)} KB, mostly proofs and signatures{tx.ok ? '' : ' · refused: ' + tx.error}</div></div></div>
      <p className="mt-3 text-sm leading-relaxed text-slate-700">{x.plain}</p>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-slate-50 p-3"><div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">👁 Anybody can read</div>
          <dl className="space-y-1.5 text-sm">{[...x.open, ['Signature', 'post-quantum, checked by every node'] as [string, string]].map(([k, v]) => <div key={k}><dt className="text-xs text-slate-500">{k}</dt><dd className="break-words">{v}</dd></div>)}</dl></div>
        <div className="rounded-xl bg-indigo-50/70 p-3"><div className="mb-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-indigo-700"><span>🔒 Hidden</span>
          {insider === undefined && known.length ? <button onClick={() => setPeek(p => !p)} className="rounded-md bg-indigo-600 px-2 py-0.5 text-[11px] normal-case text-white">{peek ? 'Close' : 'Open for me'}</button> : null}</div>
          {show && known.length ? <dl className="space-y-1.5 text-sm">{known.map(([k, v], i) => <div key={i}><dt className="text-xs text-indigo-700/70">{k}</dt><dd className="font-semibold text-indigo-950">{v}</dd></div>)}<div className="pt-1 text-[11px] leading-snug text-indigo-700/70">In real life only the sides of the deal know this. The network never learns it.</div></dl>
            : x.hidden.length ? <dl className="space-y-1.5 text-sm">{x.hidden.map(([k, v]) => <div key={k}><dt className="flex items-center gap-1.5">{k} <Lock>•••</Lock></dt><dd className="text-xs text-slate-500">{v}</dd></div>)}</dl> : <div className="text-sm text-slate-600">Nothing: this operation is public on purpose.</div>}</div>
      </div>
      <div className="mt-3 flex flex-wrap gap-3 text-sm">
        {linkDeal && store.chainDeals.has(id) ? <Link to="/deal/$id" params={{ id }} className="font-medium text-indigo-600 hover:underline">See the whole deal →</Link> : null}
        <button onClick={() => setRaw(r => !r)} className="text-slate-500 hover:underline">{raw ? 'Hide the record' : 'The record as it is'}</button>
      </div>
      {raw ? <pre className="mt-2 max-h-96 overflow-auto rounded-xl bg-slate-900 p-3 font-mono text-[11px] leading-relaxed text-slate-100">{JSON.stringify({ id: tx.id, type: tx.type, from: tx.from, at: tx.at, body: tx.body }, null, 2)}</pre> : null}
    </div>
  )
}
