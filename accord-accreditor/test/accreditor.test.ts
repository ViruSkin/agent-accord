import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { MT_ACCREDITOR_ADDRESS, generateKeyPair, HttpChannel, request, createEnvelope, fetchLog, TrustView, issueCredential, verifyCredential, AccordError } from 'accord-core';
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
const apply = (k = verifier, body: object = { name: 'Example Certification', kinds: ['person', 'organization'], contact: 'ops@example.org' }) =>
  request(ch, k, createEnvelope(k, { to: acc.did, type: MT_APPLY, body: body as never }), MT_APPLICATION);

describe('accreditor', () => {
  let appId = '';

  test('a verifier applies; a repeated application returns the same one', async () => {
    const r = await apply();
    appId = (r.body as { id: string }).id;
    expect((r.body as { status: string }).status).toBe('pending');
    expect(((await apply()).body as { id: string }).id).toBe(appId);
  });

  test('a malformed application is rejected with a signed error', async () => {
    await expect(apply(generateKeyPair(), { name: '', kinds: ['person'] })).rejects.toThrow(/bad_request/);
    await expect(apply(generateKeyPair(), { name: 'X', kinds: ['robot'] })).rejects.toThrow(/bad_request/);
  });

  test('someone else\'s application cannot be viewed', async () => {
    const k = generateKeyPair();
    const sub = subscribeStream(`http://127.0.0.1:${srv.port}`, k, acc.did, MT_WATCH, { id: appId }, { onEvent: () => {} });
    await expect(sub.ready).rejects.toThrow(/not your/);
  });

  test('approval → accreditation in the journal → this verifier\'s passports pass the check', async () => {
    // the decision reaches the verifier over the subscription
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

  test('revocation of an accreditation: new passports issued after it do not pass', async () => {
    await acc.revoke(verifier.did, 'violation of the rules', new Date(Date.now() - 1000));
    const { records } = await fetchLog(ch, generateKeyPair(), acc.did);
    const view = new TrustView([acc.did]); view.ingest(records);
    const { credential } = issueCredential(verifier, { subject: generateKeyPair().did, kind: 'person', claims: { human: true }, ttlMs: 86_400_000 });
    expect(verifyCredential(credential, view).ok).toBe(false);
    await expect(acc.revoke(verifier.did, 'once more')).rejects.toThrow(/no active/);
  });

  test('rejection of an application', async () => {
    const k = generateKeyPair();
    const id = ((await apply(k)).body as { id: string }).id;
    await acc.reject(id, 'no documents');
    expect(acc.applications().find(a => a.id === id)).toBeUndefined();
    await expect(acc.reject(id, 'again')).rejects.toThrow();
    expect(() => acc.application('no-such')).toThrow(AccordError);
  });

  test('a stake answers for one accreditation: it cannot be used in another application, also after a refusal or a revocation', async () => {
    const arbiter = generateKeyPair(), stake = { id: 'stake-1', party: arbiter.did, beneficiary: acc.did, amount: 1000, currency: 'THB', state: 'locked' };
    const sent: unknown[] = [];
    (acc as unknown as { chainClient: unknown }).chainClient = { account: { stakes: [stake] }, on: () => () => {}, close: () => {}, send: async (_t: string, b: unknown) => { sent.push(b); return { ok: true }; } };
    acc.setConfig({ chain: { did: acc.did, url: 'http://127.0.0.1:1', chain: 't' }, arbiter_min_stake: { amount: 1000, currency: 'THB' } });
    const body = { role: 'arbiter', name: 'Arbiter', url: 'http://127.0.0.1:1', stake: { id: stake.id } };
    const id = ((await apply(arbiter, body)).body as { id: string }).id;
    // two decisions at once: only one of them is made
    expect((await Promise.allSettled([acc.approve(id), acc.approve(id), acc.reject(id, 'no')])).filter(x => x.status === 'fulfilled').length).toBe(1);
    await expect(apply(arbiter, body)).rejects.toThrow(/already been used/);
    // it moves: only itself, to a real address, and not every minute
    const at = (k: typeof arbiter, url: string) => request(ch, k, createEnvelope(k, { to: acc.did, type: MT_ACCREDITOR_ADDRESS, body: { url } }), MT_ACCREDITOR_ADDRESS);
    const where = async () => { const v = new TrustView([acc.did]); v.ingest(await acc.log.list()); return v.arbiterUrl(arbiter.did); };
    expect(acc.application(id).status).toBe('approved');
    {
      const n = (await acc.log.list()).length;
      await at(arbiter, body.url);
      expect((await acc.log.list()).length).toBe(n);          // the same address: nothing to write
      await expect(at(generateKeyPair(), 'http://127.0.0.1:3')).rejects.toThrow('no accreditation');
      await expect(at(arbiter, 'file:///etc')).rejects.toThrow('http(s)');
      await at(arbiter, 'http://127.0.0.1:2');
      expect(await where()).toBe('http://127.0.0.1:2');
      await expect(at(arbiter, 'http://127.0.0.1:3')).rejects.toThrow('try again later');
    }
    await acc.revoke(arbiter.did, 'bias');
    await expect(at(arbiter, 'http://127.0.0.1:4')).rejects.toThrow('no accreditation');
    expect(await where()).toBe('http://127.0.0.1:2');         // it still judges the deals it was drawn for
    await expect(apply(arbiter, body)).rejects.toThrow(/already been used/);
    expect(sent).toEqual([]);           // nothing released the stake of the accreditation
    acc.disconnectChain();
  });
});
