import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, statSync } from 'node:fs';
import { FileLogStorage, createKeyFile, loadKeyFile, Log, verifyChain } from '../src/index.ts';

const dir = new URL('../.test-data/fs/', import.meta.url).pathname;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('файлы', () => {
  test('ключи сохраняются с правами 0600 и читаются обратно', () => {
    const k = createKeyFile(dir + 'keys.json');
    expect(statSync(dir + 'keys.json').mode & 0o777).toBe(0o600);
    expect(loadKeyFile(dir + 'keys.json').did).toBe(k.did);
    expect(() => createKeyFile(dir + 'keys.json')).toThrow();
  });
  test('журнал в JSONL переживает переоткрытие', async () => {
    const k = loadKeyFile(dir + 'keys.json');
    const a = await Log.open(k, new FileLogStorage(dir + 'log.jsonl'));
    await a.append({ type: 'example.note', body: 1 });
    const b = await Log.open(k, new FileLogStorage(dir + 'log.jsonl'));
    await b.append({ type: 'example.note', body: 2 });
    expect(verifyChain(await b.list()).ok).toBe(true);
    expect((await b.head())?.seq).toBe(1);
  });
});
