import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { Gateway, startGateway, ownerRequest } from '../src/index.ts';

const dir = new URL('../.test-data/gw/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const gw = await Gateway.init(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('events: whoever is waiting gets the next one immediately, without polling', async () => {
  const waiting = gw.nextEvent(gw.lastSeq());
  gw.push('demo', { n: 1 });
  expect((await waiting).data).toEqual({ n: 1 });
  expect((await gw.nextEvent(0)).kind).toBe('demo');      // what has already happened is returned immediately
});

test('confirmation: the action runs only after the person decides', async () => {
  let ran = 0;
  const c = gw.requestConfirmation('pay', { sum: 1 }, async () => { ran++; return { ok: true }; });
  expect(ran).toBe(0);
  const after = gw.lastSeq();
  await gw.decide(c.id, true);
  expect(ran).toBe(1);
  expect((await gw.nextEvent(after)).kind).toBe('confirmation.confirmed');
  await expect(gw.decide(c.id, true)).rejects.toThrow();  // not possible a second time
  const d = gw.requestConfirmation('another', {}, async () => { ran++; return null; });
  await gw.decide(d.id, false);
  expect(ran).toBe(1);
});

test('AI connection keys: only the hash is stored, revocation takes effect immediately', () => {
  const { id, token } = gw.addClient('assistant');
  expect(gw.authenticate(token)?.name).toBe('assistant');
  expect(gw.authenticate(token + 'x')).toBeNull();
  expect(JSON.stringify(gw.clients())).not.toContain(token);
  gw.revokeClient(id);
  expect(gw.authenticate(token)).toBeNull();
});

test('the person\'s page: the link works once, then a session; what others wrote is escaped; another page cannot send the form', async () => {
  const srv = await startGateway(gw, { port: 0 });
  try {
    const link = srv.confirmUrl, first = await fetch(link);
    const cookie = first.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly; SameSite=Strict');
    expect((await fetch(link)).status).toBe(403);
    expect((await fetch(`${srv.url}/confirm`)).status).toBe(403);
    const c = gw.requestConfirmation('<script>x</script>', { a: '"><img>' }, async () => null);
    const page = await fetch(`${srv.url}/confirm`, { headers: { cookie } }), html = await page.text();
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img>');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    const form = () => { const f = new FormData(); f.set('id', c.id); f.set('decision', 'yes'); return f; };
    expect((await fetch(`${srv.url}/confirm`, { method: 'POST', headers: { cookie, origin: 'http://127.0.0.1:1' }, body: form() })).status).toBe(403);
    expect(gw.confirmation(c.id)!.status).toBe('pending');
    await ownerRequest(srv.url, gw.ownerToken, { method: 'POST', body: form(), redirect: 'manual' });
    expect(gw.confirmation(c.id)!.status).toBe('confirmed');
  } finally { srv.stop(true); }
});

test('one AI connection does not see the requests of another', async () => {
  const from = gw.lastSeq();
  const c = gw.asClient('a', () => gw.requestConfirmation('of a', {}, async () => 'secret of a'));
  await gw.decide(c.id, true);
  gw.push('common', {});
  expect((await gw.nextEvent(from, 'b')).kind).toBe('common');
  expect((await gw.nextEvent(from, 'a')).kind).toBe('confirmation.requested');
  expect(JSON.stringify(gw.recentEvents(50, 'b'))).not.toContain('secret of a');
});
