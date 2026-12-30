// All deals of the world, by sphere.
import { useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { Shell } from '#/components/app/shell'
import { DealCard } from '#/components/world/deal-card'
import { sphere } from '#/lib/words'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/deals')({ component: Deals })

function Deals() {
  const { store } = useWorld(), [sp, setSp] = useState('')
  const by = new Map<string, number>()
  for (const o of store.orderList) by.set(o.sphere, (by.get(o.sphere) ?? 0) + 1)
  const chip = (k: string, label: string, n: number) => <button key={k} onClick={() => setSp(k)} className={cn('rounded-full border px-3.5 py-1.5 text-sm', sp === k ? 'border-indigo-600 bg-indigo-600 text-white' : 'bg-white hover:border-indigo-300')}>{label} <span className="opacity-60">{n}</span></button>
  return (
    <Shell wide title="Deals" subtitle="Open any of them and look at it from every side: the money, the messages, the records in the blockchain.">
      <div className="mb-5 flex flex-wrap gap-2">{chip('', 'All', store.orderList.length)}{[...by].map(([k, n]) => chip(k, sphere(k).icon + ' ' + sphere(k).name, n))}</div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{store.orderList.filter(o => !sp || o.sphere === sp).slice(0, 90).map(o => <DealCard key={o.key} store={store} o={o} />)}</div>
      {!store.orderList.length ? <p className="text-sm text-slate-500">No deals yet: the world has just started.</p> : null}
    </Shell>
  )
}
