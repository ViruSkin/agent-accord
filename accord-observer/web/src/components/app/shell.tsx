// Page frame: who we are looking through, a switcher to anyone else, and the live status.
import { Link } from '@tanstack/react-router'
import { Badge } from '#/components/ui/badge'
import { Picker } from '#/components/app/picker'
import { useWorld } from '#/hooks/use-world'
import { KINDS } from '#/lib/backstage'
import type { ParticipantInfo } from '#/lib/types'

/** Those who run the world itself; everybody else has a screen. */
const INFRA = KINDS.map(k => k.role)
const OWN: Record<string, string> = { buyer: '/buyer/', shop: '/shop/', carrier: '/courier/', device: '/device/', purse: '/purse/' }
/** The services of all the spheres besides shopping: one common screen for everybody. */
export const isService = (role: string) => !INFRA.includes(role) && !(role in OWN) && role !== 'person'
export const pathOf = (p: ParticipantInfo) => p.role in OWN ? OWN[p.role] + p.id : INFRA.includes(p.role) ? '/infra/' + p.id : '/who/' + p.id

const GROUPS: [(role: string) => boolean, string][] = [[r => r === 'buyer' || r === 'person', 'People'], [r => r === 'purse', 'Common purses'], [r => r === 'device', 'Things'], [r => r === 'shop', 'Shops'], [r => r === 'carrier', 'Delivery'], [isService, 'Services'], [r => INFRA.includes(r), 'Who makes it work']]

export function Shell({ me, title, subtitle, children, wide, bare }: { me?: ParticipantInfo; /** The page has a heading of its own. */ bare?: boolean; title?: React.ReactNode; subtitle?: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
  const { store, status, replay } = useWorld()
  const ps = store.registry.participants
  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-white text-foreground">
      <header className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
        <div className={(wide ? 'max-w-7xl' : 'max-w-6xl') + ' mx-auto flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2'}>
          <Link to="/" className="font-semibold tracking-tight">Agent Accord <span className="text-muted-foreground">· {store.registry.world?.name ?? 'demo'}</span></Link>
          <Badge variant={status === 'live' ? 'default' : 'secondary'} className="text-[10px]">{replay ? 'replay' : status === 'live' ? '● live' : status}</Badge>
          <nav className="order-last flex w-full gap-1 overflow-x-auto text-sm md:order-none md:ml-3 md:w-auto">
            {([['/', 'Live'], ['/try', 'Try it yourself'], ['/deals', 'Deals'], ['/backstage', 'Who makes it work'], ['/chain', 'Blockchain'], ['/news', 'News'], ['/network', 'Messages']] as const).map(([to, t]) => <Link key={to} to={to} activeOptions={{ exact: true, includeSearch: false }} activeProps={{ className: 'bg-indigo-50 font-medium text-indigo-700' }} className="rounded-lg px-2.5 py-1 text-slate-600 hover:bg-slate-100">{t}</Link>)}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <Picker me={me} pathOf={pathOf} groups={GROUPS.map(([ok, label]) => ({ label, list: ps.filter(p => ok(p.role)) }))} />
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
