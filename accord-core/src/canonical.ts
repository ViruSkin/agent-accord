// Canonical serialization. spec: 02 §Canonical serialization
import canonicalize from 'canonicalize';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from './bytes.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Checks that a value is allowed in Accord data: JSON types only, numbers are safe integers. */
export function assertAccordJson(value: unknown, path = '$'): asserts value is Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(`${path}: the number must be a safe integer, got ${value}`);
    return;
  }
  if (Array.isArray(value)) { value.forEach((v, i) => assertAccordJson(v, `${path}[${i}]`)); return; }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) throw new TypeError(`${path}.${k}: undefined is not allowed`);
      assertAccordJson(v, `${path}.${k}`);
    }
    return;
  }
  throw new TypeError(`${path}: type not allowed: ${typeof value}`);
}

/** JCS (RFC 8785) in UTF-8. */
export function canonicalString(value: unknown): string {
  assertAccordJson(value);
  const s = canonicalize(value);
  if (s === undefined) throw new TypeError('could not canonicalize the value');
  return s;
}

export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalString(value));

export type HashId = `sha256:${string}`;
export const HASH_ID_RE = /^sha256:[0-9a-f]{64}$/;

/** Hash identifier: "sha256:" + hex(SHA-256(canonical bytes)). */
export const hashId = (value: unknown): HashId => `sha256:${toHex(sha256(canonicalBytes(value)))}`;

/** The same data, whatever order its fields came in: another implementation writes them in its own order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  const text = (x: unknown) => canonicalString(JSON.parse(JSON.stringify(x)));
  return JSON.stringify(a) === JSON.stringify(b) || text(a) === text(b);
}
