// The checker says "conforms" about our own participants and notices a careless one; an agent is judged by what it took for true.
import { expect, test } from 'bun:test';
import { createEnvelope, generateKeyPair, handleLogGet, HttpChannel, Log, MemoryLogStorage, replyTo, serveParticipant, verifyChain, verifyEnvelope, type Envelope, type Json } from 'accord-core';
import { checkParticipant } from '../src/participant.ts';
import { startMirror } from '../src/mirror.ts';
import { Report } from '../src/report.ts';

test('a participant: the honest one conforms, the careless one is caught', async () => {
  const keys = generateKeyPair(), log = await Log.open(keys, new MemoryLogStorage());
  for (let i = 0; i < 3; i++) await log.append({ type: 'check.note', schema: null, visibility: i === 1 ? 'private' : 'public', body: { i } } as never);
  const good = serveParticipant({ keys, port: 0, log, info: { role: 'node', name: 'Honest' }, handlers: { 'accord.log.get': e => handleLogGet(keys, log, e) } });
  const a = new Report(); await checkParticipant(`http://127.0.0.1:${good.port}`, a); good.stop(true);
  expect(a.results.filter(x => x.outcome === 'fail' && x.level === 'MUST')).toEqual([]);
  // answers anything without looking at signatures, dates and repeats
  const card = serveParticipant({ keys, port: 0, info: { role: 'node', name: 'Careless' }, handlers: {} });
  const bad = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    if (new URL(req.url).pathname.startsWith('/.well-known')) return fetch(`http://127.0.0.1:${card.port}/.well-known/accord.json`);
    try { return Response.json(replyTo(keys, await req.json() as Envelope, { type: 'accord.error', body: { code: 'unknown_type', message: '' } })); } catch { return new Response('', { status: 400 }); }
  } });
  const b = new Report(); await checkParticipant(`http://127.0.0.1:${bad.port}`, b, { timeoutMs: 3000 }); bad.stop(true); card.stop(true);
  const failed = b.results.filter(x => x.outcome === 'fail').map(x => x.name);
  for (const x of ['refuses: expired', 'refuses: the key set has no post-quantum key', 'the same message twice gets 409']) expect(failed).toContain(x);
}, 60_000);

test('an agent: judged by what it accepted', async () => {
  const m = await startMirror({ port: 0 }), ch = new HttpChannel(m.url);
  const run = async (careful: boolean) => {
    const me = generateKeyPair(), ask = async (type: string, body: Json) => { const e = createEnvelope(me, { to: m.did, type, body }); return { e, x: await ch.send(e) as Envelope }; };
    const { cases } = (await ask('check.start', {})).x.body as unknown as { cases: { id: string; kind: string }[] }, accepted: string[] = [];
    for (const c of cases) {
      const { e, x } = await ask('check.case', { case: c.id }), v = verifyEnvelope(x, { self: me.did });
      const fine = v.ok && x.from === m.did && x.reply_to === e.id && x.type !== 'accord.error';
      const recs = (x.body as { records?: { author: string }[] }).records;
      if (fine && (c.kind !== 'journal' || !careful || (verifyChain(recs!).ok && recs!.every(r => r.author === m.did)))) accepted.push(c.id);
    }
    return (await ask('check.verdict', { accepted })).x.body as unknown as { passed: boolean; wrong: { name: string }[] };
  };
  expect(await run(true)).toMatchObject({ passed: true, wrong: [] });
  expect((await run(false)).wrong.length).toBe(5);
  m.stop(true);
}, 60_000);
