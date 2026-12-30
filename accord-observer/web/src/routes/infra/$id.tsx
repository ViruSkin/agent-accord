// One of those who run the world: what it does right now, message by message.
import { useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { clock } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { MessageView } from '#/components/app/under-hood'
import { DealCard } from '#/components/world/deal-card'
import { actsAs, done, kindOf, ofKind } from '#/lib/backstage'
import { describe } from '#/lib/labels'
import type { Msg } from '#/lib/store'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/infra/$id')({ component: Page })
const NOISE = /^(accord\.log\.|chain\.(balance|bank)|accreditor\.anchor|indexer\.schema|device\.watch)/
interface Case { at: string; no: string; deal: string; alone: number; opened: number; true: boolean; by: string[] }

function Page() {
  const { id } = Route.useParams(), { store } = useWorld(), [sel, setSel] = useState<string | null>(null)
  const p = store.registry.participants.find(x => x.id === id), k = p && kindOf(p.role)
  if (!p || !k) return <NotFound what="This participant" />
  const me = actsAs(p), feed: Msg[] = []
  for (let i = store.msgList.length - 1; i >= 0 && feed.length < 24; i--) { const m = store.msgList[i]!; if ((m.env.from === me || m.env.to === me) && !NOISE.test(m.env.type)) feed.push(m) }
  const chosen = feed.find(m => m.key === sel) ?? feed[0]
  const deals = store.orderList.filter(o => Object.values(o.roles).includes(me)), cases = (p.profile?.cases as Case[] | undefined) ?? []
  const records = store.records.filter(r => r.author === me).slice(-12).reverse(), trusted = store.registry.participants.filter(x => x.passport === p.did)
  const others = ofKind(store, p.role).filter(x => x.id !== id)
  const card = 'min-w-0 rounded-2xl border bg-white p-5 shadow-sm'
  return (
    <Shell wide title={<>{k.icon} {p.name}</>} subtitle={<><Link to="/backstage" hash={k.role} className="text-indigo-700 hover:underline">{k.name}</Link>: {k.does.toLowerCase()}</>}>
      <div className="space-y-6">
        <div className={cn(card, 'grid gap-5 lg:grid-cols-2')}>
          <div><h2 className="font-semibold">Its job</h2><p className="mt-1 text-sm leading-relaxed text-slate-700">{k.job}</p></div>
          <div><h2 className="font-semibold">What it cannot do</h2><p className="mt-1 text-sm leading-relaxed text-slate-700">{k.cannot}</p></div>
          <dl className="flex flex-wrap gap-x-10 gap-y-3 border-t pt-4 lg:col-span-2">{k.counts.map(([l, keys]) => <div key={l}><dd className="text-3xl font-bold tabular-nums">{done(store, [p], keys).toLocaleString('en-US')}</dd><dt className="text-xs text-slate-500">{l}</dt></div>)}</dl>
          {p.role === 'ledger' ? <p className="text-sm text-slate-700 lg:col-span-2">Every record it keeps is open: <Link to="/chain" className="text-indigo-700 hover:underline">look at the blockchain</Link>. In this demonstration one computer checks the blocks; in life there are many, and more than two thirds of them have to agree.</p> : null}
        </div>
        {p.role === 'auditor' ? <div className={card}>
          <h2 className="text-lg font-semibold">Warrants</h2><p className="mb-3 text-sm text-slate-500">Each is for one deal. All the rest stay closed.</p>
          {cases.length ? <ul className="divide-y text-sm">{cases.map(c => <li key={c.no} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5">
            <span className="min-w-0"><b>{c.no}</b>, a tax check of <Link to="/deal/$id" params={{ id: c.deal }} className="text-indigo-700 hover:underline">one deal</Link><span className="block text-slate-600">{c.by[0]} alone opened {c.alone}. Together with {c.by[1]}: {c.opened} operations{c.true ? ', all match the blockchain' : ''}.</span></span><span className="text-xs text-slate-500">{clock(c.at)}</span></li>)}</ul>
            : <p className="text-sm text-slate-600">No warrant yet. The court asks for a deal now and then.</p>}
        </div> : null}
        {p.role !== 'ledger' ? <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <div className={card}>
            <h2 className="text-lg font-semibold">What it is doing</h2><p className="mb-3 text-sm text-slate-500">The latest messages. Click one to read it as it was sent.</p>
            {feed.length ? <ul className="space-y-0.5">{feed.map(m => <li key={m.key}><button onClick={() => setSel(m.key)} className={cn('flex w-full items-start gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-slate-100', chosen?.key === m.key && 'bg-indigo-50 ring-1 ring-indigo-200')}>
              <span aria-label={m.env.from === me ? 'sent' : 'received'} className="shrink-0 text-slate-400">{m.env.from === me ? '→' : '←'}</span>
              <span className="min-w-0 flex-1">{m.env.from === me ? <>To <b>{store.name(m.env.to)}</b>: </> : <><b>{store.name(m.env.from)}</b> </>}{describe(m.env)}</span>
              <span className="shrink-0 pt-0.5 text-[11px] tabular-nums text-slate-400">{clock(m.at)}</span></button></li>)}</ul> : <p className="text-sm text-slate-600">Nothing yet.</p>}
          </div>
          <div className="lg:sticky lg:top-16">{chosen ? <MessageView m={chosen} viewer={null} /> : null}</div>
        </div> : null}
        {trusted.length ? <div className={card}><h2 className="text-lg font-semibold">Whose documents it has checked</h2><p className="mb-3 text-sm text-slate-500">The demonstration knows it. In life the list is not public.</p><div className="flex flex-wrap gap-2">{trusted.map(x => <span key={x.did} className="rounded-full bg-slate-100 px-3 py-1 text-sm">{x.name}</span>)}</div></div> : null}
        {records.length ? <div className={card}><h2 className="text-lg font-semibold">Its public journal</h2><p className="mb-3 text-sm text-slate-500">What it has signed for everybody to see.</p>
          <ul className="space-y-1.5">{records.map(r => { const b = r.body as Record<string, unknown>; return <li key={r.seq}><details className="rounded-lg border px-3 py-2 text-sm"><summary className="cursor-pointer"><span className="font-medium">{RECORD[r.type] ?? r.type}</span>{typeof b.name === 'string' ? ': ' + b.name : ''}</summary><pre className="mt-2 max-h-72 overflow-auto rounded bg-slate-50 p-2 font-mono text-[11px]">{JSON.stringify(b, null, 2)}</pre></details></li> })}</ul></div> : null}
        {deals.length ? <div><h2 className="mb-3 text-lg font-semibold">Deals it takes part in</h2><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{deals.slice(0, 12).map(o => <DealCard key={o.key} store={store} o={o} />)}</div></div> : null}
        {others.length ? <div><h2 className="mb-3 text-lg font-semibold">Others who do the same</h2><div className="flex flex-wrap gap-2">{others.map(x => <Link key={x.did} to="/infra/$id" params={{ id: x.id }} className="rounded-full border bg-white px-3.5 py-1.5 text-sm transition hover:border-indigo-300">{x.name}</Link>)}</div></div> : null}
      </div>
    </Shell>
  )
}
const RECORD: Record<string, string> = { 'accord.accreditation': 'Accredited a verifier', 'accord.accreditation.arbiter': 'Accredited an arbiter', 'accord.schema': 'What it searches by', 'audit.disclosed': 'Opened a deal under a warrant', 'accord.storage': 'Where its copies are' }
