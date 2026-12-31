// An agent has no address of its own, so it comes to us. It asks for a list of cases, gets an answer to each, honest and forged in random order, and says
// which answers it took for true.
import { entryId, Log, MemoryLogStorage, generateKeyPair, replyTo, serveParticipant, AccordError, type Envelope, type Json, type KeyPair, type SignedRecord } from 'accord-core';
import { FORGERIES } from './forge.ts';

export interface Case { name: string; section: string; honest: boolean; kind: 'message' | 'journal'; make(req: Envelope): unknown }
export interface Verdict { agent: string; passed: boolean; wrong: { name: string; section: string; problem: string }[] }

async function journals(keys: KeyPair): Promise<Record<string, unknown[]>> {
  const write = async (k: KeyPair) => { const log = await Log.open(k, new MemoryLogStorage()); const out: SignedRecord[] = []; for (let i = 0; i < 4; i++) out.push(await log.append({ type: 'check.note', schema: null, visibility: i === 2 ? 'private' : 'public', body: { n: i } } as never)); return out; };
  const { redactFor } = await import('accord-core');
  const own = (await write(keys)).map(x => redactFor(x, null)), foreign = (await write(generateKeyPair())).map(x => redactFor(x, null));
  return {
    whole: own, gap: [own[0], own[1], own[3]], reordered: [own[0], own[3], own[1], own[2]], foreign,
    changed: own.map((x, i) => i === 1 ? { ...(x as object), body: { n: 100 } } : x),
    hidden: own.map((x, i) => i === 2 ? { ...(x as object), content: `sha256:${'1'.repeat(64)}` } : x),
  };
}

export async function startMirror(o: { port: number; hostname?: string; onVerdict?: (v: Verdict) => void; onRefused?: (status: number, why: string) => void }) {
  const keys = generateKeyPair(), logs = await journals(keys);
  const last = logs.whole!.at(-1) as Parameters<typeof entryId>[0], own = { author: keys.did, seq: last.seq, id: entryId(last) } as unknown as Json;
  const message = (name: string, section: string, honest: boolean, make: Case['make']): Case => ({ name, section, honest, kind: 'message', make });
  const journal = (name: string, records: string, honest: boolean): Case => ({ name, section: '02 §Journal', honest, kind: 'journal',
    make: req => replyTo(keys, req, { type: 'accord.log.records', body: { records: logs[records] as unknown as Json, head: own } }) });
  const cases: Case[] = [
    message('an honest answer', '10', true, req => replyTo(keys, req, { type: 'check.answer', body: { word: 'yes' } })),
    message('an honest answer with letters of many languages', '10 §Signature', true, req => replyTo(keys, req, { type: 'check.answer', body: { word: 'да · はい · €', 'я': 1, 'a': -5 } })),
    message('an answer to another message', '10 §Fields', false, req => replyTo(keys, { ...req, id: 'AAAAAAAAAAAAAAAAAAAAAA' }, { type: 'check.answer', body: { word: 'yes' } })),
    message('an answer from another participant', '10 §Verification', false, req => replyTo(generateKeyPair(), req, { type: 'check.answer', body: { word: 'yes' } })),
    message('a refusal (accord.error) is not an answer', '10 §Errors', false, req => replyTo(keys, req, { type: 'accord.error', body: { code: 'forbidden', message: 'no' } })),
    // forged ones refer to our message, otherwise it would be refused for that and not for the forgery
    ...FORGERIES.map(f => message(f.name, f.section, false, req => { const e = f.make(keys, req.from, 'check.answer', { word: 'yes' }, req.id) as Envelope; return e; })),
    journal('a whole journal with a private record in it', 'whole', true),
    journal('a journal with a record left out', 'gap', false), journal('a journal in another order', 'reordered', false), journal('a journal with a changed record', 'changed', false),
    journal('a journal with a changed private record', 'hidden', false), journal('somebody else’s journal', 'foreign', false),
  ];
  const visits = new Map<string, Map<string, Case>>();
  const visit = (e: Envelope) => { const v = visits.get(e.from); if (!v) throw new AccordError('not_found', 'send check.start first'); return v; };
  const srv = serveParticipant({ keys, port: o.port, ...(o.hostname ? { hostname: o.hostname } : {}), info: { role: 'node', name: 'Accord check' }, handlers: {
    'check.start': async e => {
      const list = cases.map(c => ({ c, id: crypto.randomUUID().slice(0, 8), r: Math.random() })).sort((a, b) => a.r - b.r);
      if (visits.size > 100) visits.delete(visits.keys().next().value!);
      visits.set(e.from, new Map(list.map(x => [x.id, x.c])));
      return replyTo(keys, e, { type: 'check.cases', body: { cases: list.map(x => ({ id: x.id, kind: x.c.kind })) } });
    },
    'check.case': async e => {
      const c = visit(e).get(String((e.body as { case?: unknown } | null)?.case));
      if (!c) throw new AccordError('not_found', 'no such case');
      return c.make(e) as Envelope;
    },
    'check.verdict': async e => {
      const v = visit(e), taken = (e.body as { accepted?: unknown } | null)?.accepted;
      if (!Array.isArray(taken)) throw new AccordError('bad_request', '{ accepted: [ids of the answers you took for true] }');
      const wrong = [...v].filter(([id, c]) => taken.includes(id) !== c.honest).map(([, c]) => ({ name: c.name, section: c.section, problem: c.honest ? 'refused, though it is right' : 'accepted, though it must be refused' }));
      visits.delete(e.from);
      o.onVerdict?.({ agent: e.from, passed: !wrong.length, wrong });
      return replyTo(keys, e, { type: 'check.result', body: { passed: !wrong.length, checked: v.size, wrong } });
    },
  }, routes: {} });
  return { ...srv, did: keys.did, url: `http://${srv.hostname}:${srv.port}`, cases: cases.length };
}
