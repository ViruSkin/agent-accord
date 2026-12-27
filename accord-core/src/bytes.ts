// Вспомогательные функции для байтов и кодировок.
import { base64urlnopad, hex } from '@scure/base';

const enc = new TextEncoder();

export const utf8 = (s: string): Uint8Array => enc.encode(s);
export const toHex = (b: Uint8Array): string => hex.encode(b);
export const fromHex = (s: string): Uint8Array => hex.decode(s);
export const toB64u = (b: Uint8Array): string => base64urlnopad.encode(b);
export const fromB64u = (s: string): Uint8Array => base64urlnopad.decode(s);

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
