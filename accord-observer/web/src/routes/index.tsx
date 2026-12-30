// Start: pick whose eyes to look through — a person, a shop or a delivery service.
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { isOpen, Money, thingIcon } from '#/components/app/bits'
import { pathOf, Shell } from '#/components/app/shell'
import type { ParticipantInfo } from '#/lib/types'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  const { store } = useWorld()
  const ps = store.registry.participants
  const cur = store.currency()
  const thing = (p: ParticipantInfo) => {
    const d = store.device(p.did), done = [...d.needs.values()].filter(n => n.state === 'done').length, asks = [...d.questions.values()].filter(q => !q.answer).length
    return (
      <Link key={p.did} to={pathOf(p)} className="block min-w-0 rounded-lg border bg-background p-3 transition hover:border-foreground/30 hover:shadow-sm">
        <div className="font-medium">{thingIcon(p)} {p.name}</div>
        <div className="mt-0.5 truncate text-xs text-muted-foreground">of {store.name(String(p.profile?.owner ?? ''))}</div>
        <div className="mt-1 text-xs">{done} {done === 1 ? 'order' : 'orders'} by itself{asks ? <span className="text-amber-700"> · waiting for an answer</span> : null}</div>
      </Link>
    )
  }
  const tile = (p: ParticipantInfo, extra: React.ReactNode) => {
    const orders = p.role === 'buyer' ? store.boughtFor(p.did) : store.ordersOf(p.did)
    const open = orders.filter(o => isOpen(o.status)).length
    return (
      <Link key={p.did} to={pathOf(p)} className="block min-w-0 rounded-lg border bg-background p-3 transition hover:border-foreground/30 hover:shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <div className="truncate font-medium">{p.name}</div>
          <Money v={store.balances.has(p.did) || store.bank.has(p.did) ? (store.balances.get(p.did)?.[cur] ?? 0) + (store.bank.get(p.did)?.[cur] ?? 0) : undefined} cur={cur} className="text-xs text-muted-foreground" />
        </div>
        <div className="mt-0.5 truncate text-xs text-muted-foreground">{extra}</div>
        <div className="mt-1 text-xs">{orders.length} {orders.length === 1 ? 'order' : 'orders'}{open ? <span className="text-amber-700"> · {open} in progress</span> : null}</div>
      </Link>
    )
  }
  const col = (title: string, hint: string, role: string, extra: (p: ParticipantInfo) => React.ReactNode) => (
    <Card className="min-w-0">
      <CardHeader className="pb-2"><CardTitle className="text-base">{title}</CardTitle><div className="text-xs text-muted-foreground">{hint}</div></CardHeader>
      <CardContent className="grid min-w-0 gap-2">{ps.filter(p => p.role === role).map(p => tile(p, extra(p)))}</CardContent>
    </Card>
  )
  return (
    <Shell title={'Live demo — ' + (store.registry.world?.name ?? '…')}
      subtitle={<>Every person, shop and courier here runs its own AI agent. The agents find each other through open indexes, agree on deals and pay through escrow — no marketplace in the middle. Pick someone to see the world through their eyes. <Link to="/network" className="underline">Network view</Link> shows every signed message.</>}>
      {!ps.length ? <p className="text-sm text-muted-foreground">The world is waking up: this takes a couple of minutes, the page will fill in by itself.</p> : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {col('People', 'Shopping app: what they ordered and where it is', 'buyer', p => String((p as ParticipantInfo & { profile?: { area?: string } }).profile?.area ?? ''))}
          <Card className="min-w-0">
            <CardHeader className="pb-2"><CardTitle className="text-base">Things</CardTitle><div className="text-xs text-muted-foreground">They order by themselves, within their owner's rules</div></CardHeader>
            <CardContent className="grid min-w-0 gap-2">{ps.filter(p => p.role === 'device').map(thing)}</CardContent>
          </Card>
          {col('Shops', 'Seller center: incoming orders, catalog, payouts', 'shop', p => String((p as ParticipantInfo & { profile?: { description?: string } }).profile?.description ?? ''))}
          {col('Delivery', 'Courier app: pick-ups and drop-offs', 'carrier', p => { const pr = (p as ParticipantInfo & { profile?: { max_weight_g?: number; storage?: string[] } }).profile; return pr ? 'up to ' + (pr.max_weight_g ?? 0) / 1000 + ' kg' + ((pr.storage?.length ?? 0) > 1 ? ' · chilled & frozen' : '') : '' })}
        </div>
      )}
      <p className="mt-6 text-xs text-muted-foreground">An invented world: the shops, couriers, people, prices and all events are generated, the money is not real. It starts anew every day.</p>
    </Shell>
  )
}
