// Cards of those who run the world, and the strip of those who stood behind one deal.
import { Link } from '@tanstack/react-router'
import type { ChainDeal, Order, WorldStore } from '#/lib/store'
import { done, KINDS, kindOf, ofKind } from '#/lib/backstage'
import type { ParticipantInfo } from '#/lib/types'

export function KindCards({ store }: { store: WorldStore }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">{KINDS.map(k => {
      const ps = ofKind(store, k.role), [label, keys] = k.counts[0]!
      return (
        <Link key={k.role} to="/backstage" hash={k.role} className="flex min-w-0 flex-col rounded-2xl border bg-white p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-300 hover:shadow-md">
          <span className="text-2xl">{k.icon}</span>
          <span className="mt-2 font-semibold">{k.name}</span>
          <span className="mt-0.5 text-sm text-slate-600">{k.does}</span>
          <span className="mt-auto pt-3 text-xs text-slate-500"><b className="text-base font-bold tabular-nums text-slate-900">{done(store, ps, keys).toLocaleString('en-US')}</b> {label}</span>
        </Link>
      )
    })}</div>
  )
}

/** Who has made this deal possible, and what each of them did for it. */
export function BehindDeal({ store, o, d }: { store: WorldStore; o: Order; d: ChainDeal | undefined }) {
  const ps = store.registry.participants, by = (did: string | undefined) => ps.find(p => p.did === did)
  const customer = o.roles[String(d?.plan.payer ?? 'buyer')] ?? o.roles.buyer ?? Object.values(o.roles)[0], sides = Object.values(o.roles), t = Date.parse(o.createdAt)
  const rows: { p: ParticipantInfo; text: string }[] = []
  const add = (p: ParticipantInfo | undefined, text: string) => { if (p && !rows.some(r => r.p.did === p.did)) rows.push({ p, text }) }
  for (const m of store.msgList) if (m.env.type === 'indexer.search' && m.env.from === customer && Date.parse(m.at) <= t && t - Date.parse(m.at) < 600_000) add(by(m.env.to), 'answered the search')
  for (const v of new Set(sides.map(s => by(s)?.passport))) if (v) add(by(v), 'checked ' + sides.filter(s => by(s)?.passport === v).map(s => store.name(s)).join(', '))
  if (d) {
    add(ps.find(p => p.id === 'bank'), 'put the money on the network')
    add(ps.find(p => p.role === 'ledger'), d.closed ? 'kept the money and paid it out' : 'keeps the money locked')
  }
  for (const s of sides) { const p = by(s); if (p?.role === 'arbiter') add(p, d?.facts.some(f => f.role === 'arbiter') ? 'ruled on the dispute' : 'is ready to judge, was not needed'); if (p?.role === 'insurer') add(p, p.id === 'guarantee-fund' ? 'guaranteed the deposit' : p.id === 'policy-insurer' ? 'gave the insurance' : 'insured the goods') }
  const opened = ps.filter(p => p.role === 'auditor' && ((p.profile?.cases as { deal: string }[] | undefined) ?? []).some(c => c.deal === o.id))
  if (opened.length) add(opened[0], 'opened this deal under a warrant'); else if (d) add(ps.find(p => p.role === 'auditor'), 'could open it, but only with another authority and a warrant')
  if (!rows.length) return null
  const lot = !!d && JSON.stringify(d.plan).includes('"arbiter"') && !rows.some(r => r.p.role === 'arbiter')
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{rows.map(({ p, text }) => (
      <Link key={p.did} to="/infra/$id" params={{ id: p.id }} className="flex min-w-0 items-start gap-3 rounded-xl border bg-white p-3 text-sm transition hover:border-indigo-300 hover:shadow-sm">
        <span className="text-xl">{kindOf(p.role)?.icon}</span><span className="min-w-0"><span className="block font-medium">{p.name}</span><span className="block text-xs text-slate-600">{text}</span></span>
      </Link>
    ))}{lot ? <Link to="/backstage" hash="arbiter" className="flex min-w-0 items-start gap-3 rounded-xl border border-dashed bg-white p-3 text-sm transition hover:border-indigo-300"><span className="text-xl">⚖️</span><span className="min-w-0"><span className="block font-medium">An arbiter</span><span className="block text-xs text-slate-600">is drawn by lot only if there is a dispute</span></span></Link> : null}</div>
  )
}
