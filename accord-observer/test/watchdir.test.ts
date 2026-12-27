// Отвод отдельных процессов через папку: каждый процесс дописывает свой файл, хаб читает по уведомлению.
import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, Log, MemoryLogStorage } from 'accord-core';
import { startHub } from '../src/hub.ts';

test('процесс с ACCORD_TAP_DIR пишет копии, хаб их видит сразу; процесс завершается сам', async () => {
  const dir = new URL('../.test-data/watch/', import.meta.url).pathname;
  rmSync(dir, { recursive: true, force: true });
  const hub = startHub({ port: 0, watchDir: dir });
  const k = generateKeyPair();
  const got = new Promise<void>(res => { const off = hub.onEvent(e => { if (e.record?.type === 'demo.from-child') { off(); res(); } }); });
  // дочерний процесс: короткая команда, которая просто заканчивается (раньше открытое соединение её держало)
  const child = Bun.spawn(['bun', '-e', `
    const { Log, MemoryLogStorage, keyPairFromSeed, fromB64u } = await import('accord-core');
    const log = await Log.open(keyPairFromSeed(fromB64u('${Buffer.from(k.secretKey).toString('base64url')}')), new MemoryLogStorage());
    await log.append({ type: 'demo.from-child', body: 1 });
  `], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, ACCORD_TAP_DIR: dir } });
  expect(await child.exited).toBe(0);
  await got;
  const e = hub.events().find(x => x.record?.type === 'demo.from-child')!;
  expect(e.seen_by).toBe(k.did);
  expect(typeof e.source).toBe('string');
  hub.stop();
  rmSync(dir, { recursive: true, force: true });
  void Log; void MemoryLogStorage;
});
