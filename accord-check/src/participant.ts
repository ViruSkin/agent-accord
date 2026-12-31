// A participant with an address (a shop, an indexer, a verifier…): we come to it as a stranger and look at how it answers.
import { createEnvelope, createOffer, fetchLog, generateKeyPair, HttpChannel, isDid, isRedacted, keyPairFromSeed, MAX_ENVELOPE_BYTES, MESSAGES_PATH, MT_ERROR, MT_LOG_GET, MT_LOG_PUSH, MT_LOG_RECORDS, MT_LOG_SUBSCRIBE,
  MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_INDEXER_RESULTS, MT_INDEXER_SEARCH, MT_PRESENT_REQUEST, MT_PRESENT, MT_QUOTE, MT_QUOTE_REQUEST, TrustFeed, verifyChain, verifyCredentialBundle, verifyEnvelope, verifyInfo, verifyQuote, verifyRecord, schemaId,
  verifySearchResults, CONTENT_TYPE, INFO_PATH, discover, wsUrl, type Did, type Envelope, type Json, type KeyPair, type ParticipantInfo, type Quote, type SchemaBody, type SearchQuery, type SignedRecord } from 'accord-core';
import { FORGERIES, rawEnvelope } from './forge.ts';
import { need, Report } from './report.ts';

export interface Options {
  /** Body of a request for a quote that this participant answers: turns on the checks of quotes and offers. */
  quote?: Json | undefined;
  /** Link to an accreditor we trust: the passport is then checked to the end. */
  accreditor?: string;
  /** A search the indexer is to answer. */
  search?: SearchQuery | undefined;
  /** How long to wait for one answer. */
  timeoutMs?: number;
}
/** Whose work is to publish: records, accreditations, revocations. */
const PUBLISHERS = ['node', 'accreditor', 'verifier'];
/** Who deals with strangers in the name of an organization. */
const HOLDERS = ['node'];
const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b, true);

export async function checkParticipant(url: string, r: Report, o: Options = {}): Promise<void> {
  const me = keyPairFromSeed(crypto.getRandomValues(new Uint8Array(32))), wait = o.timeoutMs ?? 20_000;
  const post = async (body: string, headers: Record<string, string> = {}) => {
    const res = await fetch(new URL(MESSAGES_PATH, url), { method: 'POST', headers: { 'content-type': CONTENT_TYPE, ...headers }, body, keepalive: false, signal: AbortSignal.timeout(wait) });
    return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? '' };
  };

  // ---- card
  const info = await r.check('Card', 'is served and signed by its did', '10 §Introduction by link', async (): Promise<ParticipantInfo> => {
    const res = await fetch(new URL(INFO_PATH, url), { keepalive: false, signal: AbortSignal.timeout(wait) });
    need(res.ok, `HTTP ${res.status} at ${INFO_PATH}`);
    return verifyInfo(await res.json());
  });
  if (!info) { r.skip('Card', 'everything else', '10', 'without the card we do not know whom to write to'); return; }
  const to = info.did;
  await r.check('Card', 'names the endpoints of the specification', '10 §Channels', () => need(info.endpoints?.messages === MESSAGES_PATH && info.endpoints?.ws === '/accord/v0/ws', `endpoints: ${JSON.stringify(info.endpoints)}`));

  /** A request and its reply, checked as an agent would check it. */
  const ask = async (type: string, body: Json, k: KeyPair = me): Promise<Envelope> => {
    const e = createEnvelope(k, { to, type, body }), res = await post(JSON.stringify(e));
    need(res.status === 200, res.status === 202 ? 'no reply at once (202)' : `HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    const v = verifyEnvelope(JSON.parse(res.text), { self: k.did });
    need(v.ok, `the reply does not pass verification: ${v.ok ? '' : v.errors.join('; ')}`);
    need(v.envelope.from === to, 'the reply is not from the participant of the card');
    need(v.envelope.reply_to === e.id, 'reply_to is not the id of our message');
    return v.envelope;
  };
  const codeOf = (e: Envelope) => e.type === MT_ERROR ? String((e.body as { code?: unknown } | null)?.code) : null;

  // ---- messages
  const M = 'Messages';
  await r.check(M, 'an unknown type gets a signed error unknown_type', '10 §Errors', async () => {
    const x = await ask('check.no-such-type', {});
    need(codeOf(x) === 'unknown_type', `got ${x.type} ${JSON.stringify(x.body).slice(0, 120)}`);
  });
  await r.check(M, 'text that is not JSON gets 400', '10 §Errors', async () => { const x = await post('{'); need(x.status === 400, `HTTP ${x.status}`); });
  for (const f of FORGERIES) await r.check(M, `refuses: ${f.name}`, f.section, async () => {
    const x = await post(JSON.stringify(f.make(me, to, MT_LOG_GET, {})));
    need(x.status === 400, x.status === 200 ? 'the message was accepted and answered' : `HTTP ${x.status}, expected 400`);
  });
  await r.check(M, 'refuses: a number that is not an integer', '10 §Fields', async () => {
    // cannot be signed by our library, so the signature is wrong too: we look only at the refusal
    const x = await post(JSON.stringify({ ...rawEnvelope(me, to, MT_LOG_GET, {}), body: { from_seq: 0.5 } }));
    need(x.status === 400, `HTTP ${x.status}, expected 400`);
  });
  await r.check(M, 'the same message twice gets 409', '10 §Verification 5', async () => {
    const e = JSON.stringify(createEnvelope(me, { to, type: 'check.no-such-type', body: {} }));
    const a = await post(e), b = await post(e);
    need(a.status === 200, `the first one: HTTP ${a.status}`); need(b.status === 409, `the second one: HTTP ${b.status}`);
  });
  await r.check(M, 'a message larger than the limit is not read to the end', '10 §Channels', async () => {
    const x = await post('x'.repeat(MAX_ENVELOPE_BYTES * 4)).catch(() => ({ status: 413 })); // closing the connection is an answer too
    need(x.status === 413, `HTTP ${x.status}, expected 413`);
  });
  await r.check(M, 'a request in early data gets 425', '10 §Channels', async () => {
    const x = await post(JSON.stringify(createEnvelope(me, { to, type: 'check.no-such-type', body: {} })), { 'early-data': '1' });
    need(x.status === 425, `HTTP ${x.status}`);
  });
  await r.check(M, 'an odd body gets a reason, not a failure', '10 §Errors', async () => {
    for (const body of [null, [], 'x', { from_seq: 'a', limit: -1 }, { from_seq: {}, limit: 1e15 }] as Json[]) {
      const x = await ask(MT_LOG_GET, body);
      need(codeOf(x) !== 'internal', `internal in answer to ${JSON.stringify(body)}`);
    }
  }, 'SHOULD');

  // ---- journal
  const J = 'Journal';
  // who publishes something must let it be read; a bank or an arbiter may have nothing to publish
  const refused = async (type: string, body: Json) => { try { return codeOf(await ask(type, body)) === 'unknown_type'; } catch { return false; } };
  const silent = !PUBLISHERS.includes(info.role) && await refused(MT_LOG_GET, {});
  if (silent) r.skip(J, 'reading and subscription', '02', `a participant with the role ${info.role} does not have to keep a journal, and this one does not`);
  const first = silent ? null : await r.check(J, 'is served on request', '02 §Reading the journal', async () => {
    const x = await ask(MT_LOG_GET, { from_seq: 0, limit: 5 });
    need(x.type === MT_LOG_RECORDS, `got ${x.type} ${JSON.stringify(x.body).slice(0, 160)}`);
    const b = x.body as unknown as { records?: unknown[]; head?: { author: Did; seq: number; id: string } | null };
    need(Array.isArray(b.records) && b.head !== undefined, 'expected { records, head }');
    need(b.records.length <= 5, `asked for 5 records, got ${b.records.length}`);
    return { records: b.records, head: b.head };
  });
  if (first && !first.head) r.skip(J, 'the chain of records', '02 §Journal', 'the journal is empty');
  if (first?.head) {
    const log = await r.check(J, 'every record is signed and the chain has no gaps', '02 §Journal', async () => {
      const x = await fetchLog(new HttpChannel(url), me, to);
      need(x.head && x.head.seq >= first.head!.seq, 'the journal is shorter than its own head says');
      return x;
    });
    await r.check(J, 'private records show only their place', '02 §Private records', () => {
      for (const x of first.records) need(isRedacted(x) || (x as { visibility?: unknown }).visibility === 'public', 'a private record was given to a stranger');
    });
    if (log?.head && log.head.seq > 0) await r.check(J, 'continues from any place', '02 §Reading the journal', async () => {
      const x = (await ask(MT_LOG_GET, { from_seq: log.head!.seq, limit: 5 })).body as { records: { seq: number }[] };
      need(x.records[0]?.seq === log.head!.seq, `asked from ${log.head!.seq}, got ${x.records[0]?.seq}`);
    });
  }

  // ---- subscription
  const S = 'Subscription';
  /** Opens a socket, sends one text and gives the first `count` frames, or "closed". */
  const socket = (text: string, count = 1): Promise<string[] | 'closed'> => new Promise((ok, no) => {
    const ws = new WebSocket(wsUrl(url)), got: string[] = [], t = setTimeout(() => { ws.close(); no(new Error(`no answer in ${wait / 1000} s`)); }, wait);
    const end = (x: string[] | 'closed') => { clearTimeout(t); ok(x); ws.close(); };
    ws.onopen = () => ws.send(text);
    ws.onmessage = m => { got.push(String(m.data)); if (got.length === count) end(got); };
    ws.onerror = () => { clearTimeout(t); no(new Error('no WebSocket connection')); };
    ws.onclose = () => end('closed');
  });
  if (!silent) await r.check(S, 'the journal comes at once and refers to our request', '10 §Channels', async () => {
    const e = createEnvelope(me, { to, type: MT_LOG_SUBSCRIBE, body: { from_seq: 0 } }), x = await socket(JSON.stringify(e));
    need(x !== 'closed', 'the connection was closed');
    const v = verifyEnvelope(JSON.parse(x[0]!), { self: me.did });
    need(v.ok, `the event does not pass verification: ${v.ok ? '' : v.errors.join('; ')}`);
    need(v.envelope.from === to && v.envelope.reply_to === e.id, 'the event does not refer to our subscription');
    need(v.envelope.type === MT_LOG_PUSH, `got ${v.envelope.type} ${JSON.stringify(v.envelope.body).slice(0, 160)}`);
    const c = verifyChain((v.envelope.body as { records: unknown[] }).records);
    need(c.ok, c.ok ? '' : c.errors.map(y => y.error).join('; '));
  });
  await r.check(S, 'an unknown type gets a signed error', '10 §Channels', async () => {
    const e = createEnvelope(me, { to, type: 'check.no-such-type', body: {} }), x = await socket(JSON.stringify(e));
    need(x !== 'closed', 'the connection was closed without a word');
    const v = verifyEnvelope(JSON.parse(x[0]!), { self: me.did });
    need(v.ok && v.envelope.type === MT_ERROR && v.envelope.reply_to === e.id, `got ${x[0]!.slice(0, 160)}`);
  });
  for (const f of FORGERIES.slice(0, 4)) await r.check(S, `refuses: ${f.name}`, f.section, async () => {
    const x = await socket(JSON.stringify(f.make(me, to, MT_LOG_SUBSCRIBE, { from_seq: 0 }))).catch(() => 'closed' as const);
    need(x === 'closed' || (JSON.parse(x[0]!) as { type?: string }).type === MT_ERROR, 'the subscription was accepted');
  });

  // ---- passport
  const P = 'Passport';
  const bare = !HOLDERS.includes(info.role) && await refused(MT_PRESENT_REQUEST, { claims: [] });
  if (bare) r.skip(P, 'is presented on request', '09 §Presentation', `the role ${info.role} is known by its accreditation or by the network, not by a passport`);
  const shown = bare ? null : await r.check(P, 'is presented on request', '09 §Presentation', async () => {
    const x = await ask(MT_PRESENT_REQUEST, { claims: [] });
    need(x.type === MT_PRESENT, `got ${x.type} ${JSON.stringify(x.body).slice(0, 160)}`);
    return x.body;
  }, 'SHOULD');
  if (shown && !o.accreditor) r.skip(P, 'is issued by a verifier we trust', '09 §Passport chain', 'give --accreditor <link>');
  if (shown && o.accreditor) await r.check(P, 'is issued by a verifier we trust and belongs to this participant', '09 §Passport chain', async () => {
    const a = await discover(o.accreditor!), feed = new TrustFeed(me, { [a.did]: o.accreditor! } as Record<Did, string>, { verifiers: true });
    try { await feed.start(); const v = verifyCredentialBundle(shown, to, feed.view, { audience: me.did }); need(v.ok, v.ok ? '' : v.errors.join('; ')); } finally { feed.stop(); }
  });

  if (o.quote !== undefined) await checkQuotes(r, { to, me, ask, codeOf, body: o.quote });
  else if (info.role === 'node') r.skip('Quotes and offers', 'the whole group', '04', 'give --quote <file>: the body of a request this participant answers');
  if (info.role === 'indexer') await checkSearch(r, { to, me, ask, codeOf, query: o.search });
}

type Ask = { to: Did; me: KeyPair; ask: (type: string, body: Json, k?: KeyPair) => Promise<Envelope>; codeOf: (e: Envelope) => string | null };

async function checkQuotes(r: Report, c: Ask & { body: Json }) {
  const G = 'Quotes and offers', { to, me, ask, codeOf } = c;
  const quoteFor = async (k: KeyPair): Promise<Quote> => {
    const x = await ask(MT_QUOTE_REQUEST, c.body, k);
    need(x.type === MT_QUOTE, `got ${x.type} ${JSON.stringify(x.body).slice(0, 200)}`);
    const raw = (x.body as { quote?: unknown } | null)?.quote ?? x.body, v = verifyQuote(raw, { now: new Date(), issuer: to, to: k.did });
    need(v.ok, v.ok ? '' : v.errors.join('; '));
    return v.quote;
  };
  const q = await r.check(G, 'a quote is signed, addressed to us and not expired', '04 §Quote', () => quoteFor(me));
  await r.check(G, 'a request it does not understand is refused with a reason', '10 §Errors', async () => {
    for (const body of [{}, null, { check: ['nonsense'] }] as Json[]) { const x = await ask(MT_QUOTE_REQUEST, body), code = codeOf(x); need(code, `gave a quote for ${JSON.stringify(body)}`); need(code !== 'internal', 'internal error'); }
  });
  if (!q) return;
  await r.check(G, 'the quote repeats what was asked', '04 §Quote', () => need(same(q.request, c.body), 'request in the quote is not the body of our request'));
  const other = generateKeyPair(), theirs = await quoteFor(other).catch(() => null);
  const refuse = (name: string, section: string, offer: () => unknown) => r.check(G, `does not sign: ${name}`, section, async () => {
    const x = await ask(MT_AGREEMENT_PROPOSE, { offer: offer() } as Json);
    need(x.type !== MT_AGREEMENT_ACCEPT, 'it has signed');
    need(codeOf(x), `expected accord.error, got ${x.type}`);
  });
  const base = { profile: q.profile, roles: { buyer: me.did, seller: to }, terms: {} as Json, ttlMs: 300_000 };
  await refuse('an offer without terms', '04 §Offer', () => createOffer(me, { ...base, quotes: [q] }));
  await refuse('terms of its quote changed by us', '04 §Offer', () => ({ ...createOffer(me, { ...base, quotes: [q] }), quotes: [{ ...q, terms: { ...(q.terms as object), changed: 1 } }] }));
  await refuse('an offer without its quote', '04 §Offer', () => createOffer(me, base));
  await refuse('a deal in which it has no part', '04 §Offer', () => createOffer(me, { ...base, roles: { buyer: me.did, seller: other.did }, quotes: [] }));
  await refuse('an offer that has expired', '04 §Offer', () => createOffer(me, { ...base, quotes: [q], now: new Date(Date.now() - 3600_000) }));
  if (theirs) await refuse('a quote given to somebody else', '04 §Offer', () => createOffer(me, { ...base, quotes: [theirs] }));
}

async function checkSearch(r: Report, c: Ask & { query?: SearchQuery | undefined }) {
  const G = 'Search', { to, ask, codeOf } = c;
  const schemas = await r.check(G, 'shows its schemas', '03 §Schemas', async () => {
    const x = await ask('indexer.schemas', {});
    need(x.type === 'indexer.schema_list', `got ${x.type}`);
    return (x.body as unknown as { schemas: SignedRecord[] }).schemas.map(s => {
      const v = verifyRecord(s); need(v.ok, v.ok ? '' : `a schema does not pass verification: ${v.errors.join('; ')}`);
      const body = s.body as unknown as SchemaBody; return { id: schemaId(body), body };
    });
  });
  await r.check(G, 'a query it does not understand is refused with a reason', '03 §Search', async () => {
    for (const body of [{}, { schema: 'sha256:0', type: 'x', filters: 'y' }] as Json[]) { const code = codeOf(await ask(MT_INDEXER_SEARCH, body)); need(code, 'answered it'); need(code !== 'internal', 'internal error'); }
  });
  if (!schemas) return;
  if (!c.query) { r.skip(G, 'the results are signed and match the query', '03 §Search', 'give --search <file>: a query'); return; }
  await r.check(G, 'the results are signed, complete and match the query', '03 §Search', async () => {
    const s = schemas.find(y => y.id === c.query!.schema || y.body.name === c.query!.schema as string);
    need(s, 'the indexer has no schema of the query');
    const query = { v: 0, ...c.query!, schema: s.id } as SearchQuery;
    const x = await ask(MT_INDEXER_SEARCH, query as unknown as Json);
    need(x.type === MT_INDEXER_RESULTS, `got ${x.type} ${JSON.stringify(x.body).slice(0, 200)}`);
    const v = verifySearchResults(x.body, { indexer: to, query, schema: s.body });
    need(v.ok, v.ok ? '' : v.errors.join('; '));
  });
}
