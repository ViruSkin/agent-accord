// Что ходит между источниками (мир симуляции, процессы с ACCORD_TAP), хабом и экраном.
import type { Did, TapEvent } from 'accord-core';

export type Geo = { lat_e6: number; lon_e6: number };

/** Участник для экрана: кто, в какой роли, где на карте. */
export interface ParticipantInfo {
  id: string; role: string; name: string; did: Did; url: string;
  /** Точки на карте: магазины и склады, зона перевозчика, дом покупателя. */
  places?: { name: string; geo: Geo; kind: string }[];
  zone?: { center: Geo; radius_m: number };
  /** Только в симуляции: секретный ключ, чтобы режим «бога» мог открыть запечатанное. */
  secret?: string;
}

export interface Registry { world?: { name: string; center: Geo; currency: string }; participants: ParticipantInfo[] }

/** Событие у хаба: копия из отвода с номером по порядку прихода. */
export interface ObservedEvent extends TapEvent {
  seq: number; source: string;
  /** Тот же конверт уже был (у отправителя): вместо копии — его id. */
  ref?: string;
}

/** Источник → хаб. */
export type SourceMessage =
  | { type: 'hello'; source: string }
  | { type: 'tap'; event: TapEvent }
  | { type: 'registry'; registry: Registry };

/** Хаб → экран. */
export type ViewerMessage =
  | { type: 'snapshot'; registry: Registry; events: ObservedEvent[]; replay: boolean }
  | { type: 'event'; event: ObservedEvent }
  | { type: 'registry'; registry: Registry }
  | { type: 'revealed'; seq: number; values: { path: string; recipients: Did[]; value: unknown; opened_by: Did | null }[] };

/** Экран → хаб. */
export type ViewerRequest = { type: 'reveal'; seq: number };
