// One order in the seller center: what to pick and from which store, who carries it, the money.
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { clock, compensation, depositOf, Money, paidTo, Progress, Row, shortDid, Stars, StatusBadge, variantText } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { UnderTheHood, useSealedField } from '#/components/app/under-hood'
import { fmt } from '#/lib/store'

export const Route = createFileRoute('/shop/$id/orders/$orderId')({ component: ShopOrder })

function ShopOrder() {
  const { id, orderId } = Route.useParams()
  const { store } = useWorld()
  const me = store.byId.get(id), o = store.order(orderId)
  const address = useSealedField(o && me ? o.offerSeq[me.did] : undefined, me?.did ?? '', 'address')
  if (!me || !o) return <NotFound what="Order" />
  const cur = o.currency, e = o.escrow
  const insured = (e?.deposits ?? []).find(d => d.role === 'insurer')
  return (
    <Shell me={me} title={'Order · ' + (o.items[0]?.title ?? '')}
      subtitle={<><Link to={'/shop/' + id} className="underline">All orders</Link> · {clock(o.createdAt)} · customer <span className="font-mono">{shortDid(o.roles.buyer ?? '')}</span> · <StatusBadge s={o.status} side="shop" /></>}>
      <div className="space-y-4">
        <Card><CardContent className="pt-5"><Progress o={o} /></CardContent></Card>
        {o.status === 'paid' ? <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">📦 Payment is locked in escrow. Pack the order at <b>{o.from?.name}</b> and hand it to <b>{store.name(o.roles.carrier)}</b>.</div> : null}
        {o.dispute ? <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm">⚖️ The buyer opened a dispute: “{o.dispute.statement}”.{o.ruling ? ' Ruling by ' + store.name(o.roles.arbiter) + ': ' + String(o.ruling.data.reason ?? '') : o.roles.arbiter ? ' Waiting for ' + store.name(o.roles.arbiter) + '.' : ''}</div> : null}
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Pick list · {o.from?.name}</CardTitle></CardHeader>
            <CardContent className="divide-y text-sm">
              {o.items.map(i => (
                <div key={i.sku} className="flex justify-between gap-3 py-1.5">
                  <div><div>{i.title}</div><div className="text-xs text-muted-foreground">SKU {i.sku} · {variantText(store.variant(me.did, i.product_code, i.sku))}</div></div>
                  <div className="text-right"><div className="font-medium">{i.sale_unit === 'weight' ? i.quantity / 1000 + ' kg' : '× ' + i.quantity}</div><Money v={i.total} cur={cur} className="text-xs text-muted-foreground" /></div>
                </div>
              ))}
              {o.parcel ? <div className="pt-2 text-xs text-muted-foreground">Parcel: {o.parcel.weight_g / 1000} kg, longest side {o.parcel.max_side_mm / 10} cm{o.parcel.fragile ? ', fragile' : ''}{o.parcel.storage !== 'ambient' ? ', keep ' + o.parcel.storage : ''}</div> : null}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Delivery</CardTitle></CardHeader>
            <CardContent className="space-y-1 text-sm">
              <Row k="Courier" v={store.name(o.roles.carrier)} />
              <Row k="Promised" v={o.delivery ? 'about ' + o.delivery.eta_hours + ' h' : '—'} />
              <div className="rounded bg-muted p-2 text-xs text-muted-foreground">🔒 Delivery address: {address ? JSON.stringify(address) : 'sealed for the courier — your node received only ciphertext. You know the buyer is a verified person, not who or where.'}</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Money</CardTitle></CardHeader>
            <CardContent className="text-sm">
              <Row k="Goods price" v={<Money v={o.goods} cur={cur} />} />
              {depositOf(o, 'seller') ? <Row k="Your guarantee deposit" v={<Money v={depositOf(o, 'seller')} cur={cur} />} /> : null}
              <Row k={e && e.state !== 'locked' ? 'Paid by the buyer' : 'Will be paid on delivery'} v={<Money v={e && e.state !== 'locked' ? paidTo(o, 'seller') : o.goods} cur={cur} />} strong />
              {compensation(o, 'seller') ? <Row k={'Compensation from ' + store.name(o.roles.insurer)} v={<Money v={compensation(o, 'seller')} cur={cur} />} strong /> : null}
              <div className="mt-2 text-xs text-muted-foreground">The buyer's money is already in escrow — no risk of non-payment. Payout happens automatically when the buyer confirms or the confirmation window passes.</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Risk</CardTitle></CardHeader>
            <CardContent className="space-y-1 text-sm">
              {o.roles.insurer ? <div>🛡️ Insured by {store.name(o.roles.insurer)}: coverage {fmt(insured?.amount ?? o.goods, cur)} deposited in the same escrow — paid to you if the arbiter finds the parcel lost.</div> : <div className="text-muted-foreground">Not insured (below the insurance threshold).</div>}
              {o.roles.arbiter ? <div>⚖️ Arbiter: {store.name(o.roles.arbiter)}</div> : <div className="text-muted-foreground">No arbiter — disputes by agreement.</div>}
            </CardContent>
          </Card>
        </div>
        {o.reviews.filter(r => r.role === 'seller').map(r => <Card key={r.at}><CardContent className="pt-4 text-sm"><Stars n={r.rating} /> “{r.text}” <span className="text-xs text-muted-foreground">— verified buyer of this order</span></CardContent></Card>)}
        <a href={'/deal/' + (o.id ?? o.offerId)} className="block rounded-2xl bg-indigo-600 px-4 py-3 text-center text-sm font-semibold text-white hover:bg-indigo-700">See this deal from every side: the money, the messages, the blockchain →</a>
        <UnderTheHood msgs={o.msgs} viewer={me.did} />
      </div>
    </Shell>
  )
}
