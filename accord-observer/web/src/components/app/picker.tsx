// Whose screen to open: a window with a search and tabs instead of one endless list. It stays usable with hundreds of participants.
import { useEffect, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { ParticipantInfo } from '#/lib/types'

export function Picker({ me, groups, pathOf }: { me?: ParticipantInfo; groups: { label: string; list: ParticipantInfo[] }[]; pathOf: (p: ParticipantInfo) => string }) {
  const box = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false), [q, setQ] = useState(''), [tab, setTab] = useState('')
  useEffect(() => { if (open) { setQ(''); setTab(''); box.current?.showModal(); input.current?.focus() } else box.current?.close() }, [open])
  const find = q.trim().toLowerCase(), close = () => setOpen(false)
  const shown = groups.map(g => ({ ...g, list: g.list.filter(p => !find || p.name.toLowerCase().includes(find)) }))
    .filter(g => g.list.length && (find || !tab || g.label === tab))
  const chip = (on: boolean) => 'shrink-0 rounded-full px-3 py-1 text-sm ' + (on ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200')
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="flex h-8 max-w-52 items-center gap-1.5 rounded-lg border bg-white px-3 text-sm hover:bg-slate-50">
        <span aria-hidden>👀</span><span className="truncate">{me ? me.name : 'View as…'}</span>
      </button>
      <dialog ref={box} aria-label="Whose screen to open" onClose={close} onClick={e => { if (e.target === box.current) close() }}
        className="m-auto w-[min(44rem,calc(100vw-1.5rem))] rounded-2xl border bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-900/40">
        {open ? <div className="flex h-[min(34rem,80vh)] flex-col">
          <div className="border-b p-4">
            <div className="flex items-center gap-2">
              <input ref={input} value={q} onChange={e => setQ(e.target.value)} placeholder="Whose screen to open? Type a name" aria-label="Search by name" className="h-10 min-w-0 flex-1 rounded-lg border px-3 outline-none focus:border-indigo-500" />
              <button type="button" onClick={close} aria-label="Close" className="h-10 w-10 rounded-lg text-slate-500 hover:bg-slate-100">✕</button>
            </div>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <button type="button" onClick={() => { setTab(''); setQ('') }} className={chip(!tab && !find)}>All</button>
              {groups.filter(g => g.list.length).map(g => <button type="button" key={g.label} onClick={() => { setTab(g.label); setQ('') }} className={chip(tab === g.label && !find)}>{g.label} <span className="opacity-60">{g.list.length}</span></button>)}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-4">
            {shown.length ? shown.map(g => <section key={g.label} className="mb-4 last:mb-0">
              <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-slate-500 uppercase">{g.label}</h3>
              <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                {g.list.map(p => <Link key={p.did} to={pathOf(p) as string} onClick={close} className={'truncate rounded-lg px-2.5 py-1.5 text-sm hover:bg-indigo-50 hover:text-indigo-700 ' + (p.did === me?.did ? 'bg-indigo-50 font-medium text-indigo-700' : '')}>{p.name}</Link>)}
              </div>
            </section>) : <p className="text-sm text-slate-500">Nobody with this name.</p>}
          </div>
        </div> : null}
      </dialog>
    </>
  )
}
