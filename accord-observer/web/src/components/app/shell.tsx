// Page frame: who we are looking through, a switcher to anyone else, and the live status.
import { Link, useNavigate } from '@tanstack/react-router'
import { Badge } from '#/components/ui/badge'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '#/components/ui/select'
import { useWorld } from '#/hooks/use-world'
import type { ParticipantInfo } from '#/lib/types'

/** Those of the other spheres: one common screen for everybody. */
export const SERVICES = ['driver', 'kitchen', 'courier', 'salon', 'rental', 'cinema', 'parking', 'workshop']
const MEMBERS = ['person', ...SERVICES]
export const pathOf = (p: ParticipantInfo) => p.role === 'buyer' ? '/buyer/' + p.id : p.role === 'shop' ? '/shop/' + p.id : p.role === 'carrier' ? '/courier/' + p.id : p.role === 'device' ? '/device/' + p.id : MEMBERS.includes(p.role) ? '/who/' + p.id : '/network'

const GROUPS: [string[], string][] = [[['buyer', 'person'], 'People'], [['device'], 'Things'], [['shop'], 'Shops'], [['carrier'], 'Delivery'], [SERVICES, 'Services']]

export function Shell({ me, title, subtitle, children, wide, bare }: { me?: ParticipantInfo; /** The page has a heading of its own. */ bare?: boolean; title?: React.ReactNode; subtitle?: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
  const { store, status, replay } = useWorld()
  const nav = useNavigate()
  const ps = store.registry.participants
  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-white text-foreground">
      <header className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
        <div className={(wide ? 'max-w-7xl' : 'max-w-6xl') + ' mx-auto flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2'}>
          <Link to="/" className="font-semibold tracking-tight">Agent Accord <span className="text-muted-foreground">· {store.registry.world?.name ?? 'demo'}</span></Link>
          <Badge variant={status === 'live' ? 'default' : 'secondary'} className="text-[10px]">{replay ? 'replay' : status === 'live' ? '● live' : status}</Badge>
          <nav className="order-last flex w-full gap-1 overflow-x-auto text-sm md:order-none md:ml-3 md:w-auto">
            {([['/', 'Live'], ['/deals', 'Deals'], ['/chain', 'Blockchain'], ['/network', 'Messages']] as const).map(([to, t]) => <Link key={to} to={to} activeOptions={{ exact: true, includeSearch: false }} activeProps={{ className: 'bg-indigo-50 font-medium text-indigo-700' }} className="rounded-lg px-2.5 py-1 text-slate-600 hover:bg-slate-100">{t}</Link>)}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden text-xs text-muted-foreground sm:inline">View as</span>
            <Select value={me?.did ?? ''} onValueChange={v => { if (v === 'network') void nav({ to: '/network' }); else { const p = ps.find(x => x.did === v); if (p) void nav({ to: pathOf(p) }) } }}>
              <SelectTrigger className="h-8 w-36 sm:w-52"><SelectValue placeholder="Choose…" /></SelectTrigger>
              <SelectContent>
                {GROUPS.map(([roles, label]) => (
                  <SelectGroup key={label}><SelectLabel>{label}</SelectLabel>
                    {ps.filter(p => roles.includes(p.role)).map(p => <SelectItem key={p.did} value={p.did}>{p.name}</SelectItem>)}
                  </SelectGroup>
                ))}
                <SelectGroup><SelectLabel>Behind the scenes</SelectLabel><SelectItem value="network">Network — all messages</SelectItem></SelectGroup>
              </SelectContent>
            </Select>
          </div>
        </div>
      </header>
      <main className={(wide ? 'max-w-7xl' : 'max-w-6xl') + ' mx-auto px-4 py-5'}>
        {bare ? null : <div className="mb-5">
          <h1 className="text-2xl font-bold tracking-tight md:text-3xl">{title}</h1>
          {subtitle ? <div className="mt-1 max-w-3xl text-sm text-muted-foreground md:text-base">{subtitle}</div> : null}
        </div>}
        {children}
      </main>
    </div>
  )
}

export function NotFound({ what }: { what: string }) {
  const { store } = useWorld()
  return <Shell title={store.registry.participants.length ? what + ' not found' : 'Connecting to the world…'}><p className="text-sm text-muted-foreground">{store.registry.participants.length ? 'It may not exist in this world.' : 'Waiting for the observer hub (bun run sim).'}</p></Shell>
}
