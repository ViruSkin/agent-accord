// Where each participant sits on the map. Shops, carriers and buyers have real places; network services
// (ledger, indexes, notary, arbiters, insurer) have none — they are drawn in a row in the Singapore Strait.
import type { Did, ParticipantInfo } from '#/lib/types'

export type LatLng = [number, number]
const SERVICE_ROLES = ['accreditor', 'verifier', 'ledger', 'indexer', 'arbiter', 'insurer']

export function positions(ps: ParticipantInfo[]): Map<Did, LatLng> {
  const out = new Map<Did, LatLng>()
  const services = ps.filter(p => SERVICE_ROLES.includes(p.role))
  services.forEach((p, i) => out.set(p.did, [1.205, 103.66 + i * (0.34 / Math.max(1, services.length - 1))]))
  for (const p of ps) {
    if (out.has(p.did)) continue
    const g = p.places?.[0]?.geo ?? p.zone?.center
    if (g) out.set(p.did, [g.lat_e6 / 1e6, g.lon_e6 / 1e6])
  }
  return out
}
