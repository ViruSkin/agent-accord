// One order as the buyer sees it: what, from where, where it is, where the money is, how it was ordered.
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { clock, compensation, Money, paidTo, Progress, Row, Stars, StatusBadge, variantText } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { UnderTheHood } from '#/components/app/under-hood'
import { fmt } from '#/lib/store'

export const Route = createFileRoute('/buyer/$id/orders/$orderId')({ component: BuyerOrder })

const STEP_ICON: Record<string, string> = { search: '🔎', results: '📋', ask: '💬', quote: '🏷️', declined: '✖', propose: '📝', signed: '✍️', paid: '🔐' }

function BuyerOrder() {
  const { id, orderId } = Route.useParams()
  const { store } = useWorld()
  const me = store.byId.get(id), o = store.order(orderId)
  if (!me || !o) return <NotFound what="Order" />
  const cur = o.currency, e = o.escrow
  const done = !!e && e.state !== 'locked'
  return (
    <Shell me={me} title={o.items.map(i => i.title).join(', ')}
      subtitle={<><Link to={'/buyer/' + id} className="underline">My orders</Link> · ordered {clock(o.createdAt)} from {store.name(o.roles.seller)} · <StatusBadge s={o.status} side="buyer" /></>}>
      <div className="space-y-4">
        <Card><CardContent className="pt-5"><Progress o={o} /></CardContent></Card>
        {o.dispute ? (
          <Card className="border-red-200 bg-red-50/60"><CardContent className="pt-4 text-sm">
            <div className="font-medium">⚖️ You opened a dispute: “{o.dispute.statement}”</div>
            {o.roles.arbiter ? <div className="text-muted-foreground">Judged by {store.name(o.roles.arbiter)} — an independent arbiter you, the shop and the courier agreed on before buying.</div> : <div className="text-muted-foreground">No arbiter on this small order — settled by agreement with the shop and courier.</div>}
            {o.ruling ? <div className="mt-1">Ruling: {String(o.ruling.data.reason ?? 'decided')}</div> : null}
          </CardContent></Card>
        ) : null}
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Items</CardTitle></CardHeader>
            <CardContent className="divide-y text-sm">
              {o.items.map(i => (
                <div key={i.sku} className="flex justify-between gap-3 py-1.5">
                  <div><div>{i.title}</div><div className="text-xs text-muted-foreground">{variantText(store.variant(o.roles.seller, i.product_code, i.sku))}{i.sale_unit === 'weight' ? ' · ' + i.quantity / 1000 + ' kg' : i.quantity > 1 ? ' · qty ' + i.quantity : ''}</div></div>
                  <Money v={i.total} cur={cur} />
                </div>
              ))}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Delivery</CardTitle></CardHeader>
            <CardContent className="text-sm">
              <Row k="Courier" v={store.name(o.roles.carrier)} />
              <Row k="From" v={(o.from?.name ?? '—')} />
              <Row k="To" v={<span className="text-xs">{String(me.profile?.address ?? '')}</span>} />
              <Row k="Expected" v={o.delivery ? 'about ' + o.delivery.eta_hours + ' h' : '—'} />
              {o.parcel ? <Row k="Parcel" v={o.parcel.weight_g / 1000 + ' kg' + (o.parcel.fragile ? ' · fragile' : '') + (o.parcel.storage !== 'ambient' ? ' · ' + o.parcel.storage : '')} /> : null}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Payment</CardTitle></CardHeader>
            <CardContent className="text-sm">
              <Row k="Goods" v={<Money v={o.goods} cur={cur} />} />
              <Row k="Delivery" v={<Money v={o.delivery?.price} cur={cur} />} />
              <Row k="Total" v={<Money v={o.total} cur={cur} />} strong />
              <div className="my-2 rounded bg-muted p-2 text-xs text-muted-foreground">
                {!e ? 'Waiting for payment…' : !done ? '🔐 ' + fmt(e.locked, cur) + ' is held in escrow by the Accord network. The shop and courier get paid only when the delivery is confirmed — or the deadline passes with no complaint.'
                  : 'Escrow closed: ' + (e.state === 'refunded' ? 'money returned to you.' : 'paid out according to the agreement.')}
              </div>
              {done ? <>
                <Row k={'Paid to ' + store.name(o.roles.seller)} v={<Money v={paidTo(o, 'seller')} cur={cur} />} />
                <Row k={'Paid to ' + store.name(o.roles.carrier)} v={<Money v={paidTo(o, 'carrier')} cur={cur} />} />
                {paidTo(o, 'arbiter') ? <Row k={'Arbiter fee'} v={<Money v={paidTo(o, 'arbiter')} cur={cur} />} /> : null}
                <Row k="Returned to you" v={<Money v={e!.refunded} cur={cur} />} strong />
                {compensation(o, 'seller') ? <div className="mt-2 text-xs text-muted-foreground">🛡️ {store.name(o.roles.insurer)} paid {store.name(o.roles.seller)} {fmt(compensation(o, 'seller'), cur)} for the lost goods — from its own deposit, not from your money.</div> : null}
              </> : null}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Protection</CardTitle></CardHeader>
            <CardContent className="space-y-1 text-sm">
              {o.roles.arbiter ? <div>⚖️ If something goes wrong: <b>{store.name(o.roles.arbiter)}</b> decides{o.arbiterFee ? <span className="text-muted-foreground"> (fee {fmt(o.arbiterFee, cur)}, paid only if there is a dispute)</span> : null}.</div>
                : <div className="text-muted-foreground">Small order — disputes are settled by agreement, no arbiter fee.</div>}
              {o.roles.insurer ? <div>🛡️ Cargo insured by <b>{store.name(o.roles.insurer)}</b> (arranged and paid by the shop).</div> : null}
              <div className="text-xs text-muted-foreground">Shop and courier each put a guarantee deposit into the same escrow.</div>
            </CardContent>
          </Card>
        </div>
        {o.trail ? (
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">How your assistant placed this order</CardTitle><div className="text-xs text-muted-foreground">You asked for {o.trail.need}. Everything below happened between agents, in seconds.</div></CardHeader>
            <CardContent>
              <ol className="space-y-1 text-sm">
                {o.trail.steps.map(s => <li key={s.msg} className="flex gap-2"><span className="w-5 shrink-0">{STEP_ICON[s.kind]}</span><span className="w-16 shrink-0 text-xs tabular-nums text-muted-foreground">{clock(s.at)}</span><span className={s.kind === 'declined' ? 'text-muted-foreground' : ''}>{s.text}</span></li>)}
              </ol>
            </CardContent>
          </Card>
        ) : null}
        {o.reviews.length ? (
          <Card><CardHeader className="pb-1"><CardTitle className="text-sm">Your review</CardTitle></CardHeader>
            <CardContent className="space-y-1 text-sm">{o.reviews.map(r => <div key={r.role}><Stars n={r.rating} /> <span className="text-muted-foreground">{r.role === 'seller' ? store.name(o.roles.seller) : store.name(o.roles.carrier)}:</span> {r.text}</div>)}
              <div className="text-xs text-muted-foreground">Backed by the ledger's closure certificate — only real buyers of a closed deal can review.</div></CardContent></Card>
        ) : null}
        <a href={'/deal/' + (o.id ?? o.offerId)} className="block rounded-2xl bg-indigo-600 px-4 py-3 text-center text-sm font-semibold text-white hover:bg-indigo-700">See this deal from every side: the money, the messages, the blockchain →</a>
        <UnderTheHood msgs={o.msgs} viewer={me.did} />
      </div>
    </Shell>
  )
}
