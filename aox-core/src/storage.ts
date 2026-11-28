// Хранилище: роль ядра (spec 13, ADR 0032). Хранит и раздаёт за участника то, что он не может или не хочет раздавать
// сам: файлы (по отпечатку содержимого) и зеркало его журнала. Хранилищу не нужно доверять: файл проверяется по
// отпечатку, записи журнала — подписью автора и цепочкой. Закрытого содержимого хранилище не видит.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, toHex, utf8 } from './bytes.ts';
import { createEnvelope, type Envelope } from './envelope.ts';
import { request, HttpChannel, type Requester } from './http.ts';
import { verifyChain, isRedacted, type LogHead } from './log.ts';
import { fetchLog } from './logsync.ts';
import { subscribeStream, type StreamSubscription } from './ws.ts';
import type { SignedRecord } from './record.ts';
import type { EscrowPlan, Cond } from './fulfillment.ts';

/** Запись в журнале автора: где лежат его зеркала (публичная, последняя действует). */
export const RT_STORAGE = 'aox.storage';
export interface StorageRef { did: Did; url: string }
export interface StorageBody { mirrors: StorageRef[] }

export const MT_STORAGE_MIRROR = 'storage.mirror';        // автор → хранилище: держи зеркало моего журнала, вот адрес
export const MT_STORAGE_MIRRORING = 'storage.mirroring';
export const MT_STORAGE_LOG_GET = 'storage.log.get';      // читатель → хранилище: страница журнала автора
export const MT_STORAGE_LOG_RECORDS = 'storage.log.records';
export const MT_STORAGE_LOG_SUBSCRIBE = 'storage.log.subscribe';
export const MT_STORAGE_LOG_PUSH = 'storage.log.push';
export const MT_STORAGE_PUT = 'storage.put';              // владелец → хранилище: хочу загрузить файл { blob, size, until }
export const MT_STORAGE_UPLOAD = 'storage.upload';        // ответ: одноразовый токен для загрузки байтов
export const BLOB_PATH = '/blob/';
export const MAX_BLOB_BYTES = 64 << 20;

/** Отпечаток файла — его адрес в любом хранилище. */
export const blobId = (bytes: Uint8Array): HashId => `sha256:${toHex(sha256(bytes))}` as HashId;

// ---------- квитанция хранилища ----------
export const STORAGE_RECEIPT_DOMAIN = 'aox/storage-receipt/v0\n';
/** Хранилище обязуется держать и отдавать: файл (blob) или зеркало журнала (author). until — до какого времени. */
export interface StorageReceipt { v: 0; storage: Did; owner: Did; blob?: HashId; size?: number; author?: Did; head?: LogHead | null; until: string; at: string; sig: string }
const receiptBytes = (r: Omit<StorageReceipt, 'sig'>) => concat(utf8(STORAGE_RECEIPT_DOMAIN), canonicalBytes(Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== 'sig' && v !== undefined)) as Json));
export function signStorageReceipt(keys: KeyPair, r: Omit<StorageReceipt, 'sig' | 'storage' | 'v'>): StorageReceipt {
  const u = { v: 0 as const, storage: keys.did, ...r };
  return { ...u, sig: toB64u(signBytes(keys, receiptBytes(u))) };
}
export function storageReceiptErrors(raw: unknown, expect: { storage?: Did; owner?: Did; blob?: HashId; author?: Did } = {}): string[] {
  const r = raw as StorageReceipt;
  if (!r || r.v !== 0 || !isDid(r.storage) || !isDid(r.owner) || typeof r.until !== 'string' || typeof r.at !== 'string' || typeof r.sig !== 'string') return ['квитанция хранилища: поля'];
  if (expect.storage && r.storage !== expect.storage) return ['квитанция от другого хранилища'];
  if (expect.owner && r.owner !== expect.owner) return ['квитанция другому владельцу'];
  if (expect.blob && r.blob !== expect.blob) return ['квитанция на другой файл'];
  if (expect.author && r.author !== expect.author) return ['квитанция на зеркало другого журнала'];
  try { if (!verifyBytes(r.storage, fromB64u(r.sig), receiptBytes(r))) return ['подпись квитанции не сходится']; } catch { return ['подпись квитанции']; }
  return [];
}

// ---------- файлы ----------
/**
 * Загрузить файл в хранилище; вернуть проверенную квитанцию. Два шага: подписанное сообщение storage.put
 * { blob, size, until } → одноразовый токен; затем байты POST /blob/<отпечаток>?token=… (без подписи в заголовке:
 * постквантовая подпись в него не помещается).
 */
export async function putBlob(url: string, keys: KeyPair, storage: Did, bytes: Uint8Array, until: Date): Promise<StorageReceipt> {
  const id = blobId(bytes);
  const up = await request(new HttpChannel(url), keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_PUT, body: { blob: id, size: bytes.length, until: until.toISOString() } }), MT_STORAGE_UPLOAD);
  const token = (up.body as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') throw new Error('хранилище не дало токена загрузки');
  const r = await fetch(new URL(BLOB_PATH + id + '?token=' + encodeURIComponent(token), url), { method: 'POST', body: bytes as Uint8Array<ArrayBuffer> });
  const j = await r.json() as StorageReceipt | { error: string };
  if (!r.ok) throw new Error(`хранилище не приняло файл: ${(j as { error?: string }).error ?? r.status}`);
  const e = storageReceiptErrors(j, { storage, owner: keys.did, blob: blobId(bytes) });
  if (e.length) throw new Error(e.join('; '));
  return j as StorageReceipt;
}

/** Скачать файл у любого хранилища или кэша и проверить по отпечатку. Подменённый файл — ошибка. */
export async function getBlob(url: string, id: HashId): Promise<Uint8Array> {
  const r = await fetch(new URL(BLOB_PATH + id, url), { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`файла нет: ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  if (blobId(b) !== id) throw new Error('файл не совпадает с отпечатком: хранилище отдало другое');
  return b;
}

// ---------- зеркало журнала ----------
/** Последняя запись автора о его зеркалах. */
export function mirrorsOf(records: SignedRecord[]): StorageRef[] {
  const r = records.filter(x => x.type === RT_STORAGE && x.visibility === 'public').at(-1);
  const m = (r?.body as unknown as StorageBody | undefined)?.mirrors;
  return Array.isArray(m) ? m.filter(x => isDid(x?.did) && typeof x?.url === 'string') : [];
}

/** Попросить хранилище держать зеркало журнала: url — откуда его забирать (узел автора). */
export async function askMirror(ch: Requester, keys: KeyPair, storage: Did, url: string): Promise<StorageReceipt> {
  const res = await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_MIRROR, body: { url } }), MT_STORAGE_MIRRORING);
  const e = storageReceiptErrors(res.body, { storage, owner: keys.did, author: keys.did });
  if (e.length) throw new Error(e.join('; '));
  return res.body as unknown as StorageReceipt;
}

/** Журнал автора из зеркала: цепочка проверяется (подписи автора), заглушки закрытых записей — на своих местах. */
export async function fetchMirroredLog(ch: Requester, keys: KeyPair, storage: Did, author: Did, anchor?: LogHead): Promise<{ records: SignedRecord[]; head: LogHead | null }> {
  const all: unknown[] = [];
  let from = anchor ? anchor.seq + 1 : 0;
  for (;;) {
    const res: Envelope = await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_LOG_GET, body: { author, from_seq: from, limit: 200 } }), MT_STORAGE_LOG_RECORDS);
    const page = (res.body as { records?: unknown[] } | null)?.records ?? [];
    all.push(...page);
    if (page.length < 200) break;
    from += page.length;
  }
  const chk = verifyChain(all, anchor ?? undefined);
  if (!chk.ok) throw new Error(`зеркало ${storage}: журнал ${author} не прошёл проверку: ${chk.errors.map(e => e.error).join('; ')}`);
  if (chk.head && chk.head.author !== author) throw new Error('зеркало отдало чужой журнал');
  return { records: all.filter(r => !isRedacted(r)) as SignedRecord[], head: chk.head };
}

/**
 * Прочитать журнал автора откуда получится: у самого автора и у его зеркал. Берётся самая длинная проверенная
 * цепочка: зеркало может отстать, но подделать записи автора не может. Нигде нет — ошибка.
 */
export async function fetchLogAny(keys: KeyPair, author: Did, sources: { author?: Requester; mirrors?: { did: Did; channel: Requester }[] }, anchor?: LogHead): Promise<{ records: SignedRecord[]; head: LogHead | null; from: Did | 'author' }> {
  const tries: Promise<{ records: SignedRecord[]; head: LogHead | null; from: Did | 'author' }>[] = [];
  if (sources.author) tries.push(fetchLog(sources.author, keys, author, anchor).then(r => ({ ...r, from: 'author' as const })));
  for (const m of sources.mirrors ?? []) tries.push(fetchMirroredLog(m.channel, keys, m.did, author, anchor).then(r => ({ ...r, from: m.did })));
  const got = (await Promise.allSettled(tries)).flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  if (!got.length) throw new Error(`журнал ${author} недоступен ни у автора, ни у зеркал`);
  return got.sort((a, b) => (b.head?.seq ?? -1) - (a.head?.seq ?? -1))[0]!;
}

/**
 * Подписка на журнал автора через зеркало: каждая порция проверяется как продолжение известной головы (подписи
 * автора), чужие и подменённые записи — ошибка. Так миллион читателей ходят к зеркалам, а не к узлу автора.
 */
export function subscribeMirroredLog(url: string, keys: KeyPair, storage: Did, author: Did, opts: { anchor?: LogHead; onRecords: (r: SignedRecord[]) => void; onError?: (e: Error) => void }): StreamSubscription & { head(): LogHead | null } {
  let head: LogHead | null = opts.anchor ?? null;
  const sub = subscribeStream(url, keys, storage, MT_STORAGE_LOG_SUBSCRIBE, { author, from_seq: head ? head.seq + 1 : 0 }, {
    onEvent: env => {
      if (env.type !== MT_STORAGE_LOG_PUSH) return;
      const b = env.body as { author?: unknown; records?: unknown[] } | null;
      if (b?.author !== author) return;
      const all = (b.records ?? []).filter(e => (e as { seq?: number }).seq !== undefined && (e as { seq: number }).seq > (head?.seq ?? -1));
      if (!all.length) return;
      const chk = verifyChain(all, head ?? undefined);
      if (!chk.ok) { opts.onError?.(new Error(`зеркало: журнал не продолжает известную историю: ${chk.errors.map(e => e.error).join('; ')}`)); sub.close(); return; }
      if (chk.head && chk.head.author !== author) { opts.onError?.(new Error('зеркало отдало чужой журнал')); sub.close(); return; }
      head = chk.head;
      opts.onRecords(all.filter(e => !isRedacted(e)) as SignedRecord[]);
    },
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
  return { ...sub, head: () => head };
}

// ---------- договор хранения ----------
/**
 * План оплаты хранения (раздел 05): плата за срок уходит хранилищу в конце срока, если владелец не открыл спор;
 * залог хранилища — владельцу по решению арбитра (не отдавало данные). Нет начала хранения к сроку — всё назад.
 * Проверка — по жалобе: арбитр сам запрашивает данные у хранилища (checkStorage), без периодических проверок.
 */
export function storagePlan(o: { ledger: Did; currency: string; price: number; stake: number; period_ms: number; start_ms: number }): EscrowPlan {
  const started: Cond = { fact: 'started', by: 'storage' };
  const disputed: Cond = { fact: 'disputed', by: 'owner' };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return { mode: 'escrow', ledger: o.ledger, payer: 'owner', currency: o.currency,
    payouts: [
      { to: 'storage', cap: o.price, release: { any: [{ all: [started, { after: { fact: 'started', by: 'storage', ms: o.period_ms } }, { not: disputed }] }, ruling] },
        amount_from: { fact: 'ruling', by: 'arbiter', field: 'storage' } },
      { to: 'owner', cap: o.stake, from_deposit: 'storage', release: ruling, amount_from: { fact: 'ruling', by: 'arbiter', field: 'owner' },
        cancel: { all: [started, { after: { fact: 'started', by: 'storage', ms: o.period_ms } }, { not: disputed }] } },
    ],
    refund_all: { all: [{ deadline: { ms: o.start_ms } }, { not: started }] } } as unknown as EscrowPlan;
}

/** Проверка хранилища по жалобе (арбитр, сам владелец): отдаёт ли оно файл или журнал сейчас. Один запрос, не опрос. */
export async function checkStorage(o: { url: string; keys: KeyPair; storage: Did; ch: Requester; blob?: HashId; author?: Did; atLeastSeq?: number }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (o.blob) await getBlob(o.url, o.blob);
    if (o.author) {
      const { head } = await fetchMirroredLog(o.ch, o.keys, o.storage, o.author);
      if (o.atLeastSeq !== undefined && (head?.seq ?? -1) < o.atLeastSeq) return { ok: false, error: `зеркало отстаёт: ${head?.seq ?? -1} < ${o.atLeastSeq}` };
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
