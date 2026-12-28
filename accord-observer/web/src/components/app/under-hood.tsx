// "Under the hood": the signed messages behind an order, as this participant's own code saw them.
import { useEffect, useState } from 'react'
import { Badge } from '#/components/ui/badge'
import { Button } from '#/components/ui/button'
import { useWorld } from '#/hooks/use-world'
import { category, CATEGORY_COLOR, describe } from '#/lib/labels'
import type { Msg } from '#/lib/store'
import type { Did, Revealed } from '#/lib/types'
import { clock } from './bits'

const hasSealed = (x: unknown): boolean => {
  if (!x || typeof x !== 'object') return false
  const o = x as Record<string, unknown>
  if (o.alg && Array.isArray(o.recipients) && typeof o.ct === 'string') return true
  return Object.values(o).some(hasSealed)
}

export function MessageView({ m, viewer, onClose }: { m: Msg; viewer: Did | null; onClose?: () => void }) {
  const { store, reveal } = useWorld()
  const [opened, setOpened] = useState<Revealed[] | null>(null)
  const sealed = hasSealed(m.env.body)
  const seq = viewer ? m.seqBy[viewer] ?? m.seq : m.seq
  useEffect(() => { setOpened(null); if (sealed) void reveal(seq).then(setOpened) }, [m.key, sealed, seq, reveal])
  return (
    <div className="space-y-2 rounded-md border bg-background p-3 text-xs">
      <div className="flex items-center gap-2">
        <Badge style={{ background: CATEGORY_COLOR[category(m.env.type)] }} className="font-mono">{m.env.type}</Badge>
        <span>{store.name(m.env.from)} → {store.name(m.env.to)}</span>
        <span className="text-muted-foreground">· {m.channel.toUpperCase()} · {clock(m.at)}</span>
        {onClose ? <Button size="sm" variant="ghost" className="ml-auto h-6" onClick={onClose}>Close</Button> : null}
      </div>
      <div className="text-sm">{describe(m.env)}</div>
      <div className="text-muted-foreground">Signed by {store.name(m.env.from)} ✓ · seen by {m.seenBy.map(d => store.name(d)).join(', ')}</div>
      {sealed ? (
        <div className="rounded border border-amber-300 bg-amber-50 p-2 dark:bg-amber-950">
          <div className="font-medium">🔒 Sealed — encrypted for specific recipients only</div>
          {(opened ?? []).map(r => {
            const mine = !viewer || r.recipients.includes(viewer)
            return (
              <div key={r.path} className="mt-1">
                <span className="font-mono">{r.path}</span> — for {r.recipients.map(d => store.name(d)).join(', ')}
                {mine && viewer ? <pre className="mt-1 whitespace-pre-wrap rounded bg-background p-1">{JSON.stringify(r.value, null, 2)}</pre>
                  : <div className="text-muted-foreground">{viewer ? store.name(viewer) + ' has no key for it — it sees only ciphertext' : 'open it from the recipient\'s screen'}</div>}
              </div>
            )
          })}
        </div>
      ) : null}
      <pre className="max-h-80 overflow-auto rounded bg-muted/50 p-2 font-mono text-[11px] leading-snug">{JSON.stringify(m.env.body, null, 2)}</pre>
    </div>
  )
}

export function UnderTheHood({ msgs, viewer, label = 'What the agents did' }: { msgs: Msg[]; viewer: Did; label?: string }) {
  const { store } = useWorld()
  const [open, setOpen] = useState(false)
  const [sel, setSel] = useState<string | null>(null)
  const mine = msgs.filter(m => m.seenBy.includes(viewer))
  return (
    <div className="rounded-lg border bg-background">
      <button className="flex w-full items-center justify-between px-4 py-3 text-left text-sm font-medium hover:bg-muted/50" onClick={() => setOpen(o => !o)}>
        <span>{open ? '▾' : '▸'} {label} <span className="font-normal text-muted-foreground">— {mine.length} signed messages {store.name(viewer)} sent or received</span></span>
      </button>
      {open ? (
        <div className="border-t px-2 py-2">
          <ul className="divide-y text-xs">
            {mine.map(m => (
              <li key={m.key}>
                <button className="flex w-full items-start gap-2 px-2 py-1.5 text-left hover:bg-muted" onClick={() => setSel(s => s === m.key ? null : m.key)}>
                  <span className="mt-1 inline-block size-2 shrink-0 rounded-full" style={{ background: CATEGORY_COLOR[category(m.env.type)] }} />
                  <span className="w-16 shrink-0 tabular-nums text-muted-foreground">{clock(m.at)}</span>
                  <span className="min-w-0 flex-1"><b>{store.name(m.env.from)}</b> → {store.name(m.env.to)}: <span className="text-muted-foreground">{describe(m.env)}</span></span>
                </button>
                {sel === m.key ? <div className="px-2 pb-2"><MessageView m={m} viewer={viewer} onClose={() => setSel(null)} /></div> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** Open a sealed field of the offer as one participant received it; null if that participant has no key. */
export function useSealedField(seq: number | undefined, viewer: Did, path: string) {
  const { reveal } = useWorld()
  const [v, setV] = useState<unknown>(undefined)
  useEffect(() => {
    if (seq === undefined) return
    let live = true
    void reveal(seq).then(rs => { if (live) { const r = rs.find(x => x.path.endsWith(path) && x.recipients.includes(viewer)); setV(r ? r.value : null) } })
    return () => { live = false }
  }, [seq, viewer, path, reveal])
  return v
}
