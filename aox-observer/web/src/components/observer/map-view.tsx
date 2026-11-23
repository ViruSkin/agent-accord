// OpenStreetMap of Singapore: shops and warehouses, carrier zones, buyers' homes, network services.
// Each message flies as a dot from sender to recipient the moment it happens.
import { useEffect, useMemo } from 'react'
import { MapContainer, TileLayer, CircleMarker, Circle, Tooltip, Polyline, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import type { Did, ObservedEvent, ParticipantInfo } from '#/lib/types'
import { category, CATEGORY_COLOR, ROLE_COLOR } from '#/lib/labels'
import { positions, type LatLng } from './positions'

interface Props {
  participants: ParticipantInfo[]
  onEvent: (fn: (e: ObservedEvent) => void) => () => void
  /** Only animate what this participant saw (null — everything). */
  viewer: Did | null
  selected: { from: Did; to: Did } | null
  focus: Did | null
  onPick: (did: Did) => void
}

/** Flying dots: one per new message, removed when it lands. Animation frames, no timers. */
function Flights({ pos, onEvent, viewer }: { pos: Map<Did, LatLng>; onEvent: Props['onEvent']; viewer: Did | null }) {
  const map = useMap()
  useEffect(() => {
    const seen = new Set<string>()
    const flying = new Set<{ m: L.CircleMarker; a: LatLng; b: LatLng; t0: number }>()
    let raf: number | null = null
    const tick = (now: number) => {
      for (const f of flying) {
        const k = Math.min(1, (now - f.t0) / 900)
        f.m.setLatLng([f.a[0] + (f.b[0] - f.a[0]) * k, f.a[1] + (f.b[1] - f.a[1]) * k])
        if (k >= 1) { f.m.remove(); flying.delete(f) }
      }
      raf = flying.size ? requestAnimationFrame(tick) : null
    }
    return onEvent(e => {
      const env = e.envelope
      if (!env || seen.has(env.id) || (viewer && e.seen_by !== viewer)) return
      seen.add(env.id)
      const a = pos.get(env.from), b = pos.get(env.to)
      if (!a || !b || flying.size > 60) return
      const m = L.circleMarker(a, { radius: 4, color: CATEGORY_COLOR[category(env.type)], fillOpacity: 1, weight: 1 }).addTo(map)
      flying.add({ m, a, b, t0: performance.now() })
      if (raf === null) raf = requestAnimationFrame(tick)
    })
  }, [map, pos, onEvent, viewer])
  return null
}

function Focus({ at }: { at: LatLng | null }) {
  const map = useMap()
  useEffect(() => { if (at) map.flyTo(at, Math.max(map.getZoom(), 13), { duration: 0.6 }) }, [map, at])
  return null
}

export default function MapView({ participants, onEvent, viewer, selected, focus, onPick }: Props) {
  const pos = useMemo(() => positions(participants), [participants])
  const line = selected && pos.get(selected.from) && pos.get(selected.to) ? [pos.get(selected.from)!, pos.get(selected.to)!] : null
  return (
    <MapContainer center={[1.33, 103.82]} zoom={11} className="h-full w-full" preferCanvas>
      <TileLayer url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19}
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' />
      {participants.filter(p => p.zone).map(p => (
        <Circle key={p.did + 'z'} center={[p.zone!.center.lat_e6 / 1e6, p.zone!.center.lon_e6 / 1e6]} radius={p.zone!.radius_m}
          pathOptions={{ color: ROLE_COLOR.carrier, weight: 1, fillOpacity: 0.03, dashArray: '4 6' }} />
      ))}
      {participants.flatMap(p => {
        const color = ROLE_COLOR[p.role] ?? '#64748b'
        const dim = viewer !== null && viewer !== p.did
        const places = p.places?.length ? p.places.map(pl => ({ ...pl, at: [pl.geo.lat_e6 / 1e6, pl.geo.lon_e6 / 1e6] as LatLng })) : pos.get(p.did) ? [{ name: p.role, kind: p.role, at: pos.get(p.did)! }] : []
        return places.map((pl, i) => (
          <CircleMarker key={p.did + i} center={pl.at} radius={pl.kind === 'warehouse' ? 5 : p.role === 'buyer' ? 5 : 7}
            pathOptions={{ color, fillColor: color, fillOpacity: dim ? 0.25 : 0.85, weight: focus === p.did ? 3 : 1 }}
            eventHandlers={{ click: () => onPick(p.did) }}>
            <Tooltip direction="top" offset={[0, -6]}>
              <div className="text-xs"><b>{p.name}</b><br />{p.role}{pl.kind !== p.role ? ` · ${pl.name}` : ''}</div>
            </Tooltip>
          </CircleMarker>
        ))
      })}
      {line && <Polyline positions={line} pathOptions={{ color: '#111827', weight: 2, dashArray: '6 6' }} />}
      <Flights pos={pos} onEvent={onEvent} viewer={viewer} />
      <Focus at={focus ? pos.get(focus) ?? null : null} />
    </MapContainer>
  )
}
