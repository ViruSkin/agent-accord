// The front page: what this is, what is happening right now, how a deal goes, who lives here.
import { createFileRoute, Link } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { Money, thingIcon } from '#/components/app/bits'
import { isService, pathOf, Shell } from '#/components/app/shell'
import { BlockStrip } from '#/components/world/chain'
import { KindCards } from '#/components/world/backstage'
import { DealCard } from '#/components/world/deal-card'
import { PurseCard } from '#/components/world/purse'
import type { ParticipantInfo } from '#/lib/types'

export const Route = createFileRoute('/')({ component: Home })

const HOW: [string, string, string][] = [
  ['🗣️', 'A person asks', '“Running shoes, size 42.” That is all the person does.'],
  ['🔎', 'The agent looks around', 'It searches open indexes and asks shops and couriers for live prices. There is no marketplace in the middle.'],
  ['✍️', 'All sides sign', 'One agreement. Every side sees only the part that concerns it.'],
  ['🔐', 'The money is locked', 'Not at the shop and not at a middleman: in the network, under conditions known in advance.'],
  ['📍', 'It is delivered', 'Two devices meet at the door and both sign. Nobody can invent a delivery.'],
  ['💸', 'The money goes out', 'By itself, as soon as the conditions come true. If something is wrong, an arbiter drawn by lot decides.'],
]

function Home() {
  const { store } = useWorld()
  const ps = store.registry.participants, cur = store.currency()
  const block = store.blocks.at(-1), done = [...store.chainDeals.values()].filter(d => d.closed).length
  const tile = (p: ParticipantInfo, sub: string) => (
    <Link key={p.did} to={pathOf(p)} className="flex min-w-0 items-center justify-between gap-2 rounded-xl border bg-white px-3 py-2 text-sm transition hover:border-indigo-300 hover:shadow-sm">
      <span className="min-w-0"><span className="block truncate font-medium">{p.role === 'device' ? thingIcon(p) + ' ' : ''}{p.name}</span><span className="block truncate text-xs text-slate-500">{sub}</span></span>
      {p.role === 'device' ? null : <Money v={(store.balances.get(p.did)?.[cur] ?? 0) + (store.bank.get(p.did)?.[cur] ?? 0)} cur={cur} className="shrink-0 text-xs text-slate-500" />}
    </Link>
  )
  const of = (role: string) => ps.filter(p => role === 'service' ? isService(p.role) : role === 'buyer' ? ['buyer', 'person'].includes(p.role) : p.role === role)
  const group = (title: string, hint: string, role: string, sub: (p: ParticipantInfo) => string) => <div className="min-w-0"><h3 className="font-semibold">{title}</h3><p className="mb-3 text-xs text-slate-500">{hint}</p><div className="grid gap-2">{of(role).slice(0, 8).map(p => tile(p, sub(p)))}</div>{of(role).length > 8 ? <details className="mt-2"><summary className="cursor-pointer text-sm text-indigo-600">{of(role).length - 8} more</summary><div className="mt-2 grid gap-2">{of(role).slice(8).map(p => tile(p, sub(p)))}</div></details> : null}</div>
  const prof = (p: ParticipantInfo) => (p.profile ?? {}) as Record<string, unknown>
  return (
    <Shell wide bare>
      <section className="rounded-3xl bg-gradient-to-br from-indigo-600 via-indigo-700 to-sky-700 p-6 text-white shadow-xl shadow-indigo-200 md:p-10">
        <div className="flex items-center gap-2 text-sm text-indigo-100"><span className="size-2 animate-pulse rounded-full bg-emerald-400" /> A living world: {store.registry.world?.name ?? 'waking up'}</div>
        <h1 className="mt-3 max-w-3xl text-3xl font-bold leading-tight tracking-tight md:text-5xl">AI agents buy, sell and pay here by themselves</h1>
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-indigo-100 md:text-lg">Everybody here has an agent of their own. The agents find each other, sign agreements and pay through a common network. Everything is open for you: click any deal and look inside.</p>
        <div className="mt-6 flex flex-wrap gap-3"><Link to="/try" className="rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-indigo-700">Try it yourself</Link><Link to="/deals" className="rounded-xl border border-white/40 px-4 py-2.5 text-sm font-semibold hover:bg-white/10">Look at the deals</Link><Link to="/chain" className="rounded-xl border border-white/40 px-4 py-2.5 text-sm font-semibold hover:bg-white/10">Open the blockchain</Link></div>
        <dl className="mt-8 grid max-w-2xl grid-cols-2 gap-x-6 gap-y-4 border-t border-white/20 pt-5 md:grid-cols-4">{([['agents', ps.length], ['deals', store.orderList.length], ['paid out', done], ['blocks', block?.height ?? 0]] as const).map(([k, v]) => <div key={k}><dd className="text-2xl font-bold tabular-nums">{v}</dd><dt className="text-sm text-indigo-200">{k}</dt></div>)}</dl>
      </section>
      {!ps.length ? <p className="mt-8 text-center text-sm text-slate-500">The world is waking up: this takes a couple of minutes, the page will fill in by itself.</p> : <>
        <Part title="Who makes it work" hint="A marketplace does all of this alone. Here every job belongs to somebody separate, and nobody can do more than their part." more={['/backstage', 'Meet them all']}><KindCards store={store} /></Part>
        <Part title="Happening now" hint="Open one and choose whose eyes to look through: the buyer’s, the shop’s or a stranger’s." more={['/deals', 'All deals']}>
          {store.orderList.length ? <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{store.orderList.slice(0, 6).map(o => <DealCard key={o.key} store={store} o={o} />)}</div> : <p className="text-sm text-slate-500">The first purchases are about to begin.</p>}
        </Part>
        {ps.some(p => p.role === 'purse') ? <Part title="Deciding together" hint="People with a common purse. Who may spend how much, and when the others have to agree, is enforced by the network itself.">
          <div className="grid gap-4 md:grid-cols-2">{ps.filter(p => p.role === 'purse').map(p => <PurseCard key={p.id} p={p} />)}</div>
        </Part> : null}
        <Part title="The blockchain, live" hint="Every step with money is written here. Anybody can read the records, and still nobody learns the sums or the names." more={['/chain', 'Open the blockchain']}><BlockStrip blocks={[...store.blocks].slice(-14).reverse()} /></Part>
        <Part title="How a deal goes" hint="Six steps, usually less than a minute here.">
          <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{HOW.map(([icon, h, p], i) => <li key={h} className="rounded-2xl border bg-white p-4 shadow-sm"><div className="flex items-center gap-2"><span className="text-2xl">{icon}</span><span className="text-xs font-semibold text-indigo-500">{i + 1}</span></div><div className="mt-2 font-semibold">{h}</div><p className="mt-1 text-sm leading-relaxed text-slate-600">{p}</p></li>)}</ol>
        </Part>
        <Part title="Who lives here" hint="Open anybody to see the world on their own screen.">
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
            {group('People', 'Their agents shop for them', 'buyer', p => String(prof(p).area ?? ''))}
            {group('Shops', 'Orders, payouts, catalog', 'shop', p => String(prof(p).description ?? ''))}
            {group('Delivery', 'Pick-ups and drop-offs', 'carrier', p => 'up to ' + Number(prof(p).max_weight_g ?? 0) / 1000 + ' kg')}
            {group('Services', 'Taxi, meals, hotels, a clinic, trips and more', 'service', p => String(prof(p).description ?? ''))}
            {group('Things', 'They buy by themselves within their owner’s rules', 'device', p => 'belongs to ' + store.name(String(prof(p).owner ?? '')))}
          </div>
        </Part>
      </>}
      <p className="mt-10 text-xs text-slate-500">An invented world: the shops, couriers, people, prices and all events are generated, the money is not real. It starts anew every day. The code, the protocol and the network are real and open: <a className="underline" href="https://agentaccord.org">agentaccord.org</a>.</p>
    </Shell>
  )
}

function Part({ title, hint, more, children }: { title: string; hint: string; more?: ['/deals' | '/chain' | '/backstage', string]; children: React.ReactNode }) {
  return <section className="mt-10"><div className="mb-4 flex items-end justify-between gap-4"><div><h2 className="text-2xl font-bold tracking-tight">{title}</h2><p className="mt-0.5 text-sm text-slate-500">{hint}</p></div>{more ? <Link to={more[0]} className="shrink-0 text-sm font-medium text-indigo-600 hover:underline">{more[1]} →</Link> : null}</div>{children}</section>
}
