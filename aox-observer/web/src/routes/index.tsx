import { lazy, Suspense, useMemo, useState } from 'react'
import { ClientOnly, createFileRoute } from '@tanstack/react-router'
import { Badge } from '#/components/ui/badge'
import { Button } from '#/components/ui/button'
import { Switch } from '#/components/ui/switch'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '#/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '#/components/ui/tabs'
import { useHub } from '#/hooks/use-hub'
import { balances, byDid, deals, messages, records, visible, type Message, type View } from '#/lib/model'
import { Balances, Deals, Feed, Journals, MessageDetail } from '#/components/observer/panels'
import type { Did } from '#/lib/types'

const MapView = lazy(() => import('#/components/observer/map-view'))

export const Route = createFileRoute('/')({
  validateSearch: (s: Record<string, unknown>) => ({ hub: typeof s.hub === 'string' ? s.hub : undefined }),
  component: Observer,
})

const ROLES = ['buyer', 'shop', 'carrier', 'indexer', 'ledger', 'arbiter', 'insurer', 'verifier', 'accreditor']

function Observer() {
  const { hub } = Route.useSearch()
  const [paused, setPaused] = useState(false)
  const { registry, events, status, replay, reveal, onEvent } = useHub(hub ?? 'ws://127.0.0.1:7950/live', paused)
  const [view, setView] = useState<View>({ kind: 'god' })
  const [revealOn, setRevealOn] = useState(false)
  const [selected, setSelected] = useState<Message | null>(null)
  const [focus, setFocus] = useState<Did | null>(null)

  const reg = useMemo(() => byDid(registry), [registry])
  const viewer = view.kind === 'participant' ? view.did : null
  const seen = useMemo(() => visible(events, view), [events, view])
  const msgs = useMemo(() => messages(seen), [seen])
  const dl = useMemo(() => deals(msgs), [msgs])
  const bal = useMemo(() => balances(msgs), [msgs])
  const recs = useMemo(() => records(seen), [seen])
  const currency = registry.world?.currency ?? 'SGD'
  const me = viewer ? reg.get(viewer) : null

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <header className="flex flex-wrap items-center gap-3 border-b px-4 py-2">
        <div className="font-semibold">AOX Observer</div>
        <div className="text-sm text-muted-foreground">{registry.world?.name ?? '—'} · {registry.participants.length} participants · {msgs.length} messages · {dl.length} deals</div>
        <Badge variant={status === 'live' ? 'default' : 'secondary'}>{replay ? 'replay' : status}</Badge>
        <div className="ml-auto flex items-center gap-3">
          <Select value={viewer ?? 'god'} onValueChange={v => { setView(v === 'god' ? { kind: 'god' } : { kind: 'participant', did: v }); setSelected(null); if (v !== 'god') setFocus(v) }}>
            <SelectTrigger className="w-72"><SelectValue placeholder="Point of view" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="god">👁 God mode — see everything</SelectItem>
              {ROLES.map(role => {
                const ps = registry.participants.filter(p => p.role === role)
                return ps.length ? (
                  <SelectGroup key={role}><SelectLabel>{role}</SelectLabel>
                    {ps.map(p => <SelectItem key={p.did} value={p.did}>{p.name}</SelectItem>)}
                  </SelectGroup>
                ) : null
              })}
            </SelectContent>
          </Select>
          <label className="flex items-center gap-2 text-sm" title="God mode only: open data sealed for specific recipients (e.g. the delivery address only the courier can read)">
            <Switch checked={revealOn} onCheckedChange={setRevealOn} disabled={!!viewer} /> Reveal sealed
          </label>
          <Button size="sm" variant={paused ? 'default' : 'outline'} onClick={() => setPaused(p => !p)}>{paused ? 'Resume' : 'Pause'}</Button>
        </div>
      </header>
      {me && <div className="border-b bg-muted px-4 py-1 text-xs">Viewing as <b>{me.name}</b> ({me.role}): only messages its own code sent or received, and journals it wrote or subscribed to.</div>}
      <main className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          <ClientOnly fallback={<div className="p-4 text-sm text-muted-foreground">Loading map…</div>}>
            <Suspense fallback={<div className="p-4 text-sm text-muted-foreground">Loading map…</div>}>
              <MapView participants={registry.participants} onEvent={onEvent} viewer={viewer}
                selected={selected ? { from: selected.env.from, to: selected.env.to } : null} focus={focus} onPick={d => setFocus(d)} />
            </Suspense>
          </ClientOnly>
        </div>
        <aside className="flex w-[480px] min-w-[380px] flex-col border-l p-2">
          <Tabs defaultValue="feed" className="flex min-h-0 flex-1 flex-col">
            <TabsList>
              <TabsTrigger value="feed">Messages</TabsTrigger>
              <TabsTrigger value="deals">Deals</TabsTrigger>
              <TabsTrigger value="balances">Balances</TabsTrigger>
              <TabsTrigger value="journals">Journals</TabsTrigger>
            </TabsList>
            <TabsContent value="feed" className="min-h-0 flex-1">
              {selected
                ? <MessageDetail m={selected} reg={reg} viewer={viewer} revealOn={revealOn} reveal={reveal} onClose={() => setSelected(null)} />
                : <Feed msgs={msgs} reg={reg} selected={null} onSelect={setSelected} />}
            </TabsContent>
            <TabsContent value="deals" className="min-h-0 flex-1"><Deals deals={dl} reg={reg} onPick={setFocus} /></TabsContent>
            <TabsContent value="balances" className="min-h-0 flex-1"><Balances balances={bal} reg={reg} currency={currency} /></TabsContent>
            <TabsContent value="journals" className="min-h-0 flex-1"><Journals recs={recs} reg={reg} /></TabsContent>
          </Tabs>
        </aside>
      </main>
    </div>
  )
}
