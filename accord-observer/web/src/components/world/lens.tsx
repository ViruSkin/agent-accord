// Whose eyes: the same deal as a stranger, as each side and as this demonstration sees it.
import type { ChainDeal, Order, WorldStore } from '#/lib/store'
import type { Did } from '#/lib/types'
import { role } from '#/lib/words'
import { cn } from '#/lib/utils'

/** 'all' — everything (only the demonstration can), 'stranger' — somebody outside, otherwise a role of the deal. */
export type Lens = string
export const didOf = (o: Order | undefined, d: ChainDeal | undefined, r: string): Did | undefined => o?.roles[r] ?? d?.who[r]

export function LensBar({ lens, set, roles, name }: { lens: Lens; set: (l: Lens) => void; roles: string[]; name: (r: string) => string }) {
  const b = (l: Lens, icon: string, label: string, sub: string) => (
    <button key={l} onClick={() => set(l)} aria-pressed={lens === l} className={cn('flex min-w-0 items-center gap-2 rounded-xl border px-3 py-2 text-left transition', lens === l ? 'border-indigo-500 bg-indigo-600 text-white shadow-md shadow-indigo-200' : 'bg-white hover:border-indigo-300')}>
      <span className="text-lg leading-none">{icon}</span>
      <span className="min-w-0"><span className="block text-sm font-semibold leading-tight">{label}</span><span className={cn('block max-w-36 truncate text-[11px] leading-tight', lens === l ? 'text-indigo-100' : 'text-slate-500')}>{sub}</span></span>
    </button>
  )
  return (
    <div>
      <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">Whose eyes to look through</div>
      <div className="flex flex-wrap gap-2">
        {b('all', '🔍', 'Everything', 'only this demo can')}
        {b('stranger', '🕶️', 'A stranger', 'reads the blockchain')}
        {roles.map(r => b(r, role(r).icon, role(r).name, name(r)))}
      </div>
    </div>
  )
}
export const Lock = ({ children = 'hidden' }: { children?: React.ReactNode }) => <span className="inline-flex items-center gap-1 rounded-md bg-slate-200/80 px-1.5 py-0.5 text-[11px] font-medium text-slate-500">🔒 {children}</span>

/** A name through a lens: a stranger sees only the one-time key. */
export function nameThrough(store: WorldStore, lens: Lens, o: Order | undefined, d: ChainDeal | undefined, r: string): string {
  if (lens === 'stranger') return d?.keys[r] ? 'key …' + d.keys[r]!.slice(-5) : 'nobody knows'
  const did = didOf(o, d, r)
  return did ? store.name(did) : r === 'arbiter' ? 'drawn by lot if needed' : role(r).name
}
