// Behind the scenes: every signed message between all agents, balances and all orders.
import { useMemo, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '#/components/ui/tabs'
import { useWorld } from '#/hooks/use-world'
import { category, CATEGORY_COLOR, describe, ROLE_COLOR, type Category } from '#/lib/labels'
import { clock, Money, StatusBadge } from '#/components/app/bits'
import { Shell } from '#/components/app/shell'
import { MessageView } from '#/components/app/under-hood'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/network')({ component: Network })
const CATS: Category[] = ['trust', 'catalog', 'search', 'deal', 'money', 'dispute', 'journal']

function Network() {
  const { store, version } = useWorld()
  const [cats, setCats] = useState<Category[]>(['search', 'deal', 'money', 'dispute', 'trust'])
  const [who, setWho] = useState<string>('')
  const [sel, setSel] = useState<string | null>(null)
  const cur = store.currency()
  const shown = useMemo(() => {
    const out = []
    for (let i = store.msgList.length - 1; i >= 0 && out.length < 300; i--) {
      const m = store.msgList[i]!
      if (!cats.includes(category(m.env.type))) continue
      if (who && m.env.from !== who && m.env.to !== who) continue
      out.push(m)
    }
    return out
  }, [store, version, cats, who])
  const selected = sel ? store.msgs.get(sel) : undefined
  const ps = [...store.registry.participants].sort((a, b) => a.role.localeCompare(b.role))
  return (
    <Shell wide title="Network — behind the scenes" subtitle={store.msgList.length + ' signed messages · ' + store.orderList.length + ' orders · ' + store.registry.participants.length + ' agents. Nobody in this world sees all of this — it is the observer’s copy of every agent’s traffic.'}>
      <Tabs defaultValue="messages">
        <TabsList><TabsTrigger value="messages">Messages</TabsTrigger><TabsTrigger value="orders">Orders</TabsTrigger><TabsTrigger value="balances">Balances</TabsTrigger><TabsTrigger value="agents">Agents</TabsTrigger></TabsList>
        <TabsContent value="messages" className="mt-3">
          <div className="mb-2 flex flex-wrap items-center gap-1">
            {CATS.map(c => <button key={c} onClick={() => setCats(cs => cs.includes(c) ? cs.filter(x => x !== c) : [...cs, c])} className={cn('flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs', cats.includes(c) ? 'bg-background' : 'opacity-40')}><span className="size-2 rounded-full" style={{ background: CATEGORY_COLOR[c] }} />{c}</button>)}
            <select value={who} onChange={e => setWho(e.target.value)} className="ml-2 h-7 rounded border bg-background px-2 text-xs"><option value="">everyone</option>{ps.map(p => <option key={p.did} value={p.did}>{p.role}: {p.name}</option>)}</select>
          </div>
          <div className="grid gap-3 lg:grid-cols-[1fr_520px]">
            <ul className="divide-y rounded-lg border bg-background text-xs">
              {shown.map(m => (
                <li key={m.key}><button onClick={() => setSel(m.key)} className={cn('flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-muted', sel === m.key && 'bg-muted')}>
                  <span className="mt-1 size-2 shrink-0 rounded-full" style={{ background: CATEGORY_COLOR[category(m.env.type)] }} />
                  <span className="w-16 shrink-0 tabular-nums text-muted-foreground">{clock(m.at)}</span>
                  <span className="min-w-0 flex-1 truncate"><b style={{ color: ROLE_COLOR[store.role(m.env.from)] }}>{store.name(m.env.from)}</b> → <b style={{ color: ROLE_COLOR[store.role(m.env.to)] }}>{store.name(m.env.to)}</b> <span className="text-muted-foreground">{describe(m.env)}</span></span>
                </button></li>
              ))}
            </ul>
            <div className="lg:sticky lg:top-16 lg:self-start">{selected ? <MessageView m={selected} viewer={null} onClose={() => setSel(null)} /> : <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">Click a message to see its signed body.</div>}</div>
          </div>
        </TabsContent>
        <TabsContent value="orders" className="mt-3">
          <div className="overflow-hidden rounded-lg border bg-background"><table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground"><tr><th className="px-3 py-2">Time</th><th>Items</th><th>Buyer</th><th>Shop</th><th>Delivery</th><th>Arbiter</th><th className="text-right">Total</th><th className="px-3">Status</th></tr></thead>
            <tbody className="divide-y">{store.orderList.slice(0, 200).map(o => (
              <tr key={o.key}><td className="px-3 py-1 text-xs text-muted-foreground">{clock(o.createdAt)}</td><td className="max-w-64 truncate">{o.items.map(i => i.title).join(', ')}</td><td className="text-xs">{store.name(o.roles.buyer)}</td><td className="text-xs">{store.name(o.roles.seller)}</td><td className="text-xs">{store.name(o.roles.carrier)}</td><td className="text-xs">{o.roles.arbiter ? store.name(o.roles.arbiter) : '—'}</td><td className="text-right"><Money v={o.total} cur={o.currency} /></td><td className="px-3"><StatusBadge s={o.status} side="buyer" /></td></tr>
            ))}</tbody>
          </table></div>
        </TabsContent>
        <TabsContent value="balances" className="mt-3">
          <div className="overflow-hidden rounded-lg border bg-background"><table className="w-full text-sm"><tbody className="divide-y"><tr className="text-xs text-muted-foreground"><td className="px-3 py-1">Participant</td><td>Role</td><td className="px-3 text-right">Wallet</td><td className="px-3 text-right">Bank account</td></tr>{ps.filter(p => store.balances.has(p.did) || store.bank.has(p.did)).map(p => (
            <tr key={p.did}><td className="px-3 py-1"><span className="mr-2 inline-block size-2 rounded-full" style={{ background: ROLE_COLOR[p.role] }} />{p.name}</td><td className="text-xs text-muted-foreground">{p.role}</td><td className="px-3 text-right"><Money v={store.balances.get(p.did)?.[cur]} cur={cur} /></td><td className="px-3 text-right"><Money v={store.bank.get(p.did)?.[cur]} cur={cur} /></td></tr>
          ))}</tbody></table></div>
        </TabsContent>
        <TabsContent value="agents" className="mt-3 grid gap-2 md:grid-cols-3">
          {ps.map(p => <Card key={p.did}><CardHeader className="pb-1"><CardTitle className="text-sm"><span className="mr-2 inline-block size-2 rounded-full" style={{ background: ROLE_COLOR[p.role] }} />{p.name}</CardTitle></CardHeader><CardContent className="text-xs text-muted-foreground"><div>{p.role}</div><div className="truncate font-mono">{p.did}</div></CardContent></Card>)}
        </TabsContent>
      </Tabs>
    </Shell>
  )
}
