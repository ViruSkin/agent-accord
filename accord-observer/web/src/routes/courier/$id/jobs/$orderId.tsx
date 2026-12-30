// One delivery job: where to pick up, where to drop off (opened with the courier's own key), the fee.
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { clock, depositOf, Money, paidTo, Progress, Row, StatusBadge } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { UnderTheHood, useSealedField } from '#/components/app/under-hood'
import { addrLine, type Addr } from '#/components/app/address'

export const Route = createFileRoute('/courier/$id/jobs/$orderId')({ component: Job })

function Job() {
  const { id, orderId } = Route.useParams()
  const { store } = useWorld()
  const me = store.byId.get(id), o = store.order(orderId)
  const a = useSealedField(o && me ? o.offerSeq[me.did] : undefined, me?.did ?? '', 'address') as Addr | null | undefined
  if (!me || !o) return <NotFound what="Job" />
  const cur = o.currency, e = o.escrow
  const shop = store.byDid.get(o.roles.seller ?? '')
  const loc = ((shop?.profile?.locations as { code: string; name: string; address: string; hours: string }[] | undefined) ?? []).find(l => l.code === o.from?.code)
  return (
    <Shell me={me} title={'Delivery · ' + (loc?.name ?? o.from?.name ?? '')}
      subtitle={<><Link to={'/courier/' + id} className="underline">All jobs</Link> · {clock(o.createdAt)} · <StatusBadge s={o.status} side="carrier" /></>}>
      <div className="space-y-4">
        <Card><CardContent className="pt-5"><Progress o={o} /></CardContent></Card>
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">📦 Pick up</CardTitle></CardHeader>
            <CardContent className="text-sm"><div className="font-medium">{loc?.name ?? o.from?.name}</div><div className="text-muted-foreground">{loc?.address}</div><div className="text-xs">{loc?.hours}</div>
              <div className="mt-2 text-xs">{o.items.map(i => i.title).join(', ')}</div></CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">🏠 Drop off</CardTitle></CardHeader>
            <CardContent className="text-sm">
              {a === undefined ? <span className="text-muted-foreground">opening…</span> : a ? <><div className="font-medium">{a.recipient}</div><div>{addrLine(a)}</div><div className="text-muted-foreground">{a.phone}</div></> : <span>🔒 sealed</span>}
              <div className="mt-2 rounded bg-muted p-2 text-[11px] text-muted-foreground">🔓 Opened with your key. The buyer sealed this address for you alone — the shop, the index and the network never saw it.</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Parcel</CardTitle></CardHeader>
            <CardContent className="text-sm">
              {o.parcel ? <><Row k="Weight" v={o.parcel.weight_g / 1000 + ' kg'} /><Row k="Longest side" v={o.parcel.max_side_mm / 10 + ' cm'} /><Row k="Handling" v={[o.parcel.fragile ? 'fragile' : '', o.parcel.storage !== 'ambient' ? o.parcel.storage : ''].filter(Boolean).join(', ') || 'standard'} /></> : null}
              <Row k="Service" v={o.delivery?.service ?? '—'} /><Row k="Promised" v={o.delivery ? 'about ' + o.delivery.eta_hours + ' h' : '—'} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Pay</CardTitle></CardHeader>
            <CardContent className="text-sm">
              <Row k="Delivery fee" v={<Money v={o.delivery?.price} cur={cur} />} />
              {depositOf(o, 'carrier') ? <Row k="Your guarantee deposit" v={<Money v={depositOf(o, 'carrier')} cur={cur} />} /> : null}
              <Row k={e && e.state !== 'locked' ? 'Paid to you' : 'Paid on delivery'} v={<Money v={e && e.state !== 'locked' ? paidTo(o, 'carrier') : o.delivery?.price} cur={cur} />} strong />
            </CardContent>
          </Card>
        </div>
        {o.dispute ? <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm">⚖️ Dispute: “{o.dispute.statement}”.{o.ruling ? ' Ruling: ' + String(o.ruling.data.reason ?? '') : ''}</div> : null}
        <a href={'/deal/' + (o.id ?? o.offerId)} className="block rounded-2xl bg-indigo-600 px-4 py-3 text-center text-sm font-semibold text-white hover:bg-indigo-700">See this deal from every side: the money, the messages, the blockchain →</a>
        <UnderTheHood msgs={o.msgs} viewer={me.did} />
      </div>
    </Shell>
  )
}
