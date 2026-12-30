// One deal from the inside: where the money is, what happened step by step, the agreement — through anybody's eyes.
import { useEffect, useMemo, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useWorld } from '#/hooks/use-world'
import { NotFound, Shell } from '#/components/app/shell'
import { MessageView } from '#/components/app/under-hood'
import { clock, Stars } from '#/components/app/bits'
import { at, TxView } from '#/components/world/chain'
import { BehindDeal } from '#/components/world/backstage'
import { PurseNote } from '#/components/world/purse'
import { moneyless, stage } from '#/components/world/deal-card'
import { didOf, LensBar, Lock, nameThrough, type Lens } from '#/components/world/lens'
import { MoneyMap } from '#/components/world/money-map'
import { describe } from '#/lib/labels'
import { fmt, type ChainTx, type Msg, type Order } from '#/lib/store'
import type { Revealed } from '#/lib/types'
import { explain, payee, purpose, role, sphere, titleOf, ways } from '#/lib/words'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/deal/$id')({ component: DealPage })

type Step = { key: string; t: number; icon: string; text: string; msg?: Msg; tx?: { height: number; tx: ChainTx } }
const ICON: Record<string, string> = { search: '🔎', results: '📋', ask: '💬', quote: '🏷️', declined: '✖️', propose: '📝', signed: '✍️' }

function DealPage() {
  const { id } = Route.useParams()
  const { store, version } = useWorld()
  const [lens, setLens] = useState<Lens>('all')
  const [sel, setSel] = useState<string | null>(null)
  const o = store.order(id), d = store.chainDeals.get(id) ?? store.chainOf(o)
  const claimText = (tx: ChainTx) => {
    const l = tx.type === 'shield.escrow.claim' ? d?.lines.find(x => x.index === tx.body.line) : undefined
    if (!l || !d) return null
    const back = (tx.body.inputs as { mode?: number } | undefined)?.mode === 1 || (lens !== 'stranger' && tx.seen.paid === 0), r = back ? l.funder : payee(d, l)
    return `${back ? 'Money goes back to' : 'Money is paid to'} the ${role(r).name.toLowerCase()}: ${purpose(d, l)}`
  }
  const steps = useMemo(() => {
    const out: Step[] = [], seen = new Set<string>()
    const add = (m: Msg | undefined, icon: string, text: string) => { if (m && !seen.has(m.key)) { seen.add(m.key); out.push({ key: m.key, t: Date.parse(m.at), icon, text, msg: m }) } }
    for (const s of o?.trail?.steps ?? []) if (s.kind !== 'paid') add(store.msgs.get(s.msg), ICON[s.kind] ?? '💬', s.text)
    for (const m of o?.msgs ?? []) if (/^(agreement|arbiter)\./.test(m.env.type)) add(m, m.env.type === 'agreement.accept' ? '✍️' : m.env.type.startsWith('arbiter') ? '⚖️' : '📝', store.name(m.env.from) + (m.env.type === 'agreement.complete' ? ': ' : ' ') + describe(m.env))
    for (const x of d?.txs ?? []) out.push({ key: x.tx.id, t: x.tx.at, icon: explain(x.tx).icon, text: claimText(x.tx) ?? explain(x.tx).title, tx: x })
    // common facts the deal refers to: a station said it once for everybody
    const plan = JSON.stringify(d?.plan ?? {})
    if (plan.includes('"posted"')) for (const b of store.blocks) for (const tx of b.txs) if (tx.type === 'fact.post' && tx.ok && plan.includes(String(tx.body.topic))) { const x = explain(tx); out.push({ key: tx.id, t: tx.at, icon: x.icon, text: x.title.replace('A station', store.name(tx.from)), tx: { height: b.height, tx } }) }
    if (d?.closed) out.push({ key: 'closed', t: d.closed.at, icon: '🏁', text: 'The deal is closed by the network' })
    return out.sort((a, b) => a.t - b.t)
  }, [store, version, o, d, lens])
  if (!o && !d) return <NotFound what="Deal" />

  const roles = Object.keys(o?.roles ?? d!.keys)
  const ruled = d?.facts.some(f => f.role === 'arbiter')
  if (ruled && !roles.includes('arbiter')) roles.push('arbiter')
  const me = lens === 'all' || lens === 'stranger' ? undefined : didOf(o, d, lens)
  const visible = (s: Step) => !s.msg || lens === 'all' || (!!me && s.msg.seenBy.includes(me))
  // steps this pair of eyes cannot see are folded into one line
  const rows: (Step | { hidden: number; key: string })[] = []
  // the same message sent to every side is one step
  for (const s of steps) { const last = rows.at(-1); if (visible(s)) { if (!(s.msg && last && !('hidden' in last) && last.msg && last.text === s.text)) rows.push(s) } else if (last && 'hidden' in last) last.hidden++; else rows.push({ hidden: 1, key: 'h' + s.key }) }
  const chosen = steps.find(s => s.key === sel && visible(s)) ?? steps.find(s => s.tx && s.tx.tx.body.plan) ?? steps.find(visible)
  const [text, tone] = o ? stage(store, o) : [d!.closed ? 'closed' : 'open', 'bg-amber-100 text-amber-800']
  const sp = o ? sphere(o.sphere) : sphere('allowance')
  const detail = chosen?.tx ? <TxView store={store} tx={chosen.tx.tx} block={chosen.tx.height} insider={lens === 'all' || (!!me && chosen.tx.tx.seen.who === me)} linkDeal={false} />
    : chosen?.msg ? <div className="space-y-2"><p className="rounded-xl bg-indigo-50 p-3 text-sm text-indigo-950">A private message straight from one agent to another. It is signed by the sender and never gets to the blockchain.</p><MessageView m={chosen.msg} viewer={me ?? null} /></div>
      : chosen ? <div className="rounded-2xl border bg-white p-4 text-sm leading-relaxed shadow-sm"><div className="mb-1 text-2xl">🏁</div><b>The deal is closed.</b> Every part of the money has gone where the conditions say. The network has signed a certificate of it: with it the sides can leave a review, and nobody else can.</div> : null

  return (
    <Shell wide title={<span className="flex flex-wrap items-center gap-3">{lens === 'stranger' ? 'Some deal' : o ? titleOf(o) : 'Allowance for a thing'}<span className={cn('rounded-full px-3 py-1 text-sm font-medium', tone)}>{text}</span></span>}
      subtitle={lens === 'stranger' ? 'This is all that somebody outside can find out, even with the whole blockchain in hand.' : <>{sp.icon} {sp.name}{o ? ' · ' + clock(o.createdAt) : ''}{o?.trail ? ' · the person asked for ' + o.trail.need + ', the agents did the rest' : ''}</>}>
      <div className="space-y-6">
        <LensBar lens={lens} set={setLens} roles={roles} name={r => nameThrough(store, 'all', o, d, r)} />
        {o && lens !== 'stranger' ? <PurseNote store={store} deal={o.id} /> : null}
        <Block title="Where the money is" hint={d ? 'It never passes through anybody’s hands: from the payer into the network, from the network to the receivers.' : undefined}>
          {d ? <MoneyMap store={store} o={o} d={d} lens={lens} /> : <p className="text-sm text-slate-600">{o && moneyless(o) ? 'This agreement moves no money by itself. Payments under it, if there are any, are separate deals.' : 'Nothing is locked yet: the agents are still talking and signing.'}</p>}
        </Block>
        {o && lens === 'all' ? <Block title="Who made this deal possible" hint="The sides do not have to know each other. These did the work a marketplace would do. Open any of them."><BehindDeal store={store} o={o} d={d} /></Block> : null}
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <Block title="Step by step" hint="Click any step to see what is inside.">
            <ol className="relative space-y-0.5 before:absolute before:bottom-3 before:left-[19px] before:top-3 before:w-px before:bg-slate-200">
              {rows.map(s => 'hidden' in s ? (
                <li key={s.key} className="relative flex items-center gap-3 px-2 py-2 text-sm text-slate-500"><span className="z-10 grid size-6 place-items-center rounded-full bg-slate-200 text-xs">🔒</span>{s.hidden} private {s.hidden === 1 ? 'message' : 'messages'} between agents{lens === 'stranger' ? ': a stranger does not even know they exist' : ''}</li>
              ) : (
                <li key={s.key}><button onClick={() => setSel(s.key)} className={cn('relative flex w-full items-start gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-slate-100', chosen?.key === s.key && 'bg-indigo-50 ring-1 ring-indigo-200')}>
                  <span className={cn('z-10 grid size-6 shrink-0 place-items-center rounded-full border bg-white text-xs', s.tx && 'border-indigo-400')}>{s.icon}</span>
                  <span className="min-w-0 flex-1"><span className={s.tx || s.key === 'closed' ? 'font-medium' : ''}>{s.icon === ICON.quote && s.msg ? <QuoteText text={s.text} seq={s.msg.seq} /> : s.text}</span></span>
                  {s.tx ? <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700">#{s.tx.height}</span> : null}
                  <span className="shrink-0 pt-0.5 text-[11px] tabular-nums text-slate-400">{at(s.t)}</span>
                </button></li>
              ))}
            </ol>
            <p className="mt-3 text-xs text-slate-500"><span className="rounded bg-indigo-100 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700">#123</span> — written to the blockchain, in this block. The rest are private messages between the agents.</p>
          </Block>
          <div className="lg:sticky lg:top-16">{detail}</div>
        </div>
        {o && lens !== 'stranger' ? <Agreement o={o} lens={lens} me={me} /> : null}
        {d ? <Block title="The conditions, exactly as the network keeps them" hint="They are set before the money is locked, and nobody can change them later. The network checks them by itself.">
          <div className="grid gap-3 md:grid-cols-2">
            {((d.plan.payouts as Record<string, unknown>[] | undefined) ?? []).map((p, i) => {
              const l = { payout: i, funder: String(p.from_deposit ?? (p.from_deposits ? 'any side' : d.plan.payer)) }
              return <Rule key={i} head={<>{role(payee(d, l)).icon} {role(payee(d, l)).name} <span className="font-normal text-slate-500">gets paid: {purpose(d, l)}</span></>} list={ways(p.release)} />
            })}
            <Rule head={<>↩️ {role(String(d.plan.payer)).name} <span className="font-normal text-slate-500">gets everything back</span></>} list={ways(d.plan.refund_all)} />
          </div>
        </Block> : null}
        {o?.reviews.length && lens !== 'stranger' ? <Block title="Reviews" hint="Only a side of a closed deal can leave one.">{o.reviews.map(r => <div key={r.role} className="text-sm"><Stars n={r.rating} /> {role(r.role).name}: {r.text}</div>)}</Block> : null}
      </div>
    </Shell>
  )
}

/** A price in a quote is sealed for the buyer: the demonstration opens it. */
function QuoteText({ text, seq }: { text: string; seq: number }) {
  const { reveal } = useWorld(), sealed = / —(?=,|$)/.test(text), [price, setPrice] = useState('')
  useEffect(() => {
    if (!sealed) return
    let on = true
    void reveal(seq).then(v => {
      const g = v.find(x => /terms\.(goods|price|premium)$/.test(x.path))?.value as Record<string, Record<string, unknown> | undefined> | undefined
      const m = g?.goods_max_total ?? g?.goods_total ?? g?.price ?? g
      if (on && typeof m?.amount === 'number') setPrice(' ' + fmt(m.amount, String(m.currency)))
    })
    return () => { on = false }
  }, [seq, sealed, reveal])
  return <>{sealed ? text.replace(/( —)+(?=,|$)/, price) : text}</>
}
function Block({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return <section className="rounded-2xl border bg-white/70 p-4 shadow-sm md:p-5"><h2 className="text-lg font-semibold tracking-tight">{title}</h2>{hint ? <p className="mt-0.5 text-sm text-slate-500">{hint}</p> : null}<div className="mt-4">{children}</div></section>
}
function Rule({ head, list }: { head: React.ReactNode; list: string[] }) {
  return <div className="rounded-xl border bg-white p-3 text-sm"><div className="mb-1.5 font-semibold">{head}</div><ul className="space-y-1.5 text-slate-700">{list.map((w, i) => <li key={i} className="flex gap-2"><span className="shrink-0 text-xs font-semibold uppercase text-indigo-500">{i ? 'or' : 'if'}</span><span>{w}</span></li>)}</ul></div>
}

const PART: Record<string, [string, string]> = { goods: ['🛒', 'What is bought and its price'], address: ['🏠', 'Where to bring it'], 'delivery.price': ['📦', 'Price of the delivery'], total_max: ['🧾', 'The whole sum'], total: ['🧾', 'The whole sum'], price: ['🏷️', 'Price'], fare: ['🏷️', 'Price of the ride'], pickup: ['📍', 'Where to pick up'], dropoff: ['🏁', 'Where to go'], drop: ['🏠', 'Where to bring it'],
  courier_price: ['📦', 'Price of the delivery'], 'prices.kitchen_1': ['🍳', 'Meals and their price'], 'prices.kitchen_2': ['🍣', 'Meals and their price, second kitchen'], guest_credential: ['🪪', 'Passport of the guest'], renter_credential: ['🪪', 'Driving license of the renter'] }
/** A sealed value for people: goods, money, an address; anything else as it is. */
function Value({ v }: { v: unknown }) {
  const x = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  if (typeof x.amount === 'number') return <>{fmt(x.amount, String(x.currency))}</>
  if (x.price && typeof x.price === 'object') return <Value v={x.price} />
  if (Array.isArray(x.items)) return <>{(x.items as Record<string, unknown>[]).map((i, n) => <div key={n}>{String(i.title ?? i.sku)}{i.total ? <> — <Value v={i.total} /></> : null}</div>)}</>
  if (x.street) return <>{[x.recipient, [x.house, x.street].filter(Boolean).join(' '), x.postal_code, x.phone].filter(Boolean).join(', ')}</>
  if (v === null || typeof v !== 'object') return <>{String(v)}</>
  if (typeof x.lat_e6 === 'number' && typeof x.lon_e6 === 'number') return <>{x.note ? String(x.note) + ', ' : ''}{(x.lat_e6 / 1e6).toFixed(4)}, {(x.lon_e6 / 1e6).toFixed(4)}</>
  if (Array.isArray(x.disclosures)) return <>{(x.disclosures as { name: string; value: unknown }[]).filter(d => d.name !== 'anchor').map(d => <div key={d.name}>{d.name.replaceAll('_', ' ')}: {d.value === true ? 'yes' : String(d.value)}</div>)}<div className="text-xs text-slate-500">no name, no number of the document</div></>
  if (Array.isArray(v)) return <>{v.map((y, i) => <div key={i}><Value v={y} /></div>)}</>
  const parts = Object.entries(x)
  if (typeof x.name === 'string' && x.amount && typeof x.amount === 'object') return <>{x.name}: <Value v={x.amount} /></>
  // a line of an order: what, how many, the price of each
  if (x.code && x.each) return <>{String(x.code).replaceAll('-', ' ')} × {String(x.qty)}, <Value v={x.each} /> each</>
  return <>{parts.map(([k, y]) => <div key={k}>{k === 'lines' ? null : <span className="text-slate-500">{k.replaceAll('_', ' ')}: </span>}<Value v={y} /></div>)}</>
}
/** Sealed parts of the agreement: every part is encrypted only for those who need it. */
function Agreement({ o, lens, me }: { o: Order; lens: Lens; me: string | undefined }) {
  const { store, reveal } = useWorld()
  const [parts, setParts] = useState<Revealed[]>([])
  useEffect(() => { let on = true; void reveal(o.proposeSeq).then(v => { if (on) setParts(v.filter(x => x.path.startsWith('offer.terms.') && !/quotes/.test(x.path))) }); return () => { on = false } }, [o.proposeSeq, reveal])
  if (!parts.length) return null
  return (
    <Block title="The agreement: everybody sees only their own part" hint="All sides sign one and the same agreement, but each part of it is encrypted only for those who need it.">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">{parts.map(p => {
        const key = p.path.replace('offer.terms.', ''), [icon, name] = PART[key] ?? ['📄', key.replaceAll('_', ' ')], can = lens === 'all' || (!!me && p.recipients.includes(me))
        return (
          <div key={p.path} className={cn('rounded-xl border p-3 text-sm', can ? 'bg-white' : 'border-dashed bg-slate-50')}>
            <div className="font-semibold">{icon} {name}</div>
            <div className="mt-1.5 min-h-10 break-words">{can ? <Value v={p.value} /> : <Lock>encrypted, not for you</Lock>}</div>
            <div className="mt-2 text-xs text-slate-500">Can open: {p.recipients.map(r => store.name(r)).join(', ')}</div>
          </div>
        )
      })}</div>
    </Block>
  )
}
