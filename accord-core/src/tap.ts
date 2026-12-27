// Отвод для наблюдателя (только для демонстраций и отладки, вне протокола). Если отвод не включён,
// ничего не делает. Включается в коде (onTap / tapTo — постоянное соединение с хабом, для мира в одном
// процессе) или переменной окружения ACCORD_TAP_DIR=<папка> — тогда каждый процесс синхронно дописывает
// копии в свой файл <папка>/<pid>.jsonl: ничего не теряется при выходе, и процесс ничто не держит.
// Хаб узнаёт о новых строках по уведомлению файловой системы.
// Точки отвода: отправка и приём конвертов (HTTP и WebSocket), новые записи журналов.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Did } from './identity.ts';
import type { Envelope } from './envelope.ts';
import type { SignedRecord } from './record.ts';

export interface TapEvent {
  at: string;
  /** Чей код это видел: отправитель, получатель или автор записи. По этому полю строится «кто как видит». */
  seen_by: Did;
  dir: 'out' | 'in' | 'record';
  channel: 'http' | 'ws' | 'log';
  envelope?: Envelope;
  record?: SignedRecord;
}

const sinks = new Set<(e: TapEvent) => void>();

/** Подключить приёмник копий. Возвращает отключение. */
export function onTap(fn: (e: TapEvent) => void): () => void { sinks.add(fn); return () => sinks.delete(fn); }

export const tapActive = () => sinks.size > 0;

export function tap(e: Omit<TapEvent, 'at'>): void {
  if (!sinks.size) return;
  const ev = { at: new Date().toISOString(), ...e };
  for (const fn of sinks) { try { fn(ev); } catch { /* наблюдатель не должен ломать участника */ } }
}

/**
 * Слать копии наблюдателю по WebSocket. Пока соединение не открылось — копии копятся.
 * source — имя процесса для журнала наблюдателя.
 */
export function tapTo(url: string, source: string): { close(): void; send(msg: unknown): void } {
  const queue: string[] = [];
  const ws = new WebSocket(url);
  const send = (m: unknown) => { const s = JSON.stringify(m); if (ws.readyState === WebSocket.OPEN) ws.send(s); else queue.push(s); };
  ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello', source })); for (const s of queue.splice(0)) ws.send(s); };
  const off = onTap(e => send({ type: 'tap', event: e }));
  return { send, close: () => { off(); ws.close(); } };
}

/** Отвод в файл: строка JSON на событие, синхронно. */
export function tapToFile(dir: string, source: string): () => void {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${process.pid}.jsonl`);
  appendFileSync(f, JSON.stringify({ type: 'hello', source }) + '\n');
  return onTap(e => appendFileSync(f, JSON.stringify({ type: 'tap', event: e }) + '\n'));
}

const envDir = typeof process !== 'undefined' ? process.env?.ACCORD_TAP_DIR : undefined;
if (envDir) tapToFile(envDir, process.argv.slice(1).map(a => a.replace(/^.*\/(accord-[^/]+\/)/, '$1')).join(' '));
