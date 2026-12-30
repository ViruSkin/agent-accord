// The blockchain on its own: every block as it is decided, every operation in plain words.
import { createFileRoute } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { Shell } from '#/components/app/shell'
import { at, BlockStrip, hash, TxView } from '#/components/world/chain'
import { explain } from '#/lib/words'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/chain')({ validateSearch: (s: Record<string, unknown>): { block?: number } => (Number(s.block) > 0 ? { block: Number(s.block) } : {}), component: Chain })

function Chain() {
  const { store } = useWorld()
  const { block } = Route.useSearch(), nav = Route.useNavigate()
  const all = store.blocks, recent = [...all].slice(-40).reverse(), b = all.find(x => x.height === block) ?? recent.find(x => x.txs.length) ?? recent[0]
  const pick = (h: number) => void nav({ search: { block: h }, resetScroll: false })
  const open = [...store.chainDeals.values()].filter(d => !d.closed).length
  return (
    <Shell wide title="The blockchain" subtitle="A common book of records which nobody can rewrite. The network itself locks the money of deals and pays it out by their conditions. It does not know the sums, the people or the goods, and still nobody can cheat it.">
      {!b ? <p className="text-sm text-slate-500">Waiting for the first block…</p> : <div className="space-y-6">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {([['Height', '#' + (recent[0]?.height ?? 0), 'blocks since the world has started'], ['Deals open now', open, 'their money is locked'], ['Fee', '฿0', 'operations are free'], ['Final in', 'one block', 'no waiting, no rollbacks']] as const).map(([k, v, s]) =>
            <div key={k} className="rounded-2xl border bg-white p-4 shadow-sm"><div className="text-xs text-slate-500">{k}</div><div className="mt-0.5 text-2xl font-bold tabular-nums tracking-tight">{v}</div><div className="text-xs text-slate-500">{s}</div></div>)}
        </div>
        <BlockStrip blocks={recent} sel={b.height} pick={pick} />
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <div className="overflow-hidden rounded-2xl border bg-white shadow-sm">
            <div className="border-b px-4 py-3 font-semibold">Latest records</div>
            <ul className="max-h-[640px] divide-y overflow-y-auto">{[...all].slice(-150).reverse().map(x => {
              const e = x.txs[0] ? explain(x.txs[0]) : null
              return <li key={x.height}><button onClick={() => pick(x.height)} className={cn('flex w-full items-center gap-3 px-4 py-2 text-left text-sm hover:bg-slate-50', x.height === b.height && 'bg-indigo-50')}>
                <span className="w-12 shrink-0 font-mono text-xs text-indigo-700">#{x.height}</span><span className="text-lg leading-none">{e?.icon ?? '⏰'}</span><span className="min-w-0 flex-1 truncate">{e?.title ?? 'A deadline has come: the network acts by itself'}{x.txs.length > 1 ? ` and ${x.txs.length - 1} more` : ''}</span><span className="shrink-0 text-[11px] tabular-nums text-slate-400">{at(x.time)}</span>
              </button></li>
            })}</ul>
          </div>
          <div className="space-y-4 lg:sticky lg:top-16">
            <div className="rounded-2xl bg-slate-900 p-4 text-sm text-slate-200 shadow-sm">
              <div className="flex items-baseline justify-between"><span className="text-lg font-semibold text-white">Block #{b.height}</span><span className="text-xs text-slate-400">{at(b.time)}</span></div>
              <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
                <dt className="text-slate-400">Its fingerprint</dt><dd className="font-mono">{hash(b.id, 24)}</dd>
                <dt className="text-slate-400">The block before</dt><dd>{b.height > 1 ? <button className="font-mono text-indigo-300 hover:underline" onClick={() => pick(b.height - 1)}>{hash(b.prev, 24)}</button> : '—'}</dd>
                <dt className="text-slate-400">State of everything</dt><dd className="font-mono">{hash(b.state, 24)}</dd>
                <dt className="text-slate-400">Common lot</dt><dd className="font-mono">{hash(b.random, 24)}</dd>
              </dl>
              <p className="mt-3 text-xs leading-relaxed text-slate-400">Every block carries the fingerprint of the one before it. Change one letter in an old record, and all the fingerprints after it stop matching. The common lot is a random number nobody can choose: arbiters are drawn by it.</p>
            </div>
            {b.txs.map(t => <TxView key={t.id} store={store} tx={t} block={b.height} />)}
            {!b.txs.length ? <div className="rounded-2xl border bg-white p-4 text-sm shadow-sm">⏰ Nobody has sent anything. A deadline from some deal has come, and the network has done by itself what its conditions say.</div> : null}
          </div>
        </div>
      </div>}
    </Shell>
  )
}
