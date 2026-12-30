// Seller center: incoming orders by stage, payouts, catalog and reviews — what the shop's own node knows.
import { useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '#/components/ui/tabs'
import { useWorld } from '#/hooks/use-world'
import { clock, Empty, Money, paidTo, shortDid, Stars, StatusBadge, variantText } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { categoryWord, fmt, type Order, type Status } from '#/lib/store'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/shop/$id/')({ component: ShopHome })

const STAGES: { key: string; label: string; has: (s: Status) => boolean }[] = [
  { key: 'new', label: 'New', has: s => s === 'paid' || s === 'agreed' },
  { key: 'courier', label: 'With courier', has: s => s === 'shipped' },
  { key: 'delivered', label: 'Delivered', has: s => s === 'delivered' },
  { key: 'disputes', label: 'Disputes', has: s => s === 'disputed' },
  { key: 'closed', label: 'Closed', has: s => s === 'completed' || s === 'resolved' || s === 'settled' || s === 'refunded' },
]

function ShopHome() {
  const { id } = Route.useParams()
  const { store } = useWorld()
  const [stage, setStage] = useState('all')
  const me = store.byId.get(id)
  if (!me) return <NotFound what="Shop" />
  const cur = store.currency()
  const orders = store.ordersOf(me.did).filter(o => o.roles.seller === me.did)
  const shown = stage === 'all' ? orders : orders.filter(o => STAGES.find(s => s.key === stage)!.has(o.status))
  const revenue = orders.reduce((s, o) => s + (paidTo(o, 'seller') ?? 0), 0)
  const held = orders.filter(o => o.escrow?.state === 'locked').reduce((s, o) => s + o.goods, 0)
  const reviews = orders.flatMap(o => o.reviews.filter(r => r.role === 'seller').map(r => ({ ...r, o })))
  const avg = reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : 0
  const listings = [...(store.listings.get(me.did)?.values() ?? [])]
  const locations = (me.profile?.locations as { code: string; name: string; address: string; hours: string }[] | undefined) ?? []
  return (
    <Shell me={me} wide title={<>{me.name} <span className="text-base font-normal text-muted-foreground">Seller center</span></>} subtitle={String(me.profile?.description ?? '')}>
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Kpi label="Bank account" v={<Money v={store.bank.get(me.did)?.[cur]} cur={cur} />} hint={'in wallet ' + fmt(store.balances.get(me.did)?.[cur] ?? 0, cur)} />
        <Kpi label="Paid out to you" v={<Money v={revenue} cur={cur} />} hint={orders.length + ' orders'} />
        <Kpi label="Waiting in escrow" v={<Money v={held} cur={cur} />} hint="released on delivery" />
        <Kpi label="New orders" v={orders.filter(o => o.status === 'paid').length} hint="to hand over" />
        <Kpi label="Rating" v={reviews.length ? <span>{avg.toFixed(1)} <Stars n={Math.round(avg)} /></span> : '—'} hint={reviews.length + ' reviews'} />
      </div>
      <Tabs defaultValue="orders">
        <TabsList><TabsTrigger value="orders">Orders</TabsTrigger><TabsTrigger value="catalog">Catalog ({listings.length})</TabsTrigger><TabsTrigger value="reviews">Reviews ({reviews.length})</TabsTrigger><TabsTrigger value="stores">Stores ({locations.length})</TabsTrigger></TabsList>
        <TabsContent value="orders" className="mt-3">
          <div className="mb-2 flex flex-wrap gap-1">
            {[{ key: 'all', label: 'All', n: orders.length }, ...STAGES.map(s => ({ key: s.key, label: s.label, n: orders.filter(o => s.has(o.status)).length }))].map(s => (
              <button key={s.key} onClick={() => setStage(s.key)} className={cn('rounded-full border px-3 py-1 text-xs', stage === s.key ? 'border-foreground bg-foreground text-background' : 'bg-background hover:bg-muted')}>{s.label} <span className="opacity-60">{s.n}</span></button>
            ))}
          </div>
          {shown.length ? <OrdersTable orders={shown.slice(0, 100)} shopId={id} /> : <Empty>No orders here yet.</Empty>}
        </TabsContent>
        <TabsContent value="catalog" className="mt-3">
          <div className="overflow-hidden rounded-lg border bg-background">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground"><tr><th className="px-3 py-2">Product</th><th>Category</th><th>Options</th><th className="text-right">Price</th><th className="px-3 text-right">In stock</th></tr></thead>
              <tbody className="divide-y">{listings.map(l => {
                const vs = (l.body.variants as { price: { amount: number }; attributes: Record<string, unknown>; stock: { quantity: number }[] }[] | undefined) ?? []
                const prices = vs.map(v => v.price.amount), lo = Math.min(...prices), hi = Math.max(...prices)
                const stock = vs.reduce((s, v) => s + v.stock.reduce((a, x) => a + x.quantity, 0), 0)
                return (
                  <tr key={String(l.body.product_code)}>
                    <td className="px-3 py-1.5"><div>{String(l.body.title)}</div><div className="text-xs text-muted-foreground">{String(l.body.brand ?? '')}</div></td>
                    <td className="text-xs">{categoryWord(String(l.body.category))}</td>
                    <td className="max-w-64 truncate text-xs text-muted-foreground">{vs.length > 1 ? vs.length + ' options: ' + [...new Set(vs.map(v => variantText(v.attributes)))].slice(0, 4).join(', ') : variantText(vs[0]?.attributes)}</td>
                    <td className="text-right tabular-nums">{fmt(lo, cur)}{hi > lo ? ' – ' + fmt(hi, cur) : ''}{l.body.sale_unit === 'weight' ? ' /kg' : ''}</td>
                    <td className="px-3 text-right tabular-nums text-xs">{l.body.sale_unit === 'weight' ? stock / 1000 + ' kg' : stock}</td>
                  </tr>
                )
              })}</tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Each product is a signed record in the shop's own journal. Indexes copy it and answer searches — the shop can leave any index at any time.</p>
        </TabsContent>
        <TabsContent value="reviews" className="mt-3 space-y-2">
          {reviews.length ? reviews.slice().reverse().map(r => <div key={r.o.key + r.at} className="rounded-lg border bg-background p-3 text-sm"><Stars n={r.rating} /> {r.text} <span className="text-xs text-muted-foreground">· {r.o.items[0]?.title} · {clock(r.at)}</span></div>) : <Empty>No reviews yet.</Empty>}
        </TabsContent>
        <TabsContent value="stores" className="mt-3 grid gap-2 md:grid-cols-2">
          {locations.map(l => <div key={l.code} className="rounded-lg border bg-background p-3 text-sm"><div className="font-medium">{l.name}</div><div className="text-xs text-muted-foreground">{l.address}</div><div className="text-xs">{l.hours}</div></div>)}
        </TabsContent>
      </Tabs>
    </Shell>
  )
}

function Kpi({ label, v, hint }: { label: string; v: React.ReactNode; hint?: string }) {
  return <Card className="py-3"><CardHeader className="px-4 pb-0"><CardTitle className="text-xs font-normal text-muted-foreground">{label}</CardTitle></CardHeader><CardContent className="px-4"><div className="text-xl font-semibold">{v}</div>{hint ? <div className="text-[11px] text-muted-foreground">{hint}</div> : null}</CardContent></Card>
}

function OrdersTable({ orders, shopId }: { orders: Order[]; shopId: string }) {
  const { store } = useWorld()
  return (
    <div className="overflow-hidden rounded-lg border bg-background">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-left text-xs text-muted-foreground"><tr><th className="px-3 py-2">Time</th><th>Items</th><th>Customer</th><th>Store</th><th>Courier</th><th className="text-right">Goods</th><th className="px-3">Status</th></tr></thead>
        <tbody className="divide-y">{orders.map(o => (
          <tr key={o.key} className="hover:bg-muted/40">
            <td className="px-3 py-1.5 text-xs tabular-nums text-muted-foreground">{clock(o.createdAt)}</td>
            <td><Link to={'/shop/' + shopId + '/orders/' + o.offerId} className="hover:underline">{o.items[0]?.title}{o.items.length > 1 ? ' +' + (o.items.length - 1) : ''}</Link></td>
            <td className="font-mono text-xs text-muted-foreground" title="The shop sees a verified buyer key, not a name or address">{shortDid(o.roles.buyer ?? '')}</td>
            <td className="text-xs">{o.from?.name}</td>
            <td className="text-xs">{store.name(o.roles.carrier)}</td>
            <td className="text-right"><Money v={o.goods} cur={o.currency} /></td>
            <td className="px-3"><StatusBadge s={o.status} side="shop" /></td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  )
}
