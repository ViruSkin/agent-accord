// A thing that orders by itself: what its owner allows, what it ordered, what it asked.
import { createFileRoute, Link } from '@tanstack/react-router'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { clock, Empty, Money, thingIcon } from '#/components/app/bits'
import { NotFound, Shell } from '#/components/app/shell'
import { NeedRow, QuestionRow } from '#/components/app/things'
import { useWorld } from '#/hooks/use-world'

export const Route = createFileRoute('/device/$id/')({ component: DeviceHome })

function DeviceHome() {
  const { id } = Route.useParams()
  const { store } = useWorld()
  const me = store.byId.get(id)
  if (!me) return <NotFound what="Thing" />
  const owner = store.byDid.get(String(me.profile?.owner ?? '')), d = store.device(me.did)
  const needs = [...d.needs.values()].reverse(), questions = [...d.questions.values()].reverse()
  const rules = (me.profile?.rules as string[] | undefined) ?? []
  const allowance = me.profile?.allowance as { amount: number; currency: string } | undefined
  /** Purchases have an order page; parking and repairs do not. */
  const link = (agreement?: string) => { const o = agreement ? store.order(agreement) : undefined; return o?.roles.buyer && owner ? '/buyer/' + owner.id + '/orders/' + o.offerId : undefined }
  return (
    <Shell me={me} title={thingIcon(me) + ' ' + me.name} subtitle={owner ? <>Orders for <Link to={'/buyer/' + owner.id} className="underline">{owner.name}</Link>, even when their phone is off</> : null}>
      <div className="grid gap-4 md:grid-cols-[1fr_320px]">
        <section>
          <h2 className="mb-2 text-sm font-semibold">What it ordered</h2>
          <div className="space-y-2">{needs.length ? needs.slice(0, 50).map(n => <NeedRow key={n.id} n={n} to={link(n.agreement)} />) : <Empty>Nothing was needed yet.</Empty>}</div>
        </section>
        <aside className="space-y-4">
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">What the owner allows</CardTitle></CardHeader>
            <CardContent className="text-xs">
              <ul className="space-y-1">{rules.map(r => <li key={r}>{r}</li>)}</ul>
              {allowance ? <div className="mt-2 rounded bg-muted p-2 text-[11px] text-muted-foreground">🔒 The network holds <Money v={allowance.amount} cur={allowance.currency} /> for it. It cannot spend more, whatever happens to it.</div> : null}
            </CardContent>
          </Card>
          <section>
            <h2 className="mb-2 text-sm font-semibold">Questions to the owner</h2>
            <div className="space-y-2">{questions.length ? questions.slice(0, 10).map(q => <QuestionRow key={q.id} q={q} />) : <Empty>No questions so far.</Empty>}</div>
          </section>
          {d.notices.length ? <section><h2 className="mb-2 text-sm font-semibold">Told the owner</h2><ul className="space-y-1 text-xs">{d.notices.slice(0, 10).map(n => <li key={n.at + n.title}><span className="tabular-nums text-muted-foreground">{clock(n.at)}</span> {n.title}</li>)}</ul></section> : null}
        </aside>
      </div>
    </Shell>
  )
}
