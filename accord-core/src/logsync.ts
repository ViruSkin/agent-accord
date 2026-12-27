// Чтение чужого журнала через сообщения. spec: 02 §Чтение журнала
import { replyTo, createEnvelope, type Envelope } from './envelope.ts';
import { verifyChain, redactFor, isRedacted, type LogHead } from './log.ts';
import type { SignedRecord } from './record.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import { request, type Requester } from './http.ts';

export const MT_LOG_GET = 'accord.log.get';
export const MT_LOG_RECORDS = 'accord.log.records';
export const LOG_PAGE_DEFAULT = 100;
export const LOG_PAGE_MAX = 200; // запись с гибридной подписью — около 14 КБ (ADR 0019)

export interface LogReader {
  head(): Promise<LogHead | null>;
  list(fromSeq?: number, toSeq?: number): Promise<SignedRecord[]>;
}

/** Обработчик accord.log.get: отдаёт страницу своего журнала. */
export async function handleLogGet(keys: KeyPair, log: LogReader, req: Envelope): Promise<Envelope> {
  const b = (req.body ?? {}) as { from_seq?: unknown; limit?: unknown };
  const from = Number.isSafeInteger(b.from_seq) && (b.from_seq as number) >= 0 ? (b.from_seq as number) : 0;
  const limit = Math.min(Number.isSafeInteger(b.limit) && (b.limit as number) > 0 ? (b.limit as number) : LOG_PAGE_DEFAULT, LOG_PAGE_MAX);
  // закрытые записи — только адресатам; остальным — заглушка на своём месте в цепочке (spec 02 §Закрытые записи)
  const records = (await log.list(from, from + limit - 1)).map(r => redactFor(r, req.from));
  return replyTo(keys, req, { type: MT_LOG_RECORDS, body: { head: (await log.head()) as unknown as Json, records: records as unknown as Json } });
}

/**
 * Забрать журнал участника `author` целиком или продолжение от известной головы.
 * Цепочка проверяется; при ошибке — исключение.
 */
export async function fetchLog(transport: Requester, keys: KeyPair, author: Did, anchor?: LogHead): Promise<{ records: SignedRecord[]; head: LogHead | null }> {
  const all: unknown[] = [];
  let from = anchor ? anchor.seq + 1 : 0;
  for (;;) {
    const res = await request(transport, keys, createEnvelope(keys, { to: author, type: MT_LOG_GET, body: { from_seq: from, limit: LOG_PAGE_MAX } }), MT_LOG_RECORDS);
    const page = (res.body as { records?: unknown[] }).records ?? [];
    all.push(...page);
    if (page.length < LOG_PAGE_MAX) break;
    from += page.length;
  }
  const chk = verifyChain(all, anchor);
  if (!chk.ok) throw new Error(`журнал ${author} не прошёл проверку: ${chk.errors.map(e => e.error).join('; ')}`);
  // заглушки закрытых записей держат цепочку, но читателю не нужны
  return { records: all.filter(r => !isRedacted(r)) as SignedRecord[], head: chk.head };
}
