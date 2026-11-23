// Side panels: message feed and details, deals, balances, journals.
import { useEffect, useMemo, useState } from 'react'
import { Badge } from '#/components/ui/badge'
import { Button } from '#/components/ui/button'
import { ScrollArea } from '#/components/ui/scroll-area'
import { Separator } from '#/components/ui/separator'
import { ToggleGroup, ToggleGroupItem } from '#/components/ui/toggle-group'
import type { Did, ParticipantInfo, Revealed } from '#/lib/types'
import { hasSealed, nameOf, type Deal, type Message } from '#/lib/model'
import { category, CATEGORY_COLOR, describe, money, ROLE_COLOR, type Category } from '#/lib/labels'

type Reg = Map<Did, ParticipantInfo>
const time = (iso: string) => iso.slice(11, 19)
const Dot = ({ color }: { color: string }) => <span className="inline-block size-2 shrink-0 rounded-full" style={{ background: color }} />

function Who({ reg, did }: { reg: Reg; did: Did }) {
  const p = reg.get(did)
  return <span className="font-medium" style={{ color: ROLE_COLOR[p?.role ?? ''] ?? undefined }}>{nameOf(reg, did)}</span>
}

const CATS: Category[] = ['trust', 'catalog', 'search', 'deal', 'money', 'dispute', 'journal']

export function Feed({ msgs, reg, selected, onSelect }: { msgs: Message[]; reg: Reg; selected: string | null; onSelect: (m: Message) => void }) {
  const [cats, setCats] = useState<string[]>(CATS.filter(c => c !== 'journal'))
  const shown = useMemo(() => msgs.filter(m => cats.includes(category(m.env.type))).slice(-400).reverse(), [msgs, cats])
  return (
    <div className="flex h-full flex-col gap-2">
      <ToggleGroup type="multiple" value={cats} onValueChange={setCats} variant="outline" size="sm" className="flex-wrap justify-start">
        {CATS.map(c => <ToggleGroupItem key={c} value={c} className="gap-1 text-xs"><Dot color={CATEGORY_COLOR[c]} />{c}</ToggleGroupItem>)}
      </ToggleGroup>
      <ScrollArea className="min-h-0 flex-1 rounded-md border">
        <ul className="divide-y text-xs">
          {shown.map(m => (
            <li key={m.key} onClick={() => onSelect(m)}
              className={`flex cursor-pointer items-start gap-2 px-2 py-1.5 hover:bg-muted ${selected === m.key ? 'bg-muted' : ''}`}>
              <Dot color={CATEGORY_COLOR[category(m.env.type)]} />
              <div className="min-w-0 flex-1">
                <div className="truncate"><Who reg={reg} did={m.env.from} /> <span className="text-muted-foreground">→</span> <Who reg={reg} did={m.env.to} /></div>
                <div className="truncate text-muted-foreground">{describe(m.env)}</div>
              </div>
              <span className="shrink-0 tabular-nums text-muted-foreground">{time(m.at)}</span>
            </li>
          ))}
        </ul>
      </ScrollArea>
    </div>
  )
}

export function MessageDetail({ m, reg, viewer, revealOn, reveal, onClose }: {
  m: Message; reg: Reg; viewer: Did | null; revealOn: boolean; reveal: (seq: number) => Promise<Revealed[]>; onClose: () => void
}) {
  const [opened, setOpened] = useState<Revealed[] | null>(null)
  const sealed = hasSealed(m.env.body)
  useEffect(() => {
    setOpened(null)
    if (sealed) void reveal(m.revealSeq).then(setOpened)
  }, [m.key, sealed, reveal, m.revealSeq])
  // god mode: open only when the switch is on; a participant sees what its own key opens
  const visibleOpen = (opened ?? []).filter(r => viewer ? r.opened_by === viewer || r.recipients.includes(viewer) : revealOn)
  return (
    <div className="flex h-full flex-col gap-2 text-xs">
      <div className="flex items-center justify-between">
        <Badge style={{ background: CATEGORY_COLOR[category(m.env.type)] }}>{m.env.type}</Badge>
        <Button size="sm" variant="ghost" onClick={onClose}>Back to feed</Button>
      </div>
      <div><Who reg={reg} did={m.env.from} /> → <Who reg={reg} did={m.env.to} /> <span className="text-muted-foreground">· {m.channel.toUpperCase()} · {time(m.at)}</span></div>
      <div className="text-sm">{describe(m.env)}</div>
      <div className="text-muted-foreground">Seen by: {m.seenBy.map(d => nameOf(reg, d)).join(', ')} · signed by sender ✓ · id {m.env.id}{m.env.reply_to ? ` · reply to ${m.env.reply_to}` : ''}</div>
      {sealed && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-2 dark:bg-amber-950">
          <div className="font-medium">🔒 Sealed data in this message</div>
          {(opened ?? []).map(r => (
            <div key={r.path} className="mt-1">
              <span className="font-mono">{r.path}</span> — for {r.recipients.map(d => nameOf(reg, d)).join(', ')}
              {visibleOpen.includes(r) ? <pre className="mt-1 whitespace-pre-wrap rounded bg-background p-1">{JSON.stringify(r.value, null, 2)}</pre>
                : <div className="text-muted-foreground">encrypted — {viewer ? 'this participant has no key for it' : 'turn on "Reveal sealed" to open'}</div>}
            </div>
          ))}
        </div>
      )}
      <Separator />
      <ScrollArea className="min-h-0 flex-1 rounded-md border bg-muted/40">
        <pre className="p-2 font-mono text-[11px] leading-snug">{JSON.stringify(m.env.body, null, 2)}</pre>
      </ScrollArea>
    </div>
  )
}

const STATE_COLOR: Record<string, string> = { locked: '#ca8a04', settled: '#16a34a', refunded: '#64748b' }

export function Deals({ deals, reg, onPick }: { deals: Deal[]; reg: Reg; onPick: (did: Did) => void }) {
  if (!deals.length) return <p className="p-4 text-sm text-muted-foreground">No deals yet.</p>
  return (
    <ScrollArea className="h-full">
      <div className="space-y-2 pr-2">
        {deals.map(d => (
          <div key={d.id} className="rounded-md border p-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="truncate font-medium">{d.title ?? d.id.slice(0, 18) + '…'}</div>
              <Badge style={{ background: STATE_COLOR[d.escrow?.state ?? ''] ?? '#94a3b8' }}>{d.escrow?.state ?? 'agreed'}</Badge>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
              {Object.entries(d.roles).map(([role, did]) => (
                <button key={role} className="hover:underline" onClick={() => onPick(did)}>{role}: <Who reg={reg} did={did} /></button>
              ))}
            </div>
            {d.escrow && (
              <div className="mt-1 text-muted-foreground">
                locked {money(d.escrow.locked, d.escrow.currency)}
                {d.escrow.payouts.filter(p => p.paid !== null).map(p => ` · ${p.role} ${money(p.paid, d.escrow!.currency)}`).join('')}
                {d.escrow.refunded ? ` · refunded ${money(d.escrow.refunded, d.escrow.currency)}` : ''}
              </div>
            )}
            <div className="mt-1 flex flex-wrap gap-1">{d.timeline.map((t, i) => <Badge key={i} variant="outline" className="text-[10px]">{t.what}</Badge>)}</div>
          </div>
        ))}
      </div>
    </ScrollArea>
  )
}

export function Balances({ balances, reg, currency }: { balances: Map<Did, Record<string, number>>; reg: Reg; currency: string }) {
  const rows = [...reg.values()].map(p => ({ p, amount: balances.get(p.did)?.[currency] })).filter(r => r.amount !== undefined).sort((a, b) => a.p.role.localeCompare(b.p.role) || (b.amount! - a.amount!))
  if (!rows.length) return <p className="p-4 text-sm text-muted-foreground">No balances seen yet (participants learn their balance from the ledger subscription).</p>
  return (
    <ScrollArea className="h-full">
      <table className="w-full text-xs">
        <tbody>{rows.map(({ p, amount }) => (
          <tr key={p.did} className="border-b"><td className="py-1"><Dot color={ROLE_COLOR[p.role] ?? '#999'} /> {p.name}</td><td className="text-muted-foreground">{p.role}</td><td className="text-right tabular-nums">{money(amount, currency)}</td></tr>
        ))}</tbody>
      </table>
    </ScrollArea>
  )
}

export function Journals({ recs, reg }: { recs: { author: Did; seq: number; type: string; body: unknown; at: string }[]; reg: Reg }) {
  const shown = recs.slice(-300).reverse()
  return (
    <ScrollArea className="h-full rounded-md border">
      <ul className="divide-y text-xs">
        {shown.map(r => (
          <li key={r.author + r.seq} className="px-2 py-1">
            <Who reg={reg} did={r.author} /> <span className="text-muted-foreground">#{r.seq}</span> <span className="font-mono">{r.type}</span>
            <div className="truncate text-muted-foreground">{String((r.body as { title?: string; name?: string } | null)?.title ?? (r.body as { name?: string } | null)?.name ?? '')}</div>
          </li>
        ))}
      </ul>
    </ScrollArea>
  )
}
