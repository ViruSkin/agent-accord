import { describe, expect, test, afterAll } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, createMessageServer, HttpChannel, request, createEnvelope, replyTo,
  handleLogGet, fetchLog, MT_LOG_GET, AccordError, LOG_PAGE_MAX } from '../src/index.ts';

const server = generateKeyPair();
const client = generateKeyPair();
const log = await Log.open(server, new MemoryLogStorage());
for (let i = 0; i < LOG_PAGE_MAX + 5; i++) await log.append({ type: 'example.note', body: { i } });

const srv = Bun.serve({
  port: 0,
  fetch: createMessageServer(server, {
    'example.ping': async env => replyTo(server, env, { type: 'example.pong', body: env.body }),
    'example.fire': async () => null,
    'example.fail': async () => { throw new AccordError('bad_request', 'not allowed'); },
    [MT_LOG_GET]: env => handleLogGet(server, log, env),
  }),
});
afterAll(() => srv.stop(true));
const ch = new HttpChannel(`http://localhost:${srv.port}`);

describe('HTTP', () => {
  test('request and verified reply', async () => {
    const res = await request(ch, client, createEnvelope(client, { to: server.did, type: 'example.ping', body: { n: 1 } }), 'example.pong');
    expect(res.body).toEqual({ n: 1 });
  });

  test('202 without a reply', async () => {
    expect(await ch.send(createEnvelope(client, { to: server.did, type: 'example.fire', body: null }))).toBeNull();
  });

  test('an error comes signed', async () => {
    await expect(request(ch, client, createEnvelope(client, { to: server.did, type: 'example.fail', body: null }))).rejects.toThrow(/bad_request/);
    await expect(request(ch, client, createEnvelope(client, { to: server.did, type: 'example.unknown', body: null }))).rejects.toThrow(/unknown_type/);
  });

  test('a repeat and a wrong addressee are rejected', async () => {
    const env = createEnvelope(client, { to: server.did, type: 'example.ping', body: null });
    await ch.send(env);
    await expect(ch.send(env)).rejects.toThrow(/409/);
    await expect(ch.send(createEnvelope(client, { to: generateKeyPair().did, type: 'example.ping', body: null }))).rejects.toThrow(/400/);
  });

  test('a journal is fetched page by page and verified', async () => {
    const { records, head } = await fetchLog(ch, client, server.did);
    expect(records.length).toBe(LOG_PAGE_MAX + 5);
    expect(head?.seq).toBe(LOG_PAGE_MAX + 4);
    await log.append({ type: 'example.note', body: { i: -1 } });
    const more = await fetchLog(ch, client, server.did, head!);
    expect(more.records.length).toBe(1);
  });
});
