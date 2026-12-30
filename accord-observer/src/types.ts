// What travels between the sources (the simulated world, processes with ACCORD_TAP), the hub and the screen.
import type { Did, TapEvent } from 'accord-core';

export type Geo = { lat_e6: number; lon_e6: number };

/** A participant for the screen: who, in what role, where on the map. */
export interface ParticipantInfo {
  id: string; role: string; name: string; did: Did; url: string;
  /** Points on the map: shops and warehouses, a carrier's zone, a buyer's home. */
  places?: { name: string; geo: Geo; kind: string }[];
  zone?: { center: Geo; radius_m: number };
  /** Who has checked the documents. */ passport?: Did;
  /** Simulation only: the secret key, so that "god mode" can open sealed content. */
  secret?: string;
  /** The commitment to the next key set: the did is made from it too (simulation only, together with secret). */
  next?: string;
}

export interface Registry { world?: { name: string; center: Geo; currency: string }; participants: ParticipantInfo[] }

/** An event in the hub: a copy from the tap, numbered in order of arrival. */
export interface ObservedEvent extends TapEvent {
  seq: number; source: string;
  /** The same envelope has already been here (from the sender): its id instead of a copy. */
  ref?: string;
}

/** Source → hub. */
export type SourceMessage =
  | { type: 'hello'; source: string }
  | { type: 'tap'; event: TapEvent }
  | { type: 'registry'; registry: Registry };

/** How much each of those who run the world has done since it started: did → '<type' received, '>type' sent, '+type' written in its journal → times. */
export type Tally = Record<Did, Record<string, number>>;

/** Hub → screen. */
export type ViewerMessage =
  | { type: 'snapshot'; registry: Registry; events: ObservedEvent[]; replay: boolean; tally?: Tally }
  | { type: 'event'; event: ObservedEvent }
  | { type: 'registry'; registry: Registry }
  | { type: 'revealed'; seq: number; values: { path: string; recipients: Did[]; value: unknown; opened_by: Did | null }[] };

/** Screen → hub. */
export type ViewerRequest = { type: 'reveal'; seq: number };
