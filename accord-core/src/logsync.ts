// Reading someone else's journal through messages. spec: 02 §Reading the journal
import { replyTo, createEnvelope, type Envelope } from './envelope.ts';
import { verifyChain, redactFor, isRedacted, type LogHead } from './log.ts';
import type { SignedRecord } from './record.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import { request, type Requester } from './http.ts';

export const MT_LOG_GET = 'accord.log.get';
export const MT_LOG_RECORDS = 'accord.log.records';
export const LOG_PAGE_DEFAULT = 100;
export const LOG_PAGE_MAX = 200; // a record with a hybrid signature is about 14 KB (ADR 0019)

export interface LogReader {
  head(): Promise<LogHead | null>;
  list(fromSeq?: number, toSeq?: number): Promise<SignedRecord[]>;
}

/** Handler of accord.log.get: serves a page of its own journal. */
export async function handleLogGet(keys: KeyPair, log: LogReader, req: Envelope): Promise<Envelope> {
  const b = (req.body ?? {}) as { from_seq?: unknown; limit?: unknown };
  const from = Number.isSafeInteger(b.from_seq) && (b.from_seq as number) >= 0 ? (b.from_seq as number) : 0;
  const limit = Math.min(Number.isSafeInteger(b.limit) && (b.limit as number) > 0 ? (b.limit as number) : LOG_PAGE_DEFAULT, LOG_PAGE_MAX);
  // private records — only to their addressees; to others — a placeholder at its place in the chain (spec 02 §Private
  // records)
  const records = (await log.list(from, from + limit - 1)).map(r => redactFor(r, req.from));
  return replyTo(keys, req, { type: MT_LOG_RECORDS, body: { head: (await log.head()) as unknown as Json, records: records as unknown as Json } });
}

/**
 * Fetch the whole journal of participant `author`, or its continuation from a known head.
 * The chain is verified; on error — an exception.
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
  if (!chk.ok) throw new Error(`journal ${author} failed verification: ${chk.errors.map(e => e.error).join('; ')}`);
  // placeholders of private records hold the chain together but the reader does not need them
  return { records: all.filter(r => !isRedacted(r)) as SignedRecord[], head: chk.head };
}
