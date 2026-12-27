import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, HttpChannel, request, createEnvelope, fetchLog, TrustView, issueCredential, verifyCredential, AccordError } from 'accord-core';
import { subscribeStream, type Envelope } from 'accord-core';
import { Accreditor, MT_APPLY, MT_WATCH, MT_APPLICATION } from '../src/accreditor.ts';
import { startServer } from '../src/server.ts';

const dir = new URL('../.test-data/acc/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const acc = await Accreditor.init(dir);
const srv = startServer(acc, 0);
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);
const verifier = generateKeyPair();
const apply = (k = verifier, body: object = { name: 'Пример-Удостоверение', kinds: ['person', 'organization'], contact: 'ops@example.org' }) =>
  request(ch, k, createEnvelope(k, { to: acc.did, type: MT_APPLY, body: body as never }), MT_APPLICATION);

describe('аккредитор', () => {
  let appId = '';

  test('верификатор подаёт заявку, повторная возвращает ту же', async () => {
    const r = await apply();
    appId = (r.body as { id: string }).id;
    expect((r.body as { status: string }).status).toBe('pending');
    expect(((await apply()).body as { id: string }).id).toBe(appId);
  });

  test('некорректная заявка отклоняется подписанной ошибкой', async () => {
    await expect(apply(generateKeyPair(), { name: '', kinds: ['person'] })).rejects.toThrow(/bad_request/);
    await expect(apply(generateKeyPair(), { name: 'X', kinds: ['robot'] })).rejects.toThrow(/bad_request/);
  });

  test('чужую заявку не посмотреть', async () => {
    const k = generateKeyPair();
    const sub = subscribeStream(`http://127.0.0.1:${srv.port}`, k, acc.did, MT_WATCH, { id: appId }, { onEvent: () => {} });
    await expect(sub.ready).rejects.toThrow(/не ваша/);
  });

  test('одобрение → аккредитация в журнале → паспорта этого верификатора проходят проверку', async () => {
    // решение приходит верификатору по подписке
    const events: string[] = [];
    let pending!: () => void; const subscribed = new Promise<void>(r => { pending = r; });
    const decided = new Promise<void>(res => {
      const sub = subscribeStream(`http://127.0.0.1:${srv.port}`, verifier, acc.did, MT_WATCH, { id: appId }, { onEvent: (e: Envelope) => {
        const s = (e.body as { status: string }).status; events.push(s);
        if (s === 'pending') pending(); else { sub.close(); res(); }
      } });
    });
    await subscribed;
    await acc.approve(appId, { days: 30 });
    await decided;
    expect(events).toEqual(['pending', 'approved']);

    const reader = generateKeyPair();
    const { records } = await fetchLog(ch, reader, acc.did);
    const view = new TrustView([acc.did]);
    expect(view.ingest(records)).toEqual([]);
    const { credential } = issueCredential(verifier, { subject: generateKeyPair().did, kind: 'person', claims: { human: true }, ttlMs: 86_400_000 });
    expect(verifyCredential(credential, view).ok).toBe(true);
  });

  test('отзыв аккредитации: новые паспорта после отзыва не проходят', async () => {
    await acc.revoke(verifier.did, 'нарушение правил', new Date(Date.now() - 1000));
    const { records } = await fetchLog(ch, generateKeyPair(), acc.did);
    const view = new TrustView([acc.did]); view.ingest(records);
    const { credential } = issueCredential(verifier, { subject: generateKeyPair().did, kind: 'person', claims: { human: true }, ttlMs: 86_400_000 });
    expect(verifyCredential(credential, view).ok).toBe(false);
    await expect(acc.revoke(verifier.did, 'ещё раз')).rejects.toThrow(/нет действующих/);
  });

  test('отклонение заявки', async () => {
    const k = generateKeyPair();
    const id = ((await apply(k)).body as { id: string }).id;
    await acc.reject(id, 'нет документов');
    expect(acc.applications().find(a => a.id === id)).toBeUndefined();
    await expect(acc.reject(id, 'снова')).rejects.toThrow();
    expect(() => acc.application('нет-такой')).toThrow(AccordError);
  });
});
