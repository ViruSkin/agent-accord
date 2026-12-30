// News as facts: who said what, who has confirmed it from their own source, who only retold it, and every correction with what was there before.
import { useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { clock } from '#/components/app/bits'
import { Shell } from '#/components/app/shell'
import { fmt } from '#/lib/store'
import type { Did } from '#/lib/types'

export const Route = createFileRoute('/news')({ component: News })

interface Rec { id: string; author: Did; type: string; at: string; body: Record<string, any>; raw: unknown }
interface Event { key: string; at: string; place: string; topic: string; lines: { author: Did; retold: boolean; versions: Rec[] }[]; checks: Rec[] }

function News() {
  const { store } = useWorld(), [raw, setRaw] = useState<string | null>(null)
  const recs: Rec[] = store.records.filter(r => r.type.startsWith('news.') || r.type === 'response.check').map(r => ({ id: r.author + r.seq, author: r.author, type: r.type, at: r.at, body: r.body as Record<string, any>, raw: r }))
  const events = new Map<string, Event>()
  for (const r of recs) if (r.type === 'news.fact') {
    const key = `${r.body.kind} ${r.body.place} ${r.body.happened_at}`
    let e = events.get(key)
    if (!e) events.set(key, e = { key, at: r.at, place: String(r.body.place ?? ''), topic: String(r.body.topics?.[0] ?? ''), lines: [], checks: [] })
    const l = e.lines.find(x => x.author === r.author)
    if (l) l.versions.push(r); else e.lines.push({ author: r.author, retold: !!r.body.based_on?.length, versions: [r] })
  }
  // a dispute names the author it is about: it belongs to the latest event of that author before it
  for (const r of recs) if (r.type === 'response.check') [...events.values()].filter(e => e.at <= r.at && e.lines[0]?.author === r.body.about_author).at(-1)?.checks.push(r)
  const list = [...events.values()].reverse(), stories = recs.filter(r => r.type === 'news.story').reverse()
  const who = (d: Did) => { const p = store.registry.participants.find(x => x.did === d); return p ? <Link to="/who/$id" params={{ id: p.id }} className="font-medium hover:text-indigo-700">{p.name}</Link> : <span className="font-medium">{store.name(d)}</span> }
  const signed = (r: Rec) => <><button onClick={() => setRaw(raw === r.id ? null : r.id)} aria-expanded={raw === r.id} className="text-xs text-indigo-700 hover:underline">signed record</button>{raw === r.id ? <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-slate-50 p-3 font-mono text-[11px]">{JSON.stringify(r.raw, null, 2)}</pre> : null}</>
  return (
    <Shell wide title="News" subtitle="No platform picks what you see. Newsrooms sign facts in their own journals, and a person’s agent puts the feed together and counts who really knows it.">
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <ul className="space-y-4">{list.map(e => {
          const own = e.lines.filter(l => !l.retold).length, top = e.lines[0]!, last = top.versions.at(-1)!
          return (
            <li key={e.key} className="rounded-2xl border bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500"><span>{e.place}, {e.topic}</span><span className="tabular-nums">{clock(e.at)}</span></div>
              <h2 className="mt-1 text-lg font-semibold leading-snug">{last.body.what}</h2>
              <div className="mt-2 flex flex-wrap gap-2 text-xs font-medium">
                <span className={'rounded-full px-2.5 py-1 ' + (own > 1 ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800')}>{own > 1 ? `${own} independent sources` : 'one source so far'}</span>
                {top.versions.length > 1 ? <span className="rounded-full bg-sky-100 px-2.5 py-1 text-sky-800">corrected</span> : null}
                {e.checks.length ? <span className="rounded-full bg-red-100 px-2.5 py-1 text-red-800">was disputed</span> : null}
              </div>
              <ul className="mt-4 space-y-3 border-t pt-3 text-sm">
                {e.lines.map(l => l.versions.map((v, i) => <li key={v.id}>
                  {who(l.author)} <span className="text-slate-500">{i ? `corrected it: ${v.body.note}` : l.retold ? 'only retells it, this does not count' : l === top ? 'reported' : 'confirms from its own source'}</span>
                  <p className={i < l.versions.length - 1 ? 'text-slate-500 line-through' : 'text-slate-800'}>{v.body.what}</p>{signed(v)}
                </li>))}
                {e.checks.map(c => <li key={c.id}>{who(c.author)} <span className="text-red-700">disputes it</span><p className="text-slate-800">{c.body.text}</p>{signed(c)}</li>)}
              </ul>
            </li>
          )
        })}{!list.length ? <li className="text-sm text-slate-600">No news yet: the newsrooms join the world a few minutes after it starts.</li> : null}</ul>
        <div className="space-y-6">
          <section className="rounded-2xl border bg-white p-5 shadow-sm"><h2 className="text-lg font-semibold">Long stories</h2><p className="mb-3 mt-0.5 text-sm text-slate-500">The beginning is free. The agent buys the rest straight from the newsroom.</p>
            {stories.length ? <ul className="space-y-4 text-sm">{stories.map(r => <li key={r.id}><div className="font-medium">{r.body.title}</div><p className="text-slate-700">{r.body.text}</p><div className="mt-1 text-xs text-slate-500">{who(r.author)}{r.body.price ? `, ${fmt(r.body.price.amount, r.body.price.currency)}` : ', free'}</div></li>)}</ul> : <p className="text-sm text-slate-600">None yet.</p>}
          </section>
          <section className="rounded-2xl border bg-white p-5 text-sm leading-relaxed shadow-sm"><h2 className="text-lg font-semibold">Why it is hard to lie here</h2>
            <p className="mt-2 text-slate-700">Every line is signed by its newsroom, so nobody can deny their words. A correction stands beside the old version. A retelling is marked and does not make a rumour look confirmed.</p></section>
        </div>
      </div>
    </Shell>
  )
}
