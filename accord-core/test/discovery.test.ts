import { expect, test, afterAll } from 'bun:test';
import { generateKeyPair, serveParticipant, discover, signInfo, verifyInfo } from '../src/index.ts';

const k = generateKeyPair();
const srv = serveParticipant({ keys: k, handlers: {}, port: 0, info: { role: 'indexer', name: 'Example' } });
afterAll(() => srv.stop(true));

test('introduction by link: the did and role from a signed card', async () => {
  const i = await discover(`http://127.0.0.1:${srv.port}`);
  expect(i.did).toBe(k.did);
  expect(i.role).toBe('indexer');
  expect(() => verifyInfo({ ...signInfo(k, { role: 'indexer', name: 'x' }), name: 'substituted' })).toThrow(/signature/);
});
