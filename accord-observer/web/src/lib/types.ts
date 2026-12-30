// Data shapes shared with the observer hub (see ../../src/types.ts). Kept local so the web app has no server deps.
export type Did = string
export type Geo = { lat_e6: number; lon_e6: number }

export interface Envelope { v: 0; id: string; from: Did; to: Did; type: string; reply_to: string | null; created_at: string; expires_at: string; body: unknown; sig: string }
export interface SignedRecord { author: Did; seq: number; type: string; schema?: string | null; body: unknown; created_at?: string; visibility?: string }

export interface ObservedEvent {
  seq: number; source: string; at: string; seen_by: Did
  dir: 'out' | 'in' | 'record'; channel: 'http' | 'ws' | 'log'
  envelope?: Envelope; record?: SignedRecord
  /** The same envelope was already sent (seen by the other side): only its id. */
  ref?: string
}

export interface ParticipantInfo {
  id: string; role: string; name: string; did: Did; url: string
  places?: { name: string; geo: Geo; kind: string }[]
  zone?: { center: Geo; radius_m: number }
  /** Who has checked the documents. */ passport?: Did
  profile?: Record<string, unknown>
}
export interface Registry { world?: { name: string; center: Geo; currency: string }; participants: ParticipantInfo[] }

export type ViewerMessage =
  | { type: 'snapshot'; registry: Registry; events: ObservedEvent[]; replay: boolean; /** How much each of those who run the world has done: '<type' received, '>type' sent, '+type' written in its journal. */ tally?: Record<Did, Record<string, number>> }
  | { type: 'event'; event: ObservedEvent }
  | { type: 'registry'; registry: Registry }
  | { type: 'revealed'; seq: number; values: Revealed[] }

export interface Revealed { path: string; recipients: Did[]; value: unknown; opened_by: Did | null }
