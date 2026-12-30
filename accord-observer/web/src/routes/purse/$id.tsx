// The screen of a common purse.
import { createFileRoute, Link } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { clock } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { motionState, purseFrom, Votes } from '#/components/world/purse'
import { fmt } from '#/lib/store'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/purse/$id')({ component: Page })

const Box = ({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) => (
  <section className="min-w-0 rounded-2xl border bg-white p-5 shadow-sm"><h2 className="text-lg font-semibold">{title}</h2><p className="mb-4 mt-0.5 text-sm text-slate-500">{hint}</p>{children}</section>
)

function Page() {
  const { id } = Route.useParams(), { store } = useWorld(), p = store.registry.participants.find(x => x.id === id && x.role === 'purse')
  if (!p) return <NotFound what="The purse" />
  const x = purseFrom(p), all = x.members.reduce((s, m) => s + m.put, 0)
  return (
    <Shell me={p} wide title={<>{x.icon} {x.name}</>} subtitle={x.description}>
      <div className="mb-6 rounded-2xl bg-gradient-to-br from-pink-600 to-indigo-700 p-6 text-white shadow-lg">
        <div className="text-sm text-pink-100">In the common purse</div>
        <div className="mt-1 text-4xl font-bold tabular-nums">{fmt(x.balance, x.currency)}</div>
        <p className="mt-3 max-w-2xl text-sm text-pink-50">No bank and no treasurer holds this money. It lies in the network, and the network lets it out only by the rules below. A stranger sees neither the sum nor the people.</p>
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Box title="Who is in it" hint="How much each has put in so far.">
          <ul className="space-y-3">{x.members.map(m => { const w = store.registry.participants.find(y => y.did === m.did); return (
            <li key={m.did}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                {w ? <Link to="/who/$id" params={{ id: w.id }} className="truncate font-medium hover:text-indigo-700">{m.name}</Link> : <span className="truncate font-medium">{m.name}</span>}
                <span className="shrink-0 tabular-nums">{fmt(m.put, x.currency)}{m.share === undefined ? '' : <span className="text-slate-500"> · {m.share}% of the votes</span>}</span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-100"><div className="h-full rounded-full bg-pink-500" style={{ width: `${all ? m.put * 100 / all : 0}%` }} /></div>
            </li>) })}</ul>
        </Box>
        <Box title="The rules" hint="Everybody has signed them, and the network checks them at every payment.">
          <ul className="space-y-2 text-sm">{x.rules.map(r => <li key={r} className="rounded-xl bg-slate-50 px-3 py-2">{r}</li>)}</ul>
        </Box>
        {x.motions.length ? <Box title="Votes" hint="When there are enough votes, the decision comes into force by itself.">
          <ul className="space-y-4">{x.motions.map((m, i) => <li key={i} className="border-b pb-4 last:border-0 last:pb-0">
            <div className="mb-2 flex items-center justify-between gap-3 text-sm"><span className="font-medium">🗳️ {m.title}</span><span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', motionState(m.state)[1])}>{motionState(m.state)[0]}</span></div>
            <Votes votes={m.votes} open={m.state === 'open'} />
            <div className="mt-2 text-xs text-slate-500">{m.yes} for{/^0/.test(m.no) ? '' : `, ${m.no} against`} · proposed by {m.by}</div>
          </li>)}</ul>
        </Box> : null}
        {x.asks.length ? <Box title="Asked for permission" hint="It was above the limit of one person, so somebody else had to agree.">
          <ul className="space-y-2 text-sm">{x.asks.map(a => <li key={a.at} className="flex items-start justify-between gap-3 rounded-xl bg-slate-50 px-3 py-2"><span>🙋 {a.who}: “{a.title}”<br /><span className="text-slate-500">{a.ok ? '👍' : '👎'} {a.by}</span></span><span className="shrink-0 text-xs text-slate-500">{clock(a.at)}</span></li>)}</ul>
        </Box> : null}
        <Box title="The common book" hint="Every member has the same one. Open a purchase to see the whole deal.">
          {x.entries.length ? <ul className="divide-y text-sm">{x.entries.map((e, i) => {
            const row = <><span className="min-w-0"><span className="block truncate font-medium">{e.kind === 'put' ? '➕' : '🧾'} {e.title}</span><span className="text-xs text-slate-500">{e.by} · {clock(e.at)}{e.outcome === 'returned' ? ' · came back' : ''}</span></span><span className={cn('shrink-0 font-medium tabular-nums', e.kind === 'put' && 'text-emerald-700')}>{e.kind === 'put' ? '+' : '−'}{fmt(e.amount, x.currency)}</span></>
            return <li key={i}>{e.deal && store.order(e.deal) ? <Link to="/deal/$id" params={{ id: e.deal }} className="flex items-center justify-between gap-3 py-2.5 hover:text-indigo-700">{row}</Link> : <div className="flex items-center justify-between gap-3 py-2.5">{row}</div>}</li>
          })}</ul> : <p className="text-sm text-slate-500">Nothing yet.</p>}
        </Box>
      </div>
    </Shell>
  )
}
