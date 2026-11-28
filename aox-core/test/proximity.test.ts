import { describe, expect, test } from 'bun:test';
import { generateKeyPair, proximityPair, requestMeeting, answerMeeting, meetingErrors, meetingHint, evalCond, signFact, signMeeting, type ReceivedFact, type HashId, type ProximityLink } from '../src/index.ts';

// Выдуманная сделка: мастер приехал чинить кондиционер, клиент подтверждает приезд.
const escrow = 'sha256:' + '7'.repeat(64);
const client = generateKeyPair(), master = generateKeyPair(), stranger = generateKeyPair();
const deals = [{ escrow, role: 'client', key: client, peers: { client: client.did, master: master.did } }];
const ask = (link: ProximityLink, key = master, extra: { about?: string } = {}) => requestMeeting(link, { key, role: 'master', with: 'client', escrow, peerKey: client.did, ...extra });

describe('встреча по ближнему каналу (ADR 0026)', () => {
  test('вызов — пинги — согласие человека — токен на этот вызов и только для мастера', async () => {
    const [m, c] = proximityPair();
    const seen: unknown[] = [];
    const [res, tok] = await Promise.all([ask(m, master, { about: 'sha256:' + 'a'.repeat(64) }), answerMeeting(c, { deals, confirm: r => { seen.push(r); return true; } })]);
    expect(tok).not.toBeNull();
    expect(res.token.sig).toBe(tok!.sig);
    expect(res.token.peer).toBe(master.did);
    expect(seen[0]).toMatchObject({ escrow, role: 'client', peerRole: 'master', about: 'sha256:' + 'a'.repeat(64) });
    const now = Date.now();
    expect(meetingErrors(res.token, { key: client.did, escrow, now, about: 'sha256:' + 'a'.repeat(64), peer: master.did })).toEqual([]);
    // другой стороне этот токен не годится
    expect(meetingErrors(res.token, { key: client.did, escrow, now, about: 'sha256:' + 'a'.repeat(64), peer: stranger.did })[0]).toMatch(/другой стороне/);
  });

  test('условие cosigned с near: годится только токен с ближнего канала', async () => {
    const [m, c] = proximityPair();
    const [res] = await Promise.all([ask(m), answerMeeting(c, { deals, confirm: () => true })]);
    const fact = (cosign: unknown): ReceivedFact => ({ fact: signFact(master, { agreement: escrow as HashId, role: 'master', event: 'arrived', data: { cosign } as never }), received_at: 0 });
    const near = { cosigned: { fact: 'arrived', by: 'master', with: 'client', near: true } };
    expect(evalCond(near, [fact(res.token)], 0, 0)).toBe(true);
    expect(evalCond(near, [fact(signMeeting(client, { role: 'client', escrow }))], 0, 0)).toBe(false);   // картинка или строка — не встреча
  });

  test('пересылка через сеть: круг длинный — обе стороны отказываются', async () => {
    const [m, c] = proximityPair({ delayMs: 25 });
    const [res, tok] = await Promise.all([ask(m).catch(e => e as Error), answerMeeting(c, { deals, confirm: () => true })]);
    expect(tok).toBeNull();
    expect(String(res)).toMatch(/далеко/);
  });

  test('человек не подтвердил; чужой вызов; не та сделка', async () => {
    let [m, c] = proximityPair();
    let [res] = await Promise.all([ask(m).catch(e => e as Error), answerMeeting(c, { deals, confirm: () => false })]);
    expect(String(res)).toMatch(/не подтвердил/);
    [m, c] = proximityPair();
    [res] = await Promise.all([ask(m, stranger).catch(e => e as Error), answerMeeting(c, { deals, confirm: () => true })]);
    expect(String(res)).toMatch(/не стороной сделки/);
    [m, c] = proximityPair();
    [res] = await Promise.all([requestMeeting(m, { key: master, role: 'master', with: 'client', escrow: 'sha256:' + '8'.repeat(64), peerKey: client.did }).catch(e => e as Error), answerMeeting(c, { deals, confirm: () => true })]);
    expect(String(res)).toMatch(/нет такой сделки/);
  });

  test('подсказка о сделке каждый раз новая: по эфиру сделки не связать', () => {
    expect(meetingHint(escrow, 'AAAAAAAAAAAAAAAAAAAAAA')).not.toBe(meetingHint(escrow, 'AQAAAAAAAAAAAAAAAAAAAA'));
  });
});
