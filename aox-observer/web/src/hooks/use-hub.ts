// Live connection to the observer hub: snapshot first, then every event as it happens (WebSocket push).
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ObservedEvent, Registry, Revealed, ViewerMessage } from '#/lib/types'

export type HubStatus = 'connecting' | 'live' | 'closed'

export function useHub(url: string, paused: boolean) {
  const [registry, setRegistry] = useState<Registry>({ participants: [] })
  const [events, setEvents] = useState<ObservedEvent[]>([])
  const [status, setStatus] = useState<HubStatus>('connecting')
  const [replay, setReplay] = useState(false)
  const all = useRef<ObservedEvent[]>([])
  const fresh = useRef<ObservedEvent[]>([])
  const listeners = useRef(new Set<(e: ObservedEvent) => void>())
  const ws = useRef<WebSocket | null>(null)
  const pending = useRef(new Map<number, (v: Revealed[]) => void>())
  const frame = useRef<number | null>(null)
  const pausedRef = useRef(paused)
  pausedRef.current = paused

  // batch renders to animation frames: bursts of hundreds of events cost one render
  const schedule = useCallback(() => {
    if (frame.current !== null || pausedRef.current) return
    frame.current = requestAnimationFrame(() => { frame.current = null; setEvents(all.current.slice()) })
  }, [])

  useEffect(() => { if (!paused) schedule() }, [paused, schedule])

  useEffect(() => {
    setStatus('connecting')
    const s = new WebSocket(url)
    ws.current = s
    s.onopen = () => setStatus('live')
    s.onclose = () => setStatus('closed')
    s.onmessage = m => {
      const msg = JSON.parse(String(m.data)) as ViewerMessage
      if (msg.type === 'snapshot') { setRegistry(msg.registry); setReplay(msg.replay); all.current = msg.events; schedule() }
      else if (msg.type === 'registry') setRegistry(msg.registry)
      else if (msg.type === 'event') {
        all.current.push(msg.event)
        fresh.current.push(msg.event)
        if (!pausedRef.current) for (const fn of listeners.current) fn(msg.event)
        schedule()
      } else if (msg.type === 'revealed') { pending.current.get(msg.seq)?.(msg.values); pending.current.delete(msg.seq) }
    }
    return () => { s.close() }
  }, [url, schedule])

  /** Ask the hub to open sealed parts of an event (god mode: with the simulation's keys). */
  const reveal = useCallback((seq: number) => new Promise<Revealed[]>(res => {
    pending.current.set(seq, res)
    ws.current?.send(JSON.stringify({ type: 'reveal', seq }))
  }), [])

  /** Subscribe to each new event as it arrives (for map animations). */
  const onEvent = useCallback((fn: (e: ObservedEvent) => void) => { listeners.current.add(fn); return () => { listeners.current.delete(fn) } }, [])

  return { registry, events, status, replay, reveal, onEvent }
}
