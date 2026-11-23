import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { Gateway } from '../src/index.ts';

const dir = new URL('../.test-data/gw/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const gw = await Gateway.init(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('события: ожидающий получает следующее сразу, без опроса', async () => {
  const waiting = gw.nextEvent(gw.lastSeq());
  gw.push('demo', { n: 1 });
  expect((await waiting).data).toEqual({ n: 1 });
  expect((await gw.nextEvent(0)).kind).toBe('demo');      // уже случившееся отдаётся сразу
});

test('подтверждение: действие выполняется только после решения человека', async () => {
  let ran = 0;
  const c = gw.requestConfirmation('оплатить', { sum: 1 }, async () => { ran++; return { ok: true }; });
  expect(ran).toBe(0);
  const after = gw.lastSeq();
  await gw.decide(c.id, true);
  expect(ran).toBe(1);
  expect((await gw.nextEvent(after)).kind).toBe('confirmation.confirmed');
  await expect(gw.decide(c.id, true)).rejects.toThrow();  // второй раз нельзя
  const d = gw.requestConfirmation('ещё', {}, async () => { ran++; return null; });
  await gw.decide(d.id, false);
  expect(ran).toBe(1);
});

test('ключи подключения ИИ: хранится только хеш, отзыв действует сразу', () => {
  const { id, token } = gw.addClient('ассистент');
  expect(gw.authenticate(token)?.name).toBe('ассистент');
  expect(gw.authenticate(token + 'x')).toBeNull();
  expect(JSON.stringify(gw.clients())).not.toContain(token);
  gw.revokeClient(id);
  expect(gw.authenticate(token)).toBeNull();
});
