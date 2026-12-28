// A person's shopping app: what their assistant is doing right now, their orders, their wallet.
import { createFileRoute } from '@tanstack/react-router'
import { OrderCard } from '#/components/app/order-card'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { clock, Empty, isOpen, Money } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { ThingsCard } from '#/components/app/things'

export const Route = createFileRoute('/buyer/$id/')({ component: BuyerHome })

function BuyerHome() {
  const { id } = Route.useParams()
  const { store } = useWorld()
  const me = store.byId.get(id)
  if (!me) return <NotFound what="Person" />
  const orders = store.boughtFor(me.did)
  const active = orders.filter(o => isOpen(o.status)), past = orders.filter(o => !isOpen(o.status))
  const trails = store.trails.get(me.did) ?? []
  const now = trails[trails.length - 1]
  const searching = now && !now.order ? now : null
  const cur = store.currency()
  return (
    <Shell me={me} title={me.name} subtitle={String(me.profile?.address ?? '')}>
      <div className="grid gap-4 md:grid-cols-[1fr_280px]">
        <div className="space-y-4">
          {searching ? (
            <Card className="border-sky-200 bg-sky-50/60">
              <CardHeader className="pb-1"><CardTitle className="text-sm">🛒 Your assistant is shopping for {searching.need}</CardTitle></CardHeader>
              <CardContent><ul className="space-y-0.5 text-xs">{searching.steps.slice(-6).map(s => <li key={s.msg}><span className="text-muted-foreground tabular-nums">{clock(s.at)}</span> {s.text}</li>)}</ul></CardContent>
            </Card>
          ) : null}
          <section>
            <h2 className="mb-2 text-sm font-semibold">In progress <span className="font-normal text-muted-foreground">({active.length})</span></h2>
            <div className="space-y-2">{active.length ? active.map(o => <OrderCard key={o.key} o={o} to={'/buyer/' + id + '/orders/' + o.offerId} />) : <Empty>Nothing on the way.</Empty>}</div>
          </section>
          <section>
            <h2 className="mb-2 text-sm font-semibold">Past orders <span className="font-normal text-muted-foreground">({past.length})</span></h2>
            <div className="space-y-2">{past.slice(0, 50).map(o => <OrderCard key={o.key} o={o} to={'/buyer/' + id + '/orders/' + o.offerId} />)}</div>
          </section>
        </div>
        <aside className="space-y-4">
          <ThingsCard owner={me.did} />
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Bank account</CardTitle></CardHeader>
            <CardContent>
              <Money v={store.bank.get(me.did)?.[cur]} cur={cur} className="text-2xl font-semibold" />
              <div className="mt-1 text-xs text-muted-foreground">Paid straight from the account when you buy · in wallet: <Money v={store.balances.get(me.did)?.[cur] ?? 0} cur={cur} /></div>
              <div className="mt-1 text-xs text-muted-foreground">On escrow right now: <Money v={active.reduce((s, o) => s + (o.escrow?.locked ?? 0), 0)} cur={cur} /></div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Deliver to</CardTitle></CardHeader>
            <CardContent className="text-xs">
              <div>{me.name}</div><div className="text-muted-foreground">{String(me.profile?.address ?? '')}</div><div className="text-muted-foreground">{String(me.profile?.phone ?? '')}</div>
              <div className="mt-2 rounded bg-muted p-2 text-[11px] text-muted-foreground">🔒 Your address is sealed for the courier only. Shops never see it.</div>
            </CardContent>
          </Card>
        </aside>
      </div>
    </Shell>
  )
}
