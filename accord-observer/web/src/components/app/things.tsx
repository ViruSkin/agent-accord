// Things that order by themselves: what they asked, what the owner answered, what they ordered.
import { Link } from '@tanstack/react-router'
import { Badge } from '#/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '#/components/ui/card'
import { useWorld } from '#/hooks/use-world'
import { cn } from '#/lib/utils'
import type { DeviceNeed, DeviceQuestion } from '#/lib/store'
import { clock, Money, thingIcon } from './bits'

const STATE: Record<DeviceNeed['state'], [string, string]> = {
  working: ['Looking for it…', 'bg-sky-100 text-sky-800'], asked: ['Asked the owner', 'bg-amber-100 text-amber-800'], done: ['Ordered', 'bg-emerald-100 text-emerald-800'],
  refused: ['Not ordered', 'bg-slate-200 text-slate-800'], failed: ['Did not work out', 'bg-red-100 text-red-800'],
}

export function QuestionRow({ q, who }: { q: DeviceQuestion; who?: string }) {
  return (
    <div className={cn('rounded-lg border p-3 text-sm', q.answer ? 'bg-background' : 'border-amber-300 bg-amber-50')}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium">{who ? who + ': ' : ''}{q.title}</span>
        {q.amount ? <Money v={q.amount.amount} cur={q.amount.currency} className="shrink-0 text-xs" /> : null}
      </div>
      <div className="mt-0.5 text-xs text-muted-foreground">{clock(q.at)} · {q.why}{q.says ? ' · “' + q.says + '”' : ''}</div>
      <div className="mt-1 text-xs font-medium">{q.answer ? (q.answer.ok ? '👍 Yes' : '👎 No') + ', ' + clock(q.answer.at) : '⏳ Waiting for the owner'}</div>
    </div>
  )
}

export function NeedRow({ n, to }: { n: DeviceNeed; to?: string }) {
  const [text, tone] = STATE[n.state]
  const body = (
    <>
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{n.title ?? 'Something is needed'}</div>
        <div className="truncate text-xs text-muted-foreground">{clock(n.at)}{n.problem ? ' · ⚠️ ' + n.problem : n.reason ? ' · ' + n.reason : ''}</div>
      </div>
      {n.amount ? <Money v={n.amount.amount} cur={n.amount.currency} className="text-sm" /> : null}
      <Badge variant="outline" className={cn('border-0 font-medium', tone)}>{text}</Badge>
    </>
  )
  const cls = 'flex items-center gap-3 rounded-lg border bg-background p-3'
  return to ? <Link to={to} className={cls + ' hover:border-foreground/30'}>{body}</Link> : <div className={cls}>{body}</div>
}

/** On the person's page: their things and what those are asking right now. */
export function ThingsCard({ owner }: { owner: string }) {
  const { store } = useWorld()
  const things = store.thingsOf(owner)
  if (!things.length) return null
  return (
    <Card>
      <CardHeader className="pb-1"><CardTitle className="text-sm">Things that order by themselves</CardTitle></CardHeader>
      <CardContent className="space-y-2 text-sm">
        {things.map(p => (
          <div key={p.did} className="space-y-2">
            <Link to={'/device/' + p.id} className="font-medium underline-offset-2 hover:underline">{thingIcon(p)} {p.name}</Link>
            {[...store.device(p.did).questions.values()].filter(q => !q.answer).map(q => <QuestionRow key={q.id} q={q} />)}
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
