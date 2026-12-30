// Courier app: jobs to pick up, out for delivery, done — with addresses only the courier can open.
import { useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { clock, Empty, Money, paidTo, StatusBadge } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { useSealedField } from '#/components/app/under-hood'
import { addrLine, type Addr } from '#/components/app/address'
import { fmt, type Order, type Status } from '#/lib/store'
import type { Did } from '#/lib/types'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/courier/$id/')({ component: CourierHome })

const TABS: { key: string; label: string; has: (s: Status) => boolean }[] = [
  { key: 'all', label: 'All', has: () => true },
  { key: 'pickup', label: 'To pick up', has: s => s === 'paid' || s === 'agreed' },
  { key: 'delivering', label: 'Delivering', has: s => s === 'shipped' },
  { key: 'done', label: 'Delivered', has: s => s === 'delivered' || s === 'completed' || s === 'settled' },
  { key: 'problems', label: 'Problems', has: s => s === 'disputed' || s === 'resolved' || s === 'refunded' },
]


function DropOff({ o, me }: { o: Order; me: Did }) {
  const a = useSealedField(o.offerSeq[me], me, 'address') as Addr | null | undefined
  if (a === undefined) return <span className="text-muted-foreground">opening…</span>
  if (!a) return <span className="text-muted-foreground">🔒 sealed</span>
  return <span>{addrLine(a)}</span>
}

function CourierHome() {
  const { id } = Route.useParams()
  const { store } = useWorld()
  const [tab, setTab] = useState('all')
  const me = store.byId.get(id)
  if (!me) return <NotFound what="Courier" />
  const cur = store.currency()
  const jobs = store.ordersOf(me.did).filter(o => o.roles.carrier === me.did)
  const shown = jobs.filter(o => TABS.find(t => t.key === tab)!.has(o.status))
  const pr = me.profile ?? {}
  const earned = jobs.reduce((s, o) => s + (paidTo(o, 'carrier') ?? 0), 0)
  const locName = (o: Order) => {
    const shop = store.byDid.get(o.roles.seller ?? '')
    const loc = ((shop?.profile?.locations as { code: string; name: string; address: string }[] | undefined) ?? []).find(l => l.code === o.from?.code)
    return { name: loc?.name ?? o.from?.name ?? '', address: loc?.address ?? '' }
  }
  return (
    <Shell me={me} wide title={<>{me.name} <span className="text-base font-normal text-muted-foreground">Courier app</span></>}
      subtitle={'Carries up to ' + Number(pr.max_weight_g ?? 0) / 1000 + ' kg' + ((pr.storage as string[] | undefined)?.length! > 1 ? ', chilled and frozen' : '') + ' · ' + ((pr.services as string[] | undefined) ?? []).join(' & ') + ' · all of Phuket'}>
      <div className="mb-4 grid gap-3 sm:grid-cols-4">
        <Card className="py-3"><CardHeader className="px-4 pb-0"><CardTitle className="text-xs font-normal text-muted-foreground">Bank account</CardTitle></CardHeader><CardContent className="px-4"><div className="text-xl font-semibold"><Money v={store.bank.get(me.did)?.[cur]} cur={cur} /></div><div className="text-[11px] text-muted-foreground">in wallet {fmt(store.balances.get(me.did)?.[cur] ?? 0, cur)}</div></CardContent></Card>
        <Card className="py-3"><CardHeader className="px-4 pb-0"><CardTitle className="text-xs font-normal text-muted-foreground">Earned on delivery</CardTitle></CardHeader><CardContent className="px-4 text-xl font-semibold"><Money v={earned} cur={cur} /></CardContent></Card>
        {TABS.slice(1, 3).map(t => <Card key={t.key} className="py-3"><CardHeader className="px-4 pb-0"><CardTitle className="text-xs font-normal text-muted-foreground">{t.label}</CardTitle></CardHeader><CardContent className="px-4 text-xl font-semibold">{jobs.filter(o => t.has(o.status)).length}</CardContent></Card>)}
      </div>
      <div className="mb-2 flex flex-wrap gap-1">
        {TABS.map(t => <button key={t.key} onClick={() => setTab(t.key)} className={cn('rounded-full border px-3 py-1 text-xs', tab === t.key ? 'border-foreground bg-foreground text-background' : 'bg-background hover:bg-muted')}>{t.label} <span className="opacity-60">{jobs.filter(o => t.has(o.status)).length}</span></button>)}
      </div>
      {shown.length ? (
        <div className="space-y-2">{shown.slice(0, 60).map(o => {
          const from = locName(o)
          return (
            <Link key={o.key} to={'/courier/' + id + '/jobs/' + o.offerId} className="grid gap-2 rounded-lg border bg-background p-3 text-sm hover:border-foreground/30 md:grid-cols-[90px_1fr_1fr_140px_150px]">
              <div className="text-xs tabular-nums text-muted-foreground">{clock(o.createdAt)}</div>
              <div><div className="text-[11px] uppercase text-muted-foreground">Pick up</div><div className="font-medium">{from.name}</div><div className="text-xs text-muted-foreground">{from.address}</div></div>
              <div><div className="text-[11px] uppercase text-muted-foreground">Drop off</div><div className="text-xs"><DropOff o={o} me={me.did} /></div></div>
              <div className="text-xs">{o.parcel ? o.parcel.weight_g / 1000 + ' kg' : ''}{o.parcel?.fragile ? ' · fragile' : ''}{o.parcel && o.parcel.storage !== 'ambient' ? ' · ' + o.parcel.storage : ''}<div className="text-muted-foreground">{o.delivery ? '≈ ' + o.delivery.eta_hours + ' h' : ''}</div></div>
              <div className="flex flex-col items-end gap-1"><Money v={o.delivery?.price} cur={cur} className="font-medium" /><StatusBadge s={o.status} side="carrier" /></div>
            </Link>
          )
        })}</div>
      ) : <Empty>No jobs here.</Empty>}
    </Shell>
  )
}
