// Tap for the observer (for demos and debugging only, outside the protocol). If the tap is not enabled,
// it does nothing. Enabled in code (onTap / tapTo — a persistent connection to the hub, for a world in one
// process) or by the environment variable ACCORD_TAP_DIR=<folder> — then each process synchronously appends
// copies to its own file <folder>/<pid>.jsonl: nothing is lost on exit, and nothing keeps the process alive.
// The hub learns of new lines from a file system notification.
// Tap points: sending and receiving envelopes (HTTP and WebSocket), new journal records.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Did } from './identity.ts';
import type { Envelope } from './envelope.ts';
import type { SignedRecord } from './record.ts';

export interface TapEvent {
  at: string;
  /** Whose code saw it: the sender, the recipient or the author of the record. The "who sees what" view is built on this field. */
  seen_by: Did;
  dir: 'out' | 'in' | 'record';
  channel: 'http' | 'ws' | 'log';
  envelope?: Envelope;
  record?: SignedRecord;
}

const sinks = new Set<(e: TapEvent) => void>();

/** Connect a sink for copies. Returns a disconnect function. */
export function onTap(fn: (e: TapEvent) => void): () => void { sinks.add(fn); return () => sinks.delete(fn); }

export const tapActive = () => sinks.size > 0;

export function tap(e: Omit<TapEvent, 'at'>): void {
  if (!sinks.size) return;
  const ev = { at: new Date().toISOString(), ...e };
  for (const fn of sinks) { try { fn(ev); } catch { /* the observer must not break a participant */ } }
}

/**
 * Send copies to the observer over WebSocket. Until the connection opens, copies accumulate.
 * source — the process name for the observer's log.
 */
export function tapTo(url: string, source: string): { close(): void; send(msg: unknown): void } {
  const queue: string[] = [];
  const ws = new WebSocket(url);
  const send = (m: unknown) => { const s = JSON.stringify(m); if (ws.readyState === WebSocket.OPEN) ws.send(s); else queue.push(s); };
  ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello', source })); for (const s of queue.splice(0)) ws.send(s); };
  const off = onTap(e => send({ type: 'tap', event: e }));
  return { send, close: () => { off(); ws.close(); } };
}

/** Tap into a file: a JSON line per event, synchronously. */
export function tapToFile(dir: string, source: string): () => void {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${process.pid}.jsonl`);
  appendFileSync(f, JSON.stringify({ type: 'hello', source }) + '\n');
  return onTap(e => appendFileSync(f, JSON.stringify({ type: 'tap', event: e }) + '\n'));
}

const envDir = typeof process !== 'undefined' ? process.env?.ACCORD_TAP_DIR : undefined;
if (envDir) tapToFile(envDir, process.argv.slice(1).map(a => a.replace(/^.*\/(accord-[^/]+\/)/, '$1')).join(' '));
