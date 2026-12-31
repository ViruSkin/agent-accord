// Try it yourself: the visitor gets an agent of their own for half an hour, says what they need, confirms, opens the door and decides.
import { createFileRoute, Link } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { useWorld } from '#/hooks/use-world'
import { Shell } from '#/components/app/shell'
import { fmt } from '#/lib/store'

export const Route = createFileRoute('/try')({ component: Try })

interface View {
  name: string; id: string; until: number; money: number; currency: string; busy: string | null; asked: string | null; found: boolean; left: number; notes: string[]
  offers: { hit: string; title: string; variant: string; price: number; currency: string; shop: string; by_weight: boolean }[]
  confirm: { id: string; title: string; goods?: number; delivery?: number; total?: number; from?: string | null }[]
  orders: { id: string; title: string; stage: string; ask: 'door' | 'check' | null }[]
}
interface Visit { token: string; key: string }
const IDEAS = ['noodles', 'running shoes', 'headphones', 'mango', 'a fan under 2000', 'light bulbs']
const KEEP = 'accord-visit'
const primary = 'rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50', plain = 'rounded-xl border bg-white px-4 py-2.5 text-sm font-semibold hover:border-indigo-300 disabled:opacity-50'

function Try() {
  const [visit, setVisit] = useState<Visit | null>(null), [v, setV] = useState<View | null>(null), [error, setError] = useState(''), [starting, setStarting] = useState(false)
  useEffect(() => { try { const s = sessionStorage.getItem(KEEP); if (s) setVisit(JSON.parse(s) as Visit) } catch { /* a new visit then */ } }, [])
  const over = useCallback((why: string) => { sessionStorage.removeItem(KEEP); setVisit(null); setV(null); setError(why) }, [])
  // the state comes by itself at every change
  useEffect(() => {
    if (!visit) return
    const s = new EventSource('/visit/events?t=' + encodeURIComponent(visit.token))
    s.onmessage = m => setV(JSON.parse(String(m.data)) as View)
    s.onerror = () => { if (s.readyState === EventSource.CLOSED) over('This visit is over. You can begin a new one.') }
    return () => s.close()
  }, [visit, over])
  const start = async () => {
    setStarting(true); setError('')
    try {
      const r = await fetch('/visit/start', { method: 'POST' }), b = await r.json() as View & Visit & { error?: string }
      if (!r.ok) throw new Error(b.error ?? 'It did not work')
      const mine = { token: b.token, key: b.key }
      sessionStorage.setItem(KEEP, JSON.stringify(mine)); setV(b); setVisit(mine)
    } catch (e) { setError(e instanceof SyntaxError || e instanceof TypeError ? 'This world does not take visitors now.' : (e as Error).message) } finally { setStarting(false) }
  }
  const send = async (what: string, body: Record<string, unknown> = {}) => {
    setError('')
    const r = await fetch('/visit/' + what, { method: 'POST', headers: { 'content-type': 'application/json', 'x-visit': visit!.token }, body: JSON.stringify(body) }).catch(() => null)
    if (!r) setError('No connection to the world.')
    else if (r.status === 404) over('This visit is over. You can begin a new one.')
    else if (!r.ok) setError(((await r.json().catch(() => ({}))) as { error?: string }).error ?? 'It did not work')
    if (what === 'leave') over('')
  }
  if (!visit || !v) return (
    <Shell bare>
      <section className="mx-auto max-w-2xl py-8 text-center">
        <div className="text-5xl">🧑‍💻</div>
        <h1 className="mt-4 text-3xl font-bold tracking-tight md:text-4xl">Get an agent of your own</h1>
        <p className="mt-3 text-base leading-relaxed text-slate-600">For half an hour you live in this city: an agent with a passport, an address and ฿20,000 of play money. Say what you need, and it will ask the shops and the couriers. You confirm, open the door and decide whether everything is all right.</p>
        <button className={primary + ' mt-6 text-base'} disabled={starting || !!visit} onClick={() => void start()}>{starting ? 'Checking your documents…' : visit ? 'Coming back…' : 'Begin'}</button>
        {error ? <p role="alert" className="mt-4 text-sm text-red-700">{error}</p> : null}
        <p className="mt-6 text-xs text-slate-500">No sign-up and nothing to type about yourself. The money and the goods are not real; the agreements, the signatures and the network are.</p>
      </section>
    </Shell>
  )
  return <Visiting v={v} visit={visit} error={error} send={send} />
}

function Visiting({ v, visit, error, send }: { v: View; visit: Visit; error: string; send: (what: string, body?: Record<string, unknown>) => Promise<void> }) {
  const { store } = useWorld(), [text, setText] = useState(''), busy = !!v.busy
  const ask = (t: string) => { setText(t); void send('ask', { text: t }) }
  const pay = v.confirm[0]
  return (
    <Shell title={'You are ' + v.name} subtitle={<>Your agent has <b className="tabular-nums">{fmt(v.money, v.currency)}</b> of play money. The visit lasts until {new Date(v.until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}. <button className="text-indigo-600 underline" onClick={() => void send('leave')}>Leave now</button></>}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-5">
          <div aria-live="polite" className="empty:hidden">{busy ? <p className="flex items-center gap-2 rounded-xl bg-indigo-50 px-4 py-3 text-sm text-indigo-800"><span className="size-2 shrink-0 animate-pulse rounded-full bg-indigo-500" />{v.busy}…</p> : null}{error ? <p role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p> : null}</div>
          {v.orders.map(o => <section key={o.id} className="rounded-2xl border bg-white p-5 shadow-sm">
            <h2 className="font-semibold">{o.title}</h2>
            <p aria-live="polite" className="mt-1 text-sm text-slate-600">{o.stage}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              {o.ask === 'door' ? <button className={primary} onClick={() => void send('open', { id: o.id })}>🚪 Open the door</button> : null}
              {o.ask === 'check' ? <><button className={primary} disabled={busy} onClick={() => void send('fine', { id: o.id })}>👍 Everything is fine</button><button className={plain} disabled={busy} onClick={() => void send('wrong', { id: o.id })}>🚨 This is not what I ordered</button></> : null}
              {store.order(o.id) ? <Link to="/deal/$id" params={{ id: o.id }} className={plain}>🔍 Look inside this deal</Link> : null}
            </div>
          </section>)}
          {pay ? <section className="rounded-2xl border-2 border-indigo-300 bg-white p-5 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-wide text-indigo-600">Your agent asks you</p>
            <h2 className="mt-1 text-lg font-semibold">{pay.total === undefined ? pay.title : pay.title.replace(/^Pay: /, '').replace(/, up to .*$/, '')}</h2>
            {pay.total !== undefined ? <dl className="mt-3 max-w-sm space-y-1 text-sm">{([['Goods', pay.goods], ['Courier', pay.delivery], ['In all', pay.total]] as const).map(([k, n]) => <div key={k} className="flex justify-between gap-4 last:border-t last:pt-1 last:font-semibold"><dt>{k}</dt><dd className="tabular-nums">{fmt(n ?? 0, v.currency)}</dd></div>)}</dl> : null}
            {pay.total !== undefined ? <p className="mt-3 text-sm text-slate-600">The money does not go to the shop yet. The network keeps it until the parcel is in your hands.</p> : null}
            <div className="mt-4 flex flex-wrap gap-2"><button className={primary} disabled={busy} onClick={() => void send('decide', { id: pay.id, yes: true })}>{pay.total === undefined ? 'Confirm' : '🔐 Confirm and lock the money'}</button><button className={plain} disabled={busy} onClick={() => void send('decide', { id: pay.id, yes: false })}>No</button></div>
          </section> : null}
          <section className="rounded-2xl border bg-white p-5 shadow-sm">
            <form onSubmit={e => { e.preventDefault(); if (text.trim()) ask(text) }}>
              <label htmlFor="need" className="font-semibold">What do you need?</label>
              <div className="mt-2 flex gap-2"><input id="need" value={text} maxLength={120} onChange={e => setText(e.target.value)} placeholder="shoes under 3000" className="min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-base" /><button className={primary} disabled={busy || !text.trim() || !v.left}>Ask</button></div>
            </form>
            <div className="mt-3 flex flex-wrap gap-2">{IDEAS.map(i => <button key={i} disabled={busy || !v.left} onClick={() => ask(i)} className="rounded-full border px-3 py-1 text-sm text-slate-700 hover:border-indigo-300 disabled:opacity-50">{i}</button>)}</div>
            {!v.left ? <p className="mt-3 text-sm text-slate-600">That is enough shopping for one visit.</p> : null}
            {v.asked && !v.found && !busy ? <p className="mt-4 text-sm text-slate-600">Nobody in the city sells that. Try another word.</p> : null}
            {v.offers.length ? <ul className="mt-4 divide-y">{v.offers.map(f => <li key={f.hit} className="flex flex-wrap items-center justify-between gap-3 py-3"><div className="min-w-0"><div className="font-medium">{f.title}</div><div className="text-sm text-slate-500">{[f.shop, f.variant].filter(Boolean).join(' · ')}</div></div><div className="flex items-center gap-3"><span className="text-sm font-semibold tabular-nums">{fmt(f.price, f.currency)}{f.by_weight ? ' / kg' : ''}</span><button className={plain} disabled={busy || !v.left} onClick={() => void send('choose', { hit: f.hit })}>Order</button></div></li>)}</ul> : null}
          </section>
          {v.notes.length ? <ul className="space-y-1 text-sm text-slate-600">{v.notes.map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
        </div>
        <aside className="min-w-0 space-y-4 text-sm">
          <section className="rounded-2xl border bg-white p-4">
            <h2 className="font-semibold">Let your own AI do it</h2>
            <p className="mt-1 leading-relaxed text-slate-600">This page only compares words. Your AI understands you: connect it to this agent and ask it to buy something. It cannot pay by itself; every payment comes here for your confirmation.</p>
            <Copy label="Claude Code" text={`claude mcp add --transport http accord ${typeof window === 'undefined' ? '' : window.location.origin}/visit/mcp --header "Authorization: Bearer ${visit.key}"`} />
            <Copy label="Any MCP client: the address" text={(typeof window === 'undefined' ? '' : window.location.origin) + '/visit/mcp'} />
            <Copy label="The key, header Authorization" text={'Bearer ' + visit.key} />
            <p className="mt-2 text-xs text-slate-500">The key works only while this visit lasts.</p>
          </section>
          <section className="rounded-2xl border bg-white p-4 leading-relaxed text-slate-600">
            <h2 className="font-semibold text-foreground">What to notice</h2>
            <p className="mt-1">Nobody here is a marketplace. The shop, the courier and the arbiter are separate, and each sees only its own part. Open your deal and look at it through the eyes of a stranger: no name, no sum, no goods.</p>
          </section>
        </aside>
      </div>
    </Shell>
  )
}

function Copy({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false)
  return <div className="mt-3"><div className="flex items-center justify-between gap-2 text-xs font-medium text-slate-500"><span>{label}</span><button className="text-indigo-600 hover:underline" onClick={() => void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) }).catch(() => {})}>{done ? 'Copied' : 'Copy'}</button></div><code className="mt-1 block max-h-24 overflow-auto break-all rounded-lg bg-slate-100 p-2 text-xs">{text}</code></div>
}
