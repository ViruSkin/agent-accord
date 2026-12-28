import { Link } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { clock, Money, StatusBadge, thingIcon } from './bits'
import type { Order } from '#/lib/store'

export function OrderCard({ o, to }: { o: Order; to: string }) {
  const { store } = useWorld()
  const first = o.items[0]
  const by = store.byDid.get(o.roles.buyer ?? '')
  return (
    <Link to={to} className="flex items-center gap-3 rounded-lg border bg-background p-3 hover:border-foreground/30">
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{first?.title ?? 'Order'}{first && first.quantity > 1 && first.sale_unit !== 'weight' ? ' × ' + first.quantity : ''}{o.items.length > 1 ? ' + ' + (o.items.length - 1) + ' more' : ''}</div>
        <div className="truncate text-xs text-muted-foreground">{by?.role === 'device' ? thingIcon(by) + ' ' + by.name + ' · ' : ''}{store.name(o.roles.seller)}{o.from ? ' · ' + o.from.name : ''} · delivery by {store.name(o.roles.carrier)} · {clock(o.createdAt)}</div>
      </div>
      <Money v={o.total} cur={o.currency} className="text-sm font-medium" />
      <StatusBadge s={o.status} side="buyer" />
    </Link>
  )
}

