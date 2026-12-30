// Page frame: who we are looking through, a switcher to anyone else, and the live status.
import { Link, useNavigate } from '@tanstack/react-router'
import { Badge } from '#/components/ui/badge'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '#/components/ui/select'
import { useWorld } from '#/hooks/use-world'
import type { ParticipantInfo } from '#/lib/types'

export const pathOf = (p: ParticipantInfo) => p.role === 'buyer' ? '/buyer/' + p.id : p.role === 'shop' ? '/shop/' + p.id : p.role === 'carrier' ? '/courier/' + p.id : p.role === 'device' ? '/device/' + p.id : '/network'

const GROUPS: [string, string][] = [['buyer', 'People'], ['device', 'Things'], ['shop', 'Shops'], ['carrier', 'Delivery']]

export function Shell({ me, title, subtitle, children, wide }: { me?: ParticipantInfo; title: React.ReactNode; subtitle?: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
  const { store, status, replay } = useWorld()
  const nav = useNavigate()
  const ps = store.registry.participants
  return (
    <div className="min-h-screen bg-muted/30 text-foreground">
      <header className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
        <div className={(wide ? 'max-w-7xl' : 'max-w-6xl') + ' mx-auto flex items-center gap-3 px-4 py-2'}>
          <Link to="/" className="font-semibold tracking-tight">Agent Accord <span className="text-muted-foreground">· {store.registry.world?.name ?? 'demo'}</span></Link>
          <Badge variant={status === 'live' ? 'default' : 'secondary'} className="text-[10px]">{replay ? 'replay' : status === 'live' ? '● live' : status}</Badge>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden text-xs text-muted-foreground sm:inline">View as</span>
            <Select value={me?.did ?? 'network'} onValueChange={v => { if (v === 'network') void nav({ to: '/network' }); else { const p = ps.find(x => x.did === v); if (p) void nav({ to: pathOf(p) }) } }}>
              <SelectTrigger className="h-8 w-64"><SelectValue placeholder="Choose…" /></SelectTrigger>
              <SelectContent>
                {GROUPS.map(([role, label]) => (
                  <SelectGroup key={role}><SelectLabel>{label}</SelectLabel>
                    {ps.filter(p => p.role === role).map(p => <SelectItem key={p.did} value={p.did}>{p.name}</SelectItem>)}
                  </SelectGroup>
                ))}
                <SelectGroup><SelectLabel>Behind the scenes</SelectLabel><SelectItem value="network">Network — all messages</SelectItem></SelectGroup>
              </SelectContent>
            </Select>
          </div>
        </div>
      </header>
      <main className={(wide ? 'max-w-7xl' : 'max-w-6xl') + ' mx-auto px-4 py-5'}>
        <div className="mb-4">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {subtitle ? <div className="mt-0.5 text-sm text-muted-foreground">{subtitle}</div> : null}
        </div>
        {children}
      </main>
    </div>
  )
}

export function NotFound({ what }: { what: string }) {
  const { store } = useWorld()
  return <Shell title={store.registry.participants.length ? what + ' not found' : 'Connecting to the world…'}><p className="text-sm text-muted-foreground">{store.registry.participants.length ? 'It may not exist in this world.' : 'Waiting for the observer hub (bun run sim).'}</p></Shell>
}
