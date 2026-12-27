// Хранилище: роль ядра (spec 13, ADR 0032). Хранит и раздаёт за участника то, что он не может или не хочет раздавать
// сам: файлы (по отпечатку содержимого) и зеркало его журнала. Хранилищу не нужно доверять: файл проверяется по
// отпечатку, записи журнала — подписью автора и цепочкой. Закрытого содержимого хранилище не видит.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, type HashId, type Json } from './canonical.ts';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, toHex, utf8 } from './bytes.ts';
import { createEnvelope, type Envelope } from './envelope.ts';
import { request, HttpChannel, type Requester } from './http.ts';
import { verifyChain, isRedacted, readableBy, type Log, type LogHead } from './log.ts';
import { recordId, verifyRecord } from './record.ts';
import { seal, unseal, isSealed, type Sealed } from './sealed.ts';
import { fetchLog } from './logsync.ts';
import { subscribeStream, type StreamSubscription } from './ws.ts';
import { chunkRoot, MT_STORAGE_POSSESSION_SUBSCRIBE, MT_STORAGE_POSSESSION_PUSH, type PossessionProof } from './possession.ts';
import type { SignedRecord } from './record.ts';
import type { Warrant } from './audit.ts';
import { MT_INDEXER_REMOVE, MT_INDEXER_REMOVED, RT_INDEXER_REMOVED } from './indexing.ts';
import type { EscrowPlan, Cond } from './fulfillment.ts';

/** Запись в журнале автора: где лежат его зеркала (публичная, последняя действует). */
export const RT_STORAGE = 'accord.storage';
export interface StorageRef { did: Did; url: string }
export interface StorageBody { mirrors: StorageRef[] }

export const MT_STORAGE_MIRROR = 'storage.mirror';        // автор → хранилище: держи зеркало моего журнала, вот адрес
export const MT_STORAGE_MIRRORING = 'storage.mirroring';
export const MT_STORAGE_LOG_GET = 'storage.log.get';      // читатель → хранилище: страница журнала автора
export const MT_STORAGE_LOG_RECORDS = 'storage.log.records';
export const MT_STORAGE_LOG_SUBSCRIBE = 'storage.log.subscribe';
export const MT_STORAGE_LOG_PUSH = 'storage.log.push';
/** Последнее событие подписки на зеркало: зеркала больше нет { author, reason: 'expired' } (spec 13 §Зеркало журнала). */
export const MT_STORAGE_LOG_CLOSED = 'storage.log.closed';
export const MT_STORAGE_SEALED = 'storage.sealed';        // автор → хранилище: запечатанные для адресатов копии закрытых записей
export const MT_STORAGE_SEALED_STORED = 'storage.sealed.stored';
export const MT_STORAGE_PUT = 'storage.put';              // владелец → хранилище: хочу загрузить файл { blob, size, until }
export const MT_STORAGE_UPLOAD = 'storage.upload';
export const MT_STORAGE_RELEASE = 'storage.release';        // владелец → хранилище: досрочно кончить своё хранение файла { blob }
export const MT_STORAGE_RELEASED = 'storage.released';      // ответ: квитанция об окончании (released: true, until = at)        // ответ: одноразовый токен для загрузки байтов
/** Удаление по решению суда (spec 13 §Удаление по решению суда): ордер с scope.remove → запись об исполнении. */
export const MT_STORAGE_REMOVE = 'storage.remove';
export const MT_STORAGE_REMOVED = 'storage.removed';
/** Запись хранилища в его журнале: что удалено, по какому ордеру. Видна всем — сколько и по чьим ордерам удаляли. */
export const RT_STORAGE_REMOVED = 'storage.removed';
/** HTTP-статус удалённого по решению суда файла (RFC 7725). */
export const REMOVED_STATUS = 451;
export const BLOB_PATH = '/blob/';
export const MAX_BLOB_BYTES = 64 << 20;

/** Отпечаток файла — его адрес в любом хранилище. */
export const blobId = (bytes: Uint8Array): HashId => `sha256:${toHex(sha256(bytes))}` as HashId;

// ---------- квитанция хранилища ----------
export const STORAGE_RECEIPT_DOMAIN = 'accord/storage-receipt/v0\n';
/** Хранилище обязуется держать и отдавать: файл (blob) или зеркало журнала (author). until — до какого времени. */
export interface StorageReceipt { v: 0; storage: Did; owner: Did; blob?: HashId; size?: number; root?: HashId; checks?: string[]; author?: Did; head?: LogHead | null; until: string; at: string;
  /** Квитанция об отказе владельца (storage.release): хранение кончилось в until = at, обязательств дальше нет. */
  released?: true; sig: string }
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
export async function putBlob(url: string, keys: KeyPair, storage: Did, bytes: Uint8Array, until: Date, o: { checks?: Date[] } = {}): Promise<StorageReceipt> {
  const id = blobId(bytes);
  const checks = o.checks?.map(d => d.toISOString());
  const up = await request(new HttpChannel(url), keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_PUT, body: { blob: id, size: bytes.length, until: until.toISOString(), ...(checks ? { checks } : {}) } }), MT_STORAGE_UPLOAD);
  const token = (up.body as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') throw new Error('хранилище не дало токена загрузки');
  const r = await fetch(new URL(BLOB_PATH + id + '?token=' + encodeURIComponent(token), url), { method: 'POST', body: bytes as Uint8Array<ArrayBuffer> });
  const j = await r.json() as StorageReceipt | { error: string };
  if (!r.ok) throw new Error(`хранилище не приняло файл: ${(j as { error?: string }).error ?? r.status}`);
  const e = storageReceiptErrors(j, { storage, owner: keys.did, blob: blobId(bytes) });
  if (e.length) throw new Error(e.join('; '));
  // корень кусков — для проверки доказательств хранения без самого файла (spec 13 §Доказательство хранения)
  if ((j as StorageReceipt).root !== chunkRoot(bytes)) throw new Error('корень кусков в квитанции не тот');
  if (JSON.stringify((j as StorageReceipt).checks ?? null) !== JSON.stringify(checks ?? null)) throw new Error('сроки проверок в квитанции не те');
  return j as StorageReceipt;
}

/**
 * Досрочно кончить своё хранение файла (spec 13 §Файлы): подписанное сообщение storage.release { blob } → квитанция об
 * окончании. Хранения других владельцев того же файла остаются. Хранилище держит подписанный запрос как доказательство
 * в споре по договору хранения: сроки доказательств после отказа — не его пропуск.
 */
export async function releaseBlob(url: string, keys: KeyPair, storage: Did, blob: HashId): Promise<StorageReceipt> {
  const res = await request(new HttpChannel(url), keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_RELEASE, body: { blob } }), MT_STORAGE_RELEASED);
  const r = res.body as unknown as StorageReceipt;
  const e = storageReceiptErrors(r, { storage, owner: keys.did, blob });
  if (e.length) throw new Error(e.join('; '));
  if (r.released !== true || r.until !== r.at) throw new Error('не квитанция об окончании хранения');
  return r;
}

/** Скачать файл у любого хранилища или кэша и проверить по отпечатку. Подменённый файл — ошибка. */
export async function getBlob(url: string, id: HashId): Promise<Uint8Array> {
  const r = await fetch(new URL(BLOB_PATH + id, url), { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`файла нет: ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  if (blobId(b) !== id) throw new Error('файл не совпадает с отпечатком: хранилище отдало другое');
  return b;
}

// ---------- закрытые записи у зеркала ----------
/**
 * Запечатанная копия закрытой записи: сама запись, зашифрованная для её адресатов без их имён (spec 13 §Закрытые
 * записи). Зеркало хранит её рядом с заглушкой того же места цепочки и не знает ни содержимого, ни адресатов.
 */
export interface SealedCopy { seq: number; id: string; sealed: Sealed }
export const MAX_SEALED_PER_MESSAGE = 50;

/** Запечатать закрытую запись для адресатов (visibility.to). Публичные и личные записи не копируются. */
export async function sealCopy(r: SignedRecord): Promise<SealedCopy | null> {
  if (typeof r.visibility !== 'object' || !r.visibility.to.length) return null;
  return { seq: r.seq, id: recordId(r), sealed: await seal(r as unknown as Json, r.visibility.to, { hideRecipients: true }) };
}

export const isSealedCopy = (x: unknown): x is SealedCopy =>
  !!x && Number.isSafeInteger((x as SealedCopy).seq) && (x as SealedCopy).seq >= 0 && typeof (x as SealedCopy).id === 'string' && isSealed((x as SealedCopy).sealed);

/** Отправить хранилищу запечатанные копии закрытых записей (порциями). */
export async function sendSealedCopies(ch: Requester, keys: KeyPair, storage: Did, records: SignedRecord[]): Promise<number> {
  const copies = (await Promise.all(records.map(sealCopy))).filter((c): c is SealedCopy => c !== null);
  for (let i = 0; i < copies.length; i += MAX_SEALED_PER_MESSAGE)
    await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_SEALED, body: { copies: copies.slice(i, i + MAX_SEALED_PER_MESSAGE) as unknown as Json } }), MT_STORAGE_SEALED_STORED);
  return copies.length;
}

/**
 * Держать зеркала в курсе закрытых записей: сразу — копии уже сделанных, дальше — каждой новой в момент записи
 * (по событию журнала, без опроса). Возвращает отписку.
 */
export function mirrorClosedRecords(log: Log, keys: KeyPair, mirrors: () => { did: Did; channel: Requester }[], onError?: (e: Error) => void): { ready: Promise<void>; stop(): void } {
  const send = (recs: SignedRecord[]) => Promise.all(mirrors().map(m => sendSealedCopies(m.channel, keys, m.did, recs).catch(e => onError?.(e as Error)))).then(() => {});
  const off = log.onAppend(r => { if (typeof r.visibility === 'object') void send([r]); });
  return { ready: log.list().then(send), stop: off };
}

/**
 * Открыть те запечатанные копии, что адресованы читателю, и поставить записи на место заглушек. Копия принимается,
 * только если это подписанная автором запись с тем же seq и тем же id, что у заглушки в проверенной цепочке:
 * зеркало не может подсунуть чужое.
 */
export async function openSealedCopies(keys: KeyPair, author: Did, stubs: Map<number, string>, copies: unknown): Promise<SignedRecord[]> {
  if (!Array.isArray(copies)) return [];
  const out: SignedRecord[] = [];
  for (const c of copies) {
    if (!isSealedCopy(c) || stubs.get(c.seq) !== c.id) continue;
    let r: SignedRecord;
    try { r = await unseal(c.sealed, keys) as unknown as SignedRecord; } catch { continue; }   // не нам
    if (!verifyRecord(r).ok || r.author !== author || r.seq !== c.seq || recordId(r) !== c.id || !readableBy(r, keys.did)) continue;
    out.push(r);
    stubs.delete(c.seq);
  }
  return out;
}

// ---------- зеркало журнала ----------
/** Последняя запись автора о его зеркалах. */
export function mirrorsOf(records: SignedRecord[]): StorageRef[] {
  const r = records.filter(x => x.type === RT_STORAGE && x.visibility === 'public').at(-1);
  const m = (r?.body as unknown as StorageBody | undefined)?.mirrors;
  return Array.isArray(m) ? m.filter(x => isDid(x?.did) && typeof x?.url === 'string') : [];
}

/**
 * Держать зеркало, пока автор работает (spec 13 §Зеркало журнала): разовый триггер до конца срока из квитанции — за
 * половину оставшегося срока, но не раньше чем за сутки до конца, — новая просьба storage.mirror продлевает срок. Не
 * вышло — следующий триггер за половину остатка; срок кончился — зеркало кончилось, автор узнаёт через onError.
 */
export function keepMirror(ch: Requester, keys: KeyPair, storage: Did, url: string, receipt: StorageReceipt, o: { onReceipt?: (r: StorageReceipt) => void; onError?: (e: Error) => void } = {}): { stop(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null, stopped = false;
  const renewAt = (until: number) => until - Math.min((until - Date.now()) / 2, 86_400_000);
  const arm = (until: number) => {
    if (stopped) return;
    if (until <= Date.now()) { o.onError?.(new Error('срок зеркала кончился')); return; }
    const at = renewAt(until);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      if (Date.now() < at - 1000) { arm(until); return; }                    // дальний срок — перевзвод (предел setTimeout)
      askMirror(ch, keys, storage, url).then(r => { o.onReceipt?.(r); arm(Date.parse(r.until)); }, e => { o.onError?.(e as Error); arm(until); });
    }, Math.max(0, Math.min(at - Date.now(), 2 ** 31 - 1)));
    (timer as { unref?: () => void }).unref?.();
  };
  arm(Date.parse(receipt.until));
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
}

/**
 * Попросить хранилище держать зеркало журнала: url — откуда его забирать (узел автора); until — до какого срока (хранилище
 * может сократить до своего предела, итог — в квитанции). Повторная просьба продлевает срок.
 */
export async function askMirror(ch: Requester, keys: KeyPair, storage: Did, url: string, until?: Date): Promise<StorageReceipt> {
  const res = await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_MIRROR, body: { url, ...(until ? { until: until.toISOString() } : {}) } }), MT_STORAGE_MIRRORING);
  const e = storageReceiptErrors(res.body, { storage, owner: keys.did, author: keys.did });
  if (e.length) throw new Error(e.join('; '));
  return res.body as unknown as StorageReceipt;
}

/** Журнал автора из зеркала: цепочка проверяется (подписи автора), заглушки закрытых записей — на своих местах. */
export async function fetchMirroredLog(ch: Requester, keys: KeyPair, storage: Did, author: Did, anchor?: LogHead): Promise<{ records: SignedRecord[]; head: LogHead | null }> {
  const all: unknown[] = [], copies: unknown[] = [];
  let from = anchor ? anchor.seq + 1 : 0;
  for (;;) {
    const res: Envelope = await request(ch, keys, createEnvelope(keys, { to: storage, type: MT_STORAGE_LOG_GET, body: { author, from_seq: from, limit: 200 } }), MT_STORAGE_LOG_RECORDS);
    const b = res.body as { records?: unknown[]; sealed?: unknown[] } | null;
    const page = b?.records ?? [];
    all.push(...page);
    if (Array.isArray(b?.sealed)) copies.push(...b.sealed);
    if (page.length < 200) break;
    from += page.length;
  }
  const chk = verifyChain(all, anchor ?? undefined);
  if (!chk.ok) throw new Error(`зеркало ${storage}: журнал ${author} не прошёл проверку: ${chk.errors.map(e => e.error).join('; ')}`);
  if (chk.head && chk.head.author !== author) throw new Error('зеркало отдало чужой журнал');
  // закрытые записи, адресованные нам, — из запечатанных копий на места заглушек
  const stubs = new Map(all.filter(isRedacted).map(s => [s.seq, s.id] as const));
  const opened = await openSealedCopies(keys, author, stubs, copies);
  const records = [...all.filter(r => !isRedacted(r)) as SignedRecord[], ...opened].sort((a, b) => a.seq - b.seq);
  return { records, head: chk.head };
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
export function subscribeMirroredLog(url: string, keys: KeyPair, storage: Did, author: Did, opts: { anchor?: LogHead; onRecords: (r: SignedRecord[]) => void; onError?: (e: Error) => void; onClose?: () => void;
  /** Зеркало кончилось (срок хранения вышел): читать журнал теперь у автора или у другого зеркала. */
  onEnded?: (reason: string) => void }): StreamSubscription & { head(): LogHead | null } {
  let head: LogHead | null = opts.anchor ?? null;
  // заглушки, чьи запечатанные копии ещё не пришли: копия может прийти позже заглушки
  const stubs = new Map<number, string>();
  let chain = Promise.resolve();
  const sub = subscribeStream(url, keys, storage, MT_STORAGE_LOG_SUBSCRIBE, { author, from_seq: head ? head.seq + 1 : 0 }, {
    onEvent: env => {
      if (env.type === MT_STORAGE_LOG_CLOSED) {
        const c = env.body as { author?: unknown; reason?: unknown } | null;
        if (c?.author !== author) return;
        opts.onEnded?.(typeof c.reason === 'string' ? c.reason : 'closed');
        sub.close();
        return;
      }
      if (env.type !== MT_STORAGE_LOG_PUSH) return;
      const b = env.body as { author?: unknown; records?: unknown[]; sealed?: unknown[] } | null;
      if (b?.author !== author) return;
      const all = (b.records ?? []).filter(e => (e as { seq?: number }).seq !== undefined && (e as { seq: number }).seq > (head?.seq ?? -1));
      let plain: SignedRecord[] = [];
      if (all.length) {
        const chk = verifyChain(all, head ?? undefined);
        if (!chk.ok) { opts.onError?.(new Error(`зеркало: журнал не продолжает известную историю: ${chk.errors.map(e => e.error).join('; ')}`)); sub.close(); return; }
        if (chk.head && chk.head.author !== author) { opts.onError?.(new Error('зеркало отдало чужой журнал')); sub.close(); return; }
        head = chk.head;
        for (const s of all.filter(isRedacted)) stubs.set(s.seq, s.id);
        plain = all.filter(e => !isRedacted(e)) as SignedRecord[];
      }
      const copies = b.sealed;
      // по порядку: расшифровка асинхронна, а записи должны приходить в порядке журнала
      chain = chain.then(async () => {
        const opened = stubs.size ? await openSealedCopies(keys, author, stubs, copies) : [];
        const out = [...plain, ...opened].sort((x, y) => x.seq - y.seq);
        if (out.length) opts.onRecords(out);
      }).catch(e => opts.onError?.(e as Error));
    },
    ...(opts.onError ? { onError: opts.onError } : {}),
    ...(opts.onClose ? { onClose: opts.onClose } : {}),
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

/** Доказательства хранения файла: прошлые сразу, новые — в момент, когда хранилище их сделало (по событию). */
export function subscribePossession(url: string, keys: KeyPair, storage: Did, blob: HashId, onProofs: (p: PossessionProof[]) => void, o: { onClose?: () => void } = {}): StreamSubscription {
  return subscribeStream(url, keys, storage, MT_STORAGE_POSSESSION_SUBSCRIBE, { blob }, {
    onEvent: env => { if (env.type === MT_STORAGE_POSSESSION_PUSH) onProofs(((env.body as { proofs?: PossessionProof[] } | null)?.proofs ?? [])); },
    ...(o.onClose ? { onClose: o.onClose } : {}),
  });
}

const REMOVE_MT = {
  storage: { ask: MT_STORAGE_REMOVE, reply: MT_STORAGE_REMOVED, record: RT_STORAGE_REMOVED, who: 'хранилище не подтвердило' },
  indexer: { ask: MT_INDEXER_REMOVE, reply: MT_INDEXER_REMOVED, record: RT_INDEXER_REMOVED, who: 'индексатор не подтвердил' },
} as const;

/**
 * Передать ордер суда на удаление хранилищу или индексатору (доставить может кто угодно: ордер подписан судом). Ответ —
 * запись адресата об исполнении в его журнале: проверяется подпись адресата и что запись — про этот ордер.
 */
export async function removeByWarrant(url: string, keys: KeyPair, to: Did, warrant: Warrant, role: 'storage' | 'indexer' = 'storage'): Promise<SignedRecord> {
  const m = REMOVE_MT[role];
  const r = await request(new HttpChannel(url), keys, createEnvelope(keys, { to, type: m.ask, body: { warrant } as unknown as Json }), m.reply);
  const rec = (r.body as { record?: unknown } | null)?.record as SignedRecord | undefined;
  if (!rec || !verifyRecord(rec).ok || rec.author !== to || rec.type !== m.record || (rec.body as { warrant?: { sig?: string } } | null)?.warrant?.sig !== warrant.sig)
    throw new Error(`${m.who} удаление своей записью`);
  return rec;
}
