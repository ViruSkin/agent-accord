// One live connection to the observer hub for the whole app: snapshot first, then each event as it happens.
// The store processes every event once; screens re-render at most once per animation frame.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { WorldStore } from '#/lib/store'
import type { Revealed, ViewerMessage } from '#/lib/types'

export type HubStatus = 'connecting' | 'live' | 'closed'
interface Ctx { store: WorldStore; status: HubStatus; replay: boolean; reveal: (seq: number) => Promise<Revealed[]> }
const WorldCtx = createContext<Ctx | null>(null)

export function WorldProvider({ url, children }: { url: string; children: React.ReactNode }) {
  const store = useMemo(() => new WorldStore(), [])
  const [status, setStatus] = useState<HubStatus>('connecting')
  const [replay, setReplay] = useState(false)
  const ws = useRef<WebSocket | null>(null)
  const pending = useRef(new Map<number, ((v: Revealed[]) => void)[]>())
  const cache = useRef(new Map<number, Revealed[]>())
  const frame = useRef<number | null>(null)

  /** Open sealed parts of an event with the simulation's keys (each screen shows only what its participant's key opens). */
  const reveal = useCallback((seq: number) => new Promise<Revealed[]>(res => {
    const hit = cache.current.get(seq)
    if (hit) return res(hit)
    const list = pending.current.get(seq) ?? []
    list.push(res)
    pending.current.set(seq, list)
    if (list.length === 1) ws.current?.send(JSON.stringify({ type: 'reveal', seq }))
  }), [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const notify = () => { if (frame.current === null) frame.current = requestAnimationFrame(() => { frame.current = null; store.notify() }) }
    // the goods in the offer are sealed for the parties — open them through the hub and add them to the order
    store.onSealed = (key, seq) => { void reveal(seq).then(v => { store.unsealOrder(key, v); notify() }) }
    let stopped = false, attempt = 0, timer: ReturnType<typeof setTimeout> | undefined
    // the hub restarted or the connection broke: connect again at once, then with a growing pause; the hub starts with a snapshot
    const connect = () => {
      const s = new WebSocket(url)
      ws.current = s
      s.onopen = () => { attempt = 0; setStatus('live') }
      s.onclose = () => { if (stopped) return; setStatus('closed'); pending.current.clear(); cache.current.clear(); timer = setTimeout(connect, attempt ? Math.min(5000, 100 * 2 ** attempt) : 0); attempt++ }
      s.onmessage = m => {
        const msg = JSON.parse(String(m.data)) as ViewerMessage
        if (msg.type === 'snapshot') { store.reset(); store.setRegistry(msg.registry); setReplay(msg.replay); for (const e of msg.events) store.ingest(e); if (msg.tally) store.setTally(msg.tally); notify() }
        else if (msg.type === 'registry') { store.setRegistry(msg.registry); notify() }
        else if (msg.type === 'event') { store.ingest(msg.event); notify() }
        else if (msg.type === 'revealed') {
          cache.current.set(msg.seq, msg.values)
          for (const fn of pending.current.get(msg.seq) ?? []) fn(msg.values)
          pending.current.delete(msg.seq)
        }
      }
    }
    connect()
    return () => { stopped = true; clearTimeout(timer); store.onSealed = undefined; ws.current?.close() }
  }, [url, store, reveal])

  const value = useMemo(() => ({ store, status, replay, reveal }), [store, status, replay, reveal])
  return <WorldCtx.Provider value={value}>{children}</WorldCtx.Provider>
}

/** The store and a version number that changes on every batch of new events. */
export function useWorld() {
  const ctx = useContext(WorldCtx)
  if (!ctx) throw new Error('useWorld outside WorldProvider')
  const version = useSyncExternalStore(ctx.store.subscribe, ctx.store.getVersion, () => 0)
  return { ...ctx, version }
}
