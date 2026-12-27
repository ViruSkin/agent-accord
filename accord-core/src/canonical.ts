// Каноническая сериализация. spec: 02 §Каноническая сериализация
import canonicalize from 'canonicalize';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from './bytes.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Проверяет, что значение допустимо в данных Accord: только JSON-типы, числа — безопасные целые. */
export function assertAccordJson(value: unknown, path = '$'): asserts value is Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(`${path}: число должно быть безопасным целым, получено ${value}`);
    return;
  }
  if (Array.isArray(value)) { value.forEach((v, i) => assertAccordJson(v, `${path}[${i}]`)); return; }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) throw new TypeError(`${path}.${k}: undefined недопустим`);
      assertAccordJson(v, `${path}.${k}`);
    }
    return;
  }
  throw new TypeError(`${path}: недопустимый тип ${typeof value}`);
}

/** JCS (RFC 8785) в UTF-8. */
export function canonicalString(value: unknown): string {
  assertAccordJson(value);
  const s = canonicalize(value);
  if (s === undefined) throw new TypeError('не удалось канонизировать значение');
  return s;
}

export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalString(value));

export type HashId = `sha256:${string}`;
export const HASH_ID_RE = /^sha256:[0-9a-f]{64}$/;

/** Идентификатор-хеш: "sha256:" + hex(SHA-256(канонические байты)). */
export const hashId = (value: unknown): HashId => `sha256:${toHex(sha256(canonicalBytes(value)))}`;
