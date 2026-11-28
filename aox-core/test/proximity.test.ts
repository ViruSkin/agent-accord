import { describe, expect, test } from 'bun:test';
import { generateKeyPair, proximityPair, requestMeeting, answerMeeting, meetingErrors, meetingHint, evalCond, signFact, signMeeting, requestEntry, answerEntry, holderProofErrors, type ReceivedFact, type HashId, type ProximityLink } from '../src/index.ts';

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

// Выдуманный вход: библиотека выдала читательский абонемент, читатель проходит через рамку у входа.
describe('вход по документу через ближний канал (ADR 0027)', () => {
  const library = generateKeyPair(), reader = generateKeyPair(), other = generateKeyPair();
  const tag = ('sha256:' + 'b'.repeat(64)) as HashId, foreign = ('sha256:' + 'c'.repeat(64)) as HashId;
  const card = { tag, issuer: library.did, key: reader, id: 'card-1' };
  const gate = (link: ProximityLink, key = library, holder = reader.did) => requestEntry(link, { key, tags: [foreign, tag], holderOf: () => holder });

  test('вызов рамки — человек выбрал документ — доказательство на этот вызов и только для рамки', async () => {
    const [g, p] = proximityPair();
    const seen: unknown[] = [];
    const [res, proof] = await Promise.all([gate(g), answerEntry(p, { tickets: [card, { tag: foreign, issuer: other.did, key: reader }], confirm: r => { seen.push(r); return r.tickets[0]!.tag; } })]);
    expect(res.tag).toBe(tag);
    expect(proof!.sig).toBe(res.proof.sig);
    expect((seen[0] as { tickets: unknown[] }).tickets).toHaveLength(1);       // только документы этой рамки
    expect(holderProofErrors(res.proof, { tag, holder: reader.did, requester: library.did, challenge: res.proof.challenge! })).toEqual([]);
    expect(holderProofErrors(res.proof, { tag, holder: reader.did, requester: library.did, challenge: 'другой' })[0]).toMatch(/другой вызов/);
  });

  test('пересылка через сеть, чужой держатель, отказ человека, чужая рамка — входа нет', async () => {
    const run = async (o: { delayMs?: number; holder?: typeof reader.did; yes?: boolean; key?: typeof library }) => {
      const [g, p] = proximityPair({ delayMs: o.delayMs ?? 0 });
      const [res, proof] = await Promise.all([gate(g, o.key ?? library, o.holder ?? reader.did).catch(e => e as Error), answerEntry(p, { tickets: [card], confirm: r => o.yes === false ? null : r.tickets[0]!.tag })]);
      return { err: String(res instanceof Error ? res.message : ''), proof };
    };
    expect((await run({ delayMs: 25 })).err).toMatch(/далеко/);
    expect((await run({ holder: other.did })).err).toMatch(/не тот, кто держит/);   // билет уже передан другому
    expect((await run({ yes: false })).err).toMatch(/не подтвердил/);
    expect((await run({ key: other })).err).toMatch(/нет ваших билетов/);          // рамка чужого заведения
  });
});
