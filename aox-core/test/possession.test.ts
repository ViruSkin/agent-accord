import { describe, expect, test } from 'bun:test';
import { generateKeyPair, chunkRoot, provePossession, possessionErrors, challengeIndices, blobId, POSSESSION_CHUNK, type Beacon } from '../src/index.ts';

describe('доказательство хранения', () => {
  const st = generateKeyPair(), owner = generateKeyPair();
  const bytes = crypto.getRandomValues(new Uint8Array(POSSESSION_CHUNK * 200 + 123));
  const blob = blobId(bytes), root = chunkRoot(bytes), check = '2026-12-31T00:00:00.000Z';
  const beacon: Beacon = { chain: 'test', height: 7, time: 1, id: 'sha256:' + 'ab'.repeat(32) };
  const expect0 = { storage: st.did, owner: owner.did, blob, root, size: bytes.length, check, beacon };
  test('честное хранилище проходит; владельцу нужен только корень', () => {
    const p = provePossession(st, { owner: owner.did, blob, bytes, check, beacon });
    expect(p.chunks.length).toBe(64);
    expect(possessionErrors(p, expect0)).toEqual([]);
  });
  test('доказательство для другого владельца того же файла не засчитывается', () => {
    const p = provePossession(st, { owner: generateKeyPair().did, blob, bytes, check, beacon });
    expect(possessionErrors(p, expect0).join()).toMatch(/другого владельца/);
  });
  test('другой маяк — другие куски; старое доказательство к новому сроку не подходит', () => {
    const other = { ...beacon, id: 'sha256:' + 'cd'.repeat(32) };
    expect(challengeIndices(other, root, bytes.length, check)).not.toEqual(challengeIndices(beacon, root, bytes.length, check));
    const p = provePossession(st, { owner: owner.did, blob, bytes, check, beacon });
    expect(possessionErrors(p, { ...expect0, beacon: other }).join()).toMatch(/маяк/);
  });
  test('потерянный кусок не подделать', () => {
    const broken = bytes.slice(); broken.fill(0, 0, POSSESSION_CHUNK * 100);   // половина файла потеряна
    const p = provePossession(st, { owner: owner.did, blob, bytes: broken, check, beacon });
    expect(possessionErrors(p, expect0).length).toBeGreaterThan(0);
  });
  test('маленький файл — один кусок', () => {
    const b = new Uint8Array([1, 2, 3]);
    const p = provePossession(st, { owner: owner.did, blob: blobId(b), bytes: b, check, beacon });
    expect(possessionErrors(p, { ...expect0, blob: blobId(b), root: chunkRoot(b), size: 3 })).toEqual([]);
  });
});
