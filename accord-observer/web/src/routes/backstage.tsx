// Those who run the world: the point of Agent Accord. Shops and buyers are only its users.
import { useEffect } from 'react'
import { createFileRoute, Link, useLocation } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { Shell } from '#/components/app/shell'
import { done, KINDS, ofKind } from '#/lib/backstage'

export const Route = createFileRoute('/backstage')({ component: Backstage })

function Backstage() {
  const { store } = useWorld(), { hash } = useLocation(), ready = store.registry.participants.length > 0
  useEffect(() => { if (hash && ready) document.getElementById(hash)?.scrollIntoView({ block: 'start' }) }, [hash, ready])
  return (
    <Shell wide title="Who makes it work" subtitle="A marketplace does all of this alone: it searches, checks, holds the money and judges. Here every job is done by somebody separate, there may be many of each, and nobody can do more than their part.">
      <div className="space-y-4">{KINDS.map(k => {
        const ps = ofKind(store, k.role)
        return (
          <section key={k.role} id={k.role} className="grid scroll-mt-16 gap-5 rounded-2xl border bg-white p-5 shadow-sm lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
            <div className="min-w-0">
              <h2 className="text-xl font-semibold">{k.icon} {k.name}</h2>
              <p className="mt-2 max-w-prose text-sm leading-relaxed text-slate-700">{k.job}</p>
              <p className="mt-2 max-w-prose text-sm leading-relaxed text-slate-700"><b>What it cannot do.</b> {k.cannot}</p>
              <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-2">{k.counts.map(([l, keys]) => <div key={l}><dd className="text-2xl font-bold tabular-nums">{done(store, ps, keys).toLocaleString('en-US')}</dd><dt className="text-xs text-slate-500">{l}</dt></div>)}</dl>
            </div>
            <div className="min-w-0">
              <h3 className="mb-2 text-sm text-slate-500">{ps.length === 1 ? 'In this world' : `In this world: ${ps.length}`}</h3>
              <ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">{ps.map(p => <li key={p.did}><Link to="/infra/$id" params={{ id: p.id }} className="flex items-baseline justify-between gap-2 rounded-lg border px-3 py-2 text-sm transition hover:border-indigo-300 hover:bg-indigo-50"><span className="min-w-0 truncate font-medium">{p.name}</span><span className="shrink-0 text-xs tabular-nums text-slate-500">{done(store, [p], k.counts[0]![1])}</span></Link></li>)}</ul>
            </div>
          </section>
        )
      })}</div>
    </Shell>
  )
}
