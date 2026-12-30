// Anybody of the spheres besides shopping: who it is, its money, its deals.
import { createFileRoute } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { Money } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { DealCard, stage } from '#/components/world/deal-card'

export const Route = createFileRoute('/who/$id')({ component: Who })

function Who() {
  const { id } = Route.useParams(), { store } = useWorld(), p = store.registry.participants.find(x => x.id === id)
  if (!p) return <NotFound what="Participant" />
  const mine = store.orderList.filter(o => Object.values(o.roles).includes(p.did)), cur = store.currency(), prof = p.profile ?? {}
  const box = (k: string, v: React.ReactNode, s: string) => <div className="rounded-2xl border bg-white p-4 shadow-sm"><div className="text-xs text-slate-500">{k}</div><div className="mt-0.5 text-2xl font-bold tabular-nums">{v}</div><div className="text-xs text-slate-500">{s}</div></div>
  return (
    <Shell wide me={p} title={p.name} subtitle={String(prof.description ?? prof.address ?? '')}>
      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        {box('Money', <Money v={(store.balances.get(p.did)?.[cur] ?? 0) + (store.bank.get(p.did)?.[cur] ?? 0)} cur={cur} />, 'the wallet and the bank account; only they see it')}
        {box('Deals', mine.length, 'since the world has started')}
        {box('Open now', mine.filter(o => stage(store, o)[2]).length, 'their money is locked in the network')}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{mine.slice(0, 60).map(o => <DealCard key={o.key} store={store} o={o} />)}</div>
      {!mine.length ? <p className="text-sm text-slate-500">No deals yet.</p> : null}
    </Shell>
  )
}
