// Эталонные примеры по разделам спецификации: 01 (смена ключей), 03 (схемы, поиск), 04 (соглашения),
// 05 (факты, план, встреча), 06 (тарифы арбитров), 07 (репутация), 09 (документы, вход), 11 (аудит).
// Пишет новые файлы в aox-protocol/test-vectors/v0/ рядом с прежними (их не трогает).
// Запуск: bun run gen-vectors:sections
import { sha256 } from '@noble/hashes/sha2.js';
import {
  keyPairFromSeed, fromHex, toHex, toB64u, fromB64u, utf8, concat, canonicalBytes, signBytes, rotateKeys, nextCommitment,
  signQuote, createOffer, acceptOffer, offerId, offerSigningBytes, verifyAgreement,
  signFact, factSigningBytes, planErrors, evalCond, payoutAmount, signMeeting, meetingErrors, meetingHint, entryHint,
  requestMeeting, answerMeeting, requestEntry, answerEntry, proximityPair,
  draftDocument, signDocument, documentDigest, useTag, holdingTag, signHolderProof, holderProofErrors,
  signRecord, recordId, schemaId, schemaErrors, validateBySchema, queryErrors, matchRecord, hitDistance, hitSortKey, compareHits,
  signSearchResponse, queryHash, verifySearchResults, pageOrderErrors, omissionProof,
  tariffErrors, tariffFee, arbiterQuoteFee, pickArbiter, percentFee, withinCap,
  splitSecret, combineShares, sealForAudit, signWarrant,
  signChainClosure, computeReputation, RT_REVIEW, REVIEW_AUTHOR_DOMAIN,
  type EscrowPlan, type ReceivedFact, type Cond, type SchemaBody, type SearchQuery, type SignedRecord, type ProximityLink, type HashId, type Did, type KeyPair, type ChainClosure, type Json,
} from '../src/index.ts';

const out = new URL('../../aox-protocol/test-vectors/v0/', import.meta.url);
const save = async (name: string, v: unknown) => { await Bun.write(new URL(name, out), JSON.stringify(v, null, 2) + '\n'); console.log('записано:', new URL(name, out).pathname); };
// ключи — из seed: seed_hex у каждого, чтобы другая реализация вывела те же did
const seed = (n: number) => fromHex(n.toString(16).padStart(2, '0').repeat(32));
const K = (n: number, opts: { next?: Uint8Array } = {}) => keyPairFromSeed(seed(n), opts);
const keyRow = (name: string, n: number, k: KeyPair) => ({ name, seed_hex: toHex(seed(n)), did: k.did });
const T0 = Date.parse('2026-11-28T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const H = (n: number) => ('sha256:' + String(n).padStart(64, '0')) as HashId;

// ---------- 01: смена ключей ----------
{
  const next = seed(0x21);
  const k = K(0x20, { next });
  const msg = utf8('aox: пример подписи');
  const before = toB64u(signBytes(k, msg));
  const did = k.did, inception = k.keyset;
  const rotation = rotateKeys(k, next, { now: new Date(T0) });
  const after = toB64u(signBytes(k, msg));
  await save('identity.json', {
    description: 'AOX: смена ключей по объявленному набору. См. spec/01-identity.md §Смена ключей, ADR 0022',
    keys: [{ name: 'org', seed_hex: toHex(seed(0x20)), next_seed_hex: toHex(next), did, inception_keyset: inception, next_commitment: nextCommitment(next) }],
    message_hex: toHex(msg),
    signature_before: before,
    rotation,
    keyset_after: k.keyset,
    signature_after: after,
    checks: [
      'did не меняется: did(inception_keyset) = did; проверяющий знает inception_keyset',
      'rotation проходит проверку: подписан новым набором, новый набор совпадает с next_commitment прежнего',
      'signature_after проверяется по did без знания о смене (история смен — в подписи, AXS2)',
      'signature_before верна (подпись без времени, прежний набор)',
    ],
    invalid: [
      { reason: 'подменён новый набор ключей', rotation: { ...rotation, keyset: inception } },
      { reason: 'подменён номер смены', rotation: { ...rotation, n: 2 } },
    ],
  });
}

// ---------- 04: котировка, предложение, согласие ----------
const buyer = K(0x30), seller = K(0x31), carrier = K(0x32), stranger = K(0x33);
const quote = signQuote(seller, { to: buyer.did, profile: 'demo/v0', request: { item: 'стул' }, terms: { price: 5000 }, ttlMs: 3_600_000, now: new Date(T0) });
const offer = createOffer(buyer, { profile: 'demo/v0', roles: { buyer: buyer.did, seller: seller.did, carrier: carrier.did }, terms: { total: 5600 }, quotes: [quote], ttlMs: 3_600_000, now: new Date(T0 + 60_000) });
const accS = acceptOffer(seller, offer, new Date(T0 + 120_000)), accC = acceptOffer(carrier, offer, new Date(T0 + 180_000));
const agreementId = offerId(offer);
{
  const vs = (a: unknown) => { const r = verifyAgreement(a); return r.ok ? { ok: true, id: r.id, complete: r.complete, missing: r.missing } : { ok: false }; };
  await save('agreements.json', {
    description: 'AOX: котировка, предложение, согласия, соглашение. См. spec/04-negotiation.md',
    keys: [keyRow('buyer', 0x30, buyer), keyRow('seller', 0x31, seller), keyRow('carrier', 0x32, carrier), keyRow('stranger', 0x33, stranger)],
    quote, offer, offer_signing_input_hex: toHex(offerSigningBytes(offer)), offer_id: agreementId,
    acceptances: { seller: accS, carrier: accC },
    agreements: [
      { name: 'все согласны', agreement: { offer, acceptances: [accS, accC] }, expected: vs({ offer, acceptances: [accS, accC] }) },
      { name: 'не хватает перевозчика', agreement: { offer, acceptances: [accS] }, expected: vs({ offer, acceptances: [accS] }) },
      { name: 'изменены условия после подписи', agreement: { offer: { ...offer, terms: { total: 1 } }, acceptances: [accS, accC] }, expected: { ok: false } },
      { name: 'согласие от постороннего', agreement: { offer, acceptances: [accS, { ...accC, party: stranger.did }] }, expected: { ok: false } },
      { name: 'согласие на другое предложение', agreement: { offer, acceptances: [accS, { ...accC, offer: H(1) }] }, expected: { ok: false } },
    ],
  });
}

// ---------- 05: факты, план, условия ----------
{
  const [client, maker, courier] = [K(0x40), K(0x41), K(0x42)];
  const o = createOffer(client, { profile: 'demo/v0', roles: { client: client.did, maker: maker.did, courier: courier.did }, terms: {}, ttlMs: 3_600_000, now: new Date(T0) });
  const id = offerId(o);
  const HR = 3_600_000;
  const plan: EscrowPlan = { mode: 'escrow', ledger: K(0x43).did, payer: 'client', currency: 'XTS', payouts: [
    { to: 'maker', cap: 1000, amount_from: { fact: 'made', by: 'maker', field: 'amount' },
      release: { any: [{ fact: 'got', by: 'client' }, { all: [{ after: { fact: 'brought', by: 'courier', ms: 24 * HR } }, { not: { fact: 'complaint', by: 'client' } }] }] } },
    { to: 'courier', cap: 100, release: { fact: 'got', by: 'client' } } ],
    refund_all: { all: [{ deadline: { ms: 48 * HR } }, { not: { fact: 'made', by: 'maker' } }] } };
  const keyOf: Record<string, KeyPair> = { client, maker, courier };
  const fact = (role: string, event: string, at: number, data: Json = null) => signFact(keyOf[role]!, { agreement: id, role, event, data, now: new Date(T0 + at) });
  const facts = {
    made: fact('maker', 'made', HR, { amount: 800 }), brought: fact('courier', 'brought', 2 * HR), got: fact('client', 'got', 3 * HR),
    complaint: fact('client', 'complaint', 3 * HR), made_over: fact('maker', 'made', HR, { amount: 5000 }),
  };
  const rf = (name: keyof typeof facts, at: number) => ({ fact: name, received_at: T0 + at });
  const resolve = (xs: { fact: keyof typeof facts; received_at: number }[]): ReceivedFact[] => xs.map(x => ({ fact: facts[x.fact], received_at: x.received_at }));
  const cases: { name: string; cond: Cond; facts: { fact: keyof typeof facts; received_at: number }[]; now: number }[] = [
    { name: 'получил — сразу', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('got', 3 * HR)], now: T0 + 3 * HR },
    { name: 'привёз, сутки не прошли', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('brought', 2 * HR)], now: T0 + 20 * HR },
    { name: 'привёз, сутки прошли без жалобы', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('brought', 2 * HR)], now: T0 + 27 * HR },
    { name: 'привёз, сутки прошли, но жалоба', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('brought', 2 * HR), rf('complaint', 3 * HR)], now: T0 + 27 * HR },
    { name: 'срок возврата: изготовления нет', cond: plan.refund_all!, facts: [], now: T0 + 49 * HR },
    { name: 'срок возврата: изготовлено', cond: plan.refund_all!, facts: [rf('made', HR)], now: T0 + 49 * HR },
    { name: 'до срока возврата', cond: plan.refund_all!, facts: [], now: T0 + 47 * HR },
  ];
  const funded_at = T0;
  // подтверждение встречи (ADR 0012, 0026)
  const escrow = H(77), challenge = toB64u(new Uint8Array(16).fill(7));
  const tokNear = signMeeting(client, { role: 'client', escrow, challenge, peer: courier.did, about: H(5), now: T0 });
  const tokPlain = signMeeting(client, { role: 'client', escrow, now: T0 });
  const me = (t: unknown, x: Record<string, unknown>) => meetingErrors(t, { key: client.did, escrow, now: T0 + 1000, ...x } as never).length === 0;
  const meetingCases = [
    { name: 'на вызов, для курьера, под акт', token: tokNear, check: { key: client.did, escrow, now: T0 + 1000, about: H(5), peer: courier.did, challenge }, expected_ok: me(tokNear, { about: H(5), peer: courier.did, challenge }) },
    { name: 'тот же токен — другой стороне', token: tokNear, check: { key: client.did, escrow, now: T0 + 1000, about: H(5), peer: maker.did, challenge }, expected_ok: me(tokNear, { about: H(5), peer: maker.did, challenge }) },
    { name: 'другой акт', token: tokNear, check: { key: client.did, escrow, now: T0 + 1000, about: H(6), peer: courier.did, challenge }, expected_ok: me(tokNear, { about: H(6), peer: courier.did, challenge }) },
    { name: 'устарел', token: tokPlain, check: { key: client.did, escrow, now: T0 + 6 * 60_000 }, expected_ok: me(tokPlain, { now: T0 + 6 * 60_000 }) },
    { name: 'подписал не тот ключ', token: tokPlain, check: { key: maker.did, escrow, now: T0 + 1000 }, expected_ok: meetingErrors(tokPlain, { key: maker.did, escrow, now: T0 + 1000 }).length === 0 },
  ];
  const fact0 = (name: string, f: unknown) => ({ name, fact: f });
  const nearCond: Cond = { cosigned: { fact: 'delivered', by: 'courier', with: 'client', near: true } };
  const plainCond: Cond = { cosigned: { fact: 'delivered', by: 'courier', with: 'client' } };
  const delivered = (tok: unknown) => signFact(courier, { agreement: id, role: 'courier', event: 'delivered', data: { cosign: tok } as never, now: new Date(T0 + HR) });
  const dNear = delivered(tokNear), dPlain = delivered(tokPlain);
  const cosignCases = [nearCond, plainCond].flatMap(c => [['near', dNear], ['plain', dPlain]].map(([n, f]) =>
    ({ name: `${'near' in (c as { cosigned: object }).cosigned ? 'near: true' : 'без near'}, токен ${n}`, cond: c, fact: f, expected: evalCond(c, [{ fact: f as never, received_at: T0 + HR }], T0, T0 + HR) })));
  await save('fulfillment.json', {
    description: 'AOX: факты исполнения, план оплаты, условия, подтверждение встречи. См. spec/05-fulfillment-and-settlement.md',
    keys: [keyRow('client', 0x40, client), keyRow('maker', 0x41, maker), keyRow('courier', 0x42, courier)],
    offer: o, agreement_id: id, plan, plan_errors_expected: planErrors(plan, o),
    invalid_plans: [
      { reason: 'выплата роли вне соглашения', plan: { ...plan, payouts: [{ ...plan.payouts[0]!, to: 'nobody' }] }, expected_errors: planErrors({ ...plan, payouts: [{ ...plan.payouts[0]!, to: 'nobody' }] }, o).length > 0 },
      { reason: 'условие по факту роли вне соглашения', plan: { ...plan, payouts: [{ ...plan.payouts[1]!, release: { fact: 'got', by: 'ghost' } }] }, expected_errors: planErrors({ ...plan, payouts: [{ ...plan.payouts[1]!, release: { fact: 'got', by: 'ghost' } }] }, o).length > 0 },
    ],
    facts, fact_signing_input_hex: { made: toHex(factSigningBytes(facts.made)) },
    invalid_facts: [
      fact0('роль подписана чужим ключом', signFact(courier, { agreement: id, role: 'maker', event: 'made', data: { amount: 1 }, now: new Date(T0) })),
      fact0('изменены данные после подписи', { ...facts.made, data: { amount: 999 } }),
      fact0('факт по другому соглашению', signFact(maker, { agreement: H(2), role: 'maker', event: 'made', data: null, now: new Date(T0) })),
    ],
    funded_at,
    conditions: cases.map(c => ({ ...c, funded_at, expected: evalCond(c.cond, resolve(c.facts), funded_at, c.now) })),
    payout_amounts: [
      { name: 'сумма из факта', payout: 0, facts: [rf('made', HR)], expected: payoutAmount(plan.payouts[0]!, resolve([rf('made', HR)])) },
      { name: 'сумма из факта больше потолка — потолок', payout: 0, facts: [rf('made_over', HR)], expected: payoutAmount(plan.payouts[0]!, resolve([rf('made_over', HR)])) },
      { name: 'без суммы — потолок', payout: 1, facts: [], expected: payoutAmount(plan.payouts[1]!, []) },
    ],
    meeting: { escrow, challenge, tokens: { near: tokNear, plain: tokPlain }, cases: meetingCases, cosigned: cosignCases },
  });
}

// ---------- 05 и 09: ближний канал — производные и записанные сеансы ----------
{
  const T = T0 + 5000;
  const record = () => { const frames: { from: string; frame: unknown }[] = []; const [a, b] = proximityPair();
    const wrap = (l: ProximityLink, from: string): ProximityLink => ({ send: f => { frames.push({ from, frame: JSON.parse(new TextDecoder().decode(f)) }); l.send(f); }, receive: ms => l.receive(ms), close: () => l.close() });
    return { frames, a: wrap(a, 'challenger'), b: wrap(b, 'responder') }; };
  const [courier, buyerK] = [K(0x50), K(0x51)];
  const escrow = H(88), about = H(9);
  const m = record();
  const [mr, mt] = await Promise.all([
    requestMeeting(m.a, { key: courier, role: 'carrier', with: 'buyer', escrow, peerKey: buyerK.did, about, now: () => T }),
    answerMeeting(m.b, { deals: [{ escrow, role: 'buyer', key: buyerK, peers: { buyer: buyerK.did, carrier: courier.did } }], confirm: () => true, now: () => T }),
  ]);
  if (!mt || mr.token.sig !== mt.sig) throw new Error('встреча не записалась');
  const venue = K(0x52), holder = K(0x53), tag = H(99);
  const e = record();
  const [er, ep] = await Promise.all([
    requestEntry(e.a, { key: venue, tags: [H(98), tag], holderOf: () => holder.did, now: () => T }),
    answerEntry(e.b, { tickets: [{ tag, issuer: venue.did, key: holder }], confirm: () => tag, now: () => T }),
  ]);
  if (!ep || er.proof.sig !== ep.sig) throw new Error('вход не записался');
  const ch = (frames: { frame: unknown }[], t: string) => (frames.find(f => (f.frame as { t: string }).t === t)!.frame as { challenge: string }).challenge;
  const mch = ch(m.frames, 'hello'), ech = ch(e.frames, 'entry');
  const kdf = (dom: string, x: string, c: string) => toHex(sha256(concat(utf8(dom), utf8(x), utf8('\n'), fromB64u(c))));
  await save('proximity.json', {
    description: 'AOX: ближний канал (BLE, NFC) — встреча (spec 05 §Встреча по ближнему каналу, ADR 0026) и вход по документу (spec 09 §Вход по ближнему каналу, ADR 0027). Сеансы записаны: проверяйте кадры, а не воспроизводите их (вызов и IV случайны).',
    derivations: {
      meeting: { escrow, challenge: mch, hint: meetingHint(escrow, mch), link_key_hex: kdf('aox/meet-key/v1\n', escrow, mch) },
      entry: { tag, challenge: ech, hint: entryHint(tag, ech), link_key_hex: kdf('aox/entry-key/v1\n', tag, ech) },
      pong_mac: 'первые 16 байтов SHA-256("aox/meet-pong/v1\\n" ‖ K ‖ n), base64url — для каждой пары ping/pong в записи',
      box: 'base64url(IV 12 байтов ‖ AES-256-GCM(K, AAD "aox/meet/v1", JSON))',
    },
    meeting_session: { verify_at: T, keys: [keyRow('carrier', 0x50, courier), keyRow('buyer', 0x51, buyerK)], escrow, role: 'carrier', with: 'buyer', about, frames: m.frames, token: mr.token,
      checks: ['hello.hint = derivations.meeting.hint', 'hello.box расшифровывается K, внутри подпись carrier над "aox/meet-hello/v1\\n" ‖ JCS({escrow, role, with, challenge, at, about})',
        'каждый pong.mac сходится с предыдущим ping.n', 'token.box расшифровывается K и равен token; token проходит проверку (spec 05) с peer = carrier, challenge, about'] },
    entry_session: { verify_at: T, keys: [keyRow('venue', 0x52, venue), keyRow('holder', 0x53, holder)], tags: [H(98), tag], holder: holder.did, frames: e.frames, proof: er.proof,
      checks: ['entry.sig — подпись venue над "aox/entry-hello/v1\\n" ‖ JCS({venue, challenge, at})', 'present.hint = derivations.entry.hint',
        'pong.mac сходятся (ключ — derivations.entry.link_key_hex)', 'proof.box расшифровывается K и равен proof; код владения проходит проверку с for = venue и этим challenge'] },
  });
}

// ---------- 09: документы и код владения ----------
{
  const [doctor, clinic, holder, other] = [K(0x60), K(0x61), K(0x62), K(0x63)];
  const { document, disclosures } = draftDocument({ type: 'demo.permit', holder: holder.did, fields: { name: 'Пример', level: 2 }, ttlMs: 365 * 86_400_000, uses: { count: 2, interval_ms: 0 }, transfers: 1, now: new Date(T0) });
  const signed = signDocument(clinic, signDocument(doctor, document));
  const tag = holdingTag(signed);
  const p1 = signHolderProof(holder, tag, new Date(T0 + 1000), clinic.did, 'Y2hhbGxlbmdlLTE');
  const p2 = signHolderProof(holder, tag, new Date(T0 + 1000));
  const hp = (p: unknown, o: Record<string, unknown>) => holderProofErrors(p, { tag, holder: holder.did, now: new Date(T0 + 2000), ...o } as never).length === 0;
  await save('documents.json', {
    description: 'AOX: документы у владельца, метки погашения и владения, код владения. См. spec/09-verification.md, ADR 0014, 0016, 0027',
    keys: [keyRow('doctor', 0x60, doctor), keyRow('clinic', 0x61, clinic), keyRow('holder', 0x62, holder), keyRow('other', 0x63, other)],
    verify_at: iso(T0 + 2000),
    document: signed, disclosures,
    expected: { digest: documentDigest(signed), use_tags: [useTag(signed, 0), useTag(signed, 1)], holding_tag: tag, signers: [doctor.did, clinic.did] },
    invalid_documents: [
      { reason: 'подписи в другом порядке', document: { ...signed, sigs: [signed.sigs[1], signed.sigs[0]] } },
      { reason: 'изменён вид после подписи', document: { ...signed, type: 'demo.other' } },
      { reason: 'без подписей', document },
    ],
    holder_proofs: [
      { name: 'на вызов, для клиники', proof: p1, check: { tag, holder: holder.did, requester: clinic.did, challenge: 'Y2hhbGxlbmdlLTE', now: iso(T0 + 2000) }, expected_ok: hp(p1, { requester: clinic.did, challenge: 'Y2hhbGxlbmdlLTE' }) },
      { name: 'тот же код — на другой вызов', proof: p1, check: { tag, holder: holder.did, requester: clinic.did, challenge: 'b3RoZXI', now: iso(T0 + 2000) }, expected_ok: hp(p1, { requester: clinic.did, challenge: 'b3RoZXI' }) },
      { name: 'выписан не этому проверяющему', proof: p1, check: { tag, holder: holder.did, requester: other.did, now: iso(T0 + 2000) }, expected_ok: hp(p1, { requester: other.did }) },
      { name: 'держит другой', proof: p2, check: { tag, holder: other.did, now: iso(T0 + 2000) }, expected_ok: holderProofErrors(p2, { tag, holder: other.did, now: new Date(T0 + 2000) }).length === 0 },
      { name: 'устарел', proof: p2, check: { tag, holder: holder.did, now: iso(T0 + 10 * 60_000) }, expected_ok: holderProofErrors(p2, { tag, holder: holder.did, now: new Date(T0 + 10 * 60_000) }).length === 0 },
    ],
  });
}

// ---------- 03: схема и поиск ----------
{
  const schema: SchemaBody = { v: 0, name: 'tool-rental-demo', version: '1', record_types: {
    'demo.point': { key: 'code', fields: { code: { type: 'string', required: true }, geo: { type: 'geo', required: true, filter: true } } },
    'demo.tool': { key: 'code', fields: {
      code: { type: 'string', required: true }, title: { type: 'text', required: true, search: true },
      kind: { type: 'enum', values: ['drill', 'saw'], filter: true }, since: { type: 'datetime', filter: 'range' },
      options: { type: 'array', items: { type: 'object', fields: { props: { type: 'map', filter: true }, price: { type: 'money', filter: 'range', required: true } } } },
    }, variants: { field: 'options', attributes: 'props', axes: ['power', 'color'] } },
  } } as SchemaBody;
  const S = schemaId(schema);
  const [a, b, ix] = [K(0x70), K(0x71), K(0x72)];
  const rec = (k: KeyPair, seq: number, prev: SignedRecord | null, type: string, body: object) => signRecord(k, { seq, prev: prev ? recordId(prev) : null, type, schema: S, created_at: iso(T0 + seq * 1000), body: body as never });
  const pointA = rec(a, 0, null, 'demo.point', { code: 'p', geo: { lat_e6: 59_930_000, lon_e6: 30_360_000 } });
  const drill = rec(a, 1, pointA, 'demo.tool', { code: 'd1', title: 'Дрель ударная', kind: 'drill', since: '2026-01-01T00:00:00Z', options: [
    { props: { power: 600, color: 'blue' }, price: { amount: 50000, currency: 'XTS' } }, { props: { power: 900, color: 'red' }, price: { amount: 80000, currency: 'XTS' } }] });
  const pointB = rec(b, 0, null, 'demo.point', { code: 'p', geo: { lat_e6: 59_935_000, lon_e6: 30_370_000 } });
  const saw = rec(b, 1, pointB, 'demo.tool', { code: 's1', title: 'Пила дисковая', kind: 'saw', options: [{ props: { power: 1200, color: 'red' }, price: { amount: 120000, currency: 'XTS' } }] });
  const saw2 = rec(b, 2, saw, 'demo.tool', { code: 's2', title: 'Пила цепная', kind: 'saw', options: [{ props: { power: 1800, color: 'red' }, price: { amount: 80000, currency: 'XTS' } }] });
  const records = { pointA, drill, pointB, saw, saw2 };
  const ctx: Record<string, SignedRecord[]> = { [a.did]: [pointA], [b.did]: [pointB] };
  const q = (x: Partial<SearchQuery>): SearchQuery => ({ v: 0, schema: S, type: 'demo.tool', ...x });
  const queries = {
    by_kind: q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }] }),
    red_cheap_first: q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }], sort: [{ path: 'options.price', currency: 'XTS' }] }),
    text: q({ text: 'ДРЕЛЬ удар' }),
    near: q({ near: { lat_e6: 59_931_000, lon_e6: 30_361_000, radius_m: 5000 } }),
    power_range: q({ filters: [{ path: 'options.props.power', op: 'range', min: 800 }] }),
  };
  const bad = { title_eq: q({ filters: [{ path: 'title', op: 'eq', value: 'x' }] }), no_field: q({ filters: [{ path: 'nope', op: 'eq', value: 'x' }] }),
    money_no_currency: q({ filters: [{ path: 'options.price', op: 'range', min: 1 }] }), limit: q({ limit: 1000 }), too_many_sort: q({ sort: [{ by: 'distance' }, { path: 'since' }, { path: 'kind' }, { path: 'code' }] as never }) };
  const tools = [drill, saw, saw2];
  const matches = Object.fromEntries(Object.entries(queries).map(([n, qq]) => [n, Object.fromEntries(tools.map(r => {
    const m = matchRecord(schema, qq, r); const d = hitDistance(schema, qq, r, [r, ...ctx[r.author]!]);
    return [recordId(r), m ? { variants: m.variants, distance_m: d, key: hitSortKey(schema, qq, r, m.variants, d) } : null];
  }))]));
  const rowsOf = (qq: SearchQuery) => tools.flatMap(r => { const m = matchRecord(schema, qq, r); if (!m) return []; const d = hitDistance(schema, qq, r, [r, ...ctx[r.author]!]);
    return [{ id: recordId(r), author: r.author, variants: m.variants, distance_m: d, key: hitSortKey(schema, qq, r, m.variants, d) }]; }).sort((x, y) => compareHits(qq, x, y));
  const qs = queries.red_cheap_first;
  const rows = rowsOf(qs);
  const resp = (items: typeof rows, offset = 0, next: number | null = null, qq = qs) => signSearchResponse(ix, { query_hash: queryHash(qq), at: iso(T0 + 60_000), total: rows.length, offset, next_offset: next, items, authors: {} });
  const recs = [...tools, pointA, pointB];
  const vr = (r: unknown, qq = qs) => verifySearchResults({ response: r, records: recs }, { indexer: ix.did, query: qq, schema }).ok;
  const honest = resp(rows), swapped = resp([rows[1]!, rows[0]!, ...rows.slice(2)]), lifted = resp([{ ...rows[rows.length - 1]!, key: [1] }, ...rows.slice(0, -1)]);
  const q2 = { ...qs, offset: 2, limit: 2 }, q1 = { ...qs, limit: 2 };
  const p1 = signSearchResponse(ix, { query_hash: queryHash(q1), at: iso(T0 + 60_000), total: rows.length, offset: 0, next_offset: 2, items: rows.slice(0, 2), authors: {} });
  const p2 = signSearchResponse(ix, { query_hash: queryHash(q2), at: iso(T0 + 60_000), total: rows.length, offset: 2, next_offset: null, items: rows.slice(2), authors: {} });
  const p2bad = signSearchResponse(ix, { query_hash: queryHash(q2), at: iso(T0 + 60_000), total: rows.length, offset: 2, next_offset: null, items: [rows[0]!], authors: {} });
  const hidden = resp([rows[0]!, rows[2]!]);
  const missing = tools.find(r => recordId(r) === rows[1]!.id)!;
  const proof = omissionProof({ schema, query: qs }, hidden, { record: missing, context: ctx[missing.author]! });
  await save('schema.json', {
    description: 'AOX: мета-схема индексатора и проверка данных по ней. См. spec/03-indexer.md, ADR 0005',
    schema, schema_id: S, schema_errors_expected: schemaErrors(schema),
    invalid_schemas: [
      { reason: 'неизвестный тип поля', schema: { ...schema, record_types: { x: { key: 'code', fields: { code: { type: 'blob' } } } } } },
      { reason: 'ключ записи — не поле', schema: { ...schema, record_types: { x: { key: 'nope', fields: { code: { type: 'string' } } } } } },
    ].map(x => ({ ...x, expected_errors: schemaErrors(x.schema).length > 0 })),
    data: [
      { name: 'корректный инструмент', type: 'demo.tool', body: drill.body, expected_ok: validateBySchema(schema, 'demo.tool', drill.body).length === 0 },
      { name: 'нет обязательного title', type: 'demo.tool', body: { code: 'x', kind: 'drill' }, expected_ok: validateBySchema(schema, 'demo.tool', { code: 'x', kind: 'drill' }).length === 0 },
      { name: 'значение вне enum', type: 'demo.tool', body: { code: 'x', title: 't', kind: 'hammer' }, expected_ok: validateBySchema(schema, 'demo.tool', { code: 'x', title: 't', kind: 'hammer' }).length === 0 },
      { name: 'деньги без валюты', type: 'demo.tool', body: { code: 'x', title: 't', options: [{ props: {}, price: { amount: 1 } }] }, expected_ok: validateBySchema(schema, 'demo.tool', { code: 'x', title: 't', options: [{ props: {}, price: { amount: 1 } }] }).length === 0 },
    ],
  });
  await save('search.json', {
    description: 'AOX: язык запросов, сопоставление, ключ порядка, подписанный ответ индексатора, стык страниц, доказательство пропуска. См. spec/03-indexer.md, ADR 0025',
    keys: [keyRow('author_a', 0x70, a), keyRow('author_b', 0x71, b), keyRow('indexer', 0x72, ix)],
    schema, schema_id: S, records, context: ctx,
    queries,
    query_errors: Object.fromEntries(Object.entries({ ...queries, ...bad }).map(([n, qq]) => [n, { query: qq, expected_ok: queryErrors(schema, qq).length === 0 }])),
    matches,
    order: { query: qs, expected_ids: rows.map(r => r.id) },
    responses: [
      { name: 'честный ответ', query: qs, response: honest, expected_ok: vr(honest) },
      { name: 'строки переставлены', query: qs, response: swapped, expected_ok: vr(swapped) },
      { name: 'подделан ключ порядка', query: qs, response: lifted, expected_ok: vr(lifted) },
    ],
    pages: [
      { name: 'страницы подряд', query: q1, prev: p1, next: p2, expected_ok: pageOrderErrors(q1, p1, p2).length === 0 },
      { name: 'вторая страница не после первой', query: q1, prev: p1, next: p2bad, expected_ok: pageOrderErrors(q1, p1, p2bad).length === 0 },
    ],
    omission: { query: qs, response: hidden, candidate: { record: missing, context: ctx[missing.author] }, expected: proof ? { record: proof.record, before: proof.before?.id ?? null, after: proof.after?.id ?? null } : null },
  });
}

// ---------- 06: тарифы и жребий ----------
{
  const t = { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 1000000, fee: 15000 }, { upto: 10000000, fee: 80000 }] };
  const tOpen = { ...t, brackets: [...t.brackets, { upto: null, fee: 200000 }] };
  const pool = [K(0x80).did, K(0x81).did, K(0x82).did, K(0x83).did];
  const q = (fee: number, tariff: unknown = t) => ({ terms: { fee: { amount: fee, currency: 'XTS' }, tariff } });
  const num = (x: number | null) => x === Infinity ? 'Infinity' : x;
  await save('arbitration.json', {
    description: 'AOX: тариф арбитра корзинами, плата по котировке, процент страховщика, потолок, жребий арбитра. См. spec/06-arbitration.md, ADR 0024',
    tariffs: [
      { name: 'три корзины', tariff: t, expected_ok: tariffErrors(t).length === 0 },
      { name: 'с открытой последней', tariff: tOpen, expected_ok: tariffErrors(tOpen).length === 0 },
      { name: 'граница уже ×2', tariff: { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 150000, fee: 3000 }] }, expected_ok: false },
      { name: 'плата убывает', tariff: { currency: 'XTS', brackets: [{ upto: 100000, fee: 5000 }, { upto: 1000000, fee: 3000 }] }, expected_ok: false },
      { name: 'открытая не последней', tariff: { currency: 'XTS', brackets: [{ upto: null, fee: 1 }, { upto: 10, fee: 2 }] }, expected_ok: false },
      { name: 'без корзин', tariff: { currency: 'XTS', brackets: [] }, expected_ok: false },
    ],
    fees: [1, 100000, 100001, 300000, 999999, 3000000, 10000001].map(total => ({ tariff: 'три корзины', total, expected: tariffFee(t, total) }))
      .concat([{ tariff: 'с открытой последней', total: 1e12, expected: tariffFee(tOpen, 1e12) }]),
    quote_fees: [
      { name: 'плата одной из корзин', quote: q(15000), total: null, expected: num(arbiterQuoteFee(q(15000))) },
      { name: 'сумма известна, корзина сходится', quote: q(15000), total: 500000, expected: num(arbiterQuoteFee(q(15000), 500000)) },
      { name: 'плата не по корзине суммы', quote: q(15000), total: 50000, expected: num(arbiterQuoteFee(q(15000), 50000)) },
      { name: 'платы нет среди корзин', quote: q(12345), total: null, expected: num(arbiterQuoteFee(q(12345))) },
    ],
    percent: [{ tariff: { bp: 200, min: 10000, max: 200000, currency: 'XTS' }, total: 3000000, expected: percentFee({ bp: 200, min: 10000, max: 200000, currency: 'XTS' }, 3000000) },
      { tariff: { bp: 200, min: 10000, max: 200000, currency: 'XTS' }, total: 100, expected: percentFee({ bp: 200, min: 10000, max: 200000, currency: 'XTS' }, 100) }],
    caps: [{ fee: 15000, total: 1000000, cap: { bp: 300, max: 50000 }, expected: withinCap(15000, 1000000, { bp: 300, max: 50000 }) },
      { fee: 15000, total: 300000, cap: { bp: 300, max: 50000 }, expected: withinCap(15000, 300000, { bp: 300, max: 50000 }) }],
    draws: ['seed-1', 'sha256:' + 'a'.repeat(64), 'другое зерно'].map(s => ({ pool, seed: s, expected: pickArbiter(pool, s), same_for_reversed_pool: pickArbiter([...pool].reverse(), s) === pickArbiter(pool, s) })),
  });
}

// ---------- 11: аудит ----------
{
  const [court, tax, bank] = [K(0x90), K(0x91), K(0x92)];
  const members = [court.did, tax.did, bank.did];
  const secret = new Uint8Array(32).map((_, i) => i * 7 + 1);
  const shares = splitSecret(secret, 5, 3);
  const sealed = await sealForAudit({ from: 'Алиса', to: 'магазин', amount: 150_000 }, members, 2);
  const w = signWarrant(court, { to: tax.did, scope: { escrow: H(3) } as never, reason: 'проверка по делу № 1', ttlMs: 86_400_000, now: new Date(T0) });
  await save('audit.json', {
    description: 'AOX: копия для аудита (Шамир k из n в GF(256), доли под гибридным ключом), ордер. См. spec/11-audit.md, ADR 0023',
    keys: [keyRow('court', 0x90, court), keyRow('tax', 0x91, tax), keyRow('bank', 0x92, bank)],
    shamir: { secret_hex: toHex(secret), n: 5, k: 3, shares: shares.map(s => ({ x: s.x, y_hex: toHex(s.y) })),
      combine: [[0, 2, 4], [1, 3, 4], [0, 1, 2]].map(ix => ({ use: ix, expected_hex: toHex(combineShares(ix.map(i => shares[i]!))) })),
      too_few: { use: [0, 1], expected_equal_secret: toHex(combineShares([shares[0]!, shares[1]!])) === toHex(secret) } },
    sealed: { members, k: 2, copy: sealed, expected_value: { from: 'Алиса', to: 'магазин', amount: 150_000 },
      checks: ['любые 2 органа своими ключами открывают доли и собирают значение', 'один орган — нет', 'порядок members — часть копии: другой порядок отклоняется'] },
    warrant: { warrant: w, verify_at: iso(T0 + 3_600_000), expected_ok: true, expired_at: iso(T0 + 2 * 86_400_000), tampered: { ...w, reason: 'другое основание' } },
  });
}

// ---------- 07: справка о закрытии и репутация ----------
{
  const vals = [K(0xa0), K(0xa1), K(0xa2), K(0xa3)];
  const chain = K(0xa4).did;
  const trusted = [{ chain, validators: vals.map(v => v.did) }];
  const [buyerR, sellerR] = [K(0xa5), K(0xa6)];
  let n = 0, seq = 0, prev: SignedRecord | null = null;
  const deal = (extra: Partial<ChainClosure> = {}, signers = 3) => {
    n++; const keys = { buyer: K(0xb0 + n * 2), seller: K(0xb1 + n * 2) };
    const closure: ChainClosure = { v: 1, chain, agreement: H(500 + n), keys: { buyer: keys.buyer.did, seller: keys.seller.did }, refunded: false, disputed: false, ruled: false, settled_by_agreement: false, forfeit: [], closed_at: T0, ...extra };
    const link = signQuote(sellerR, { to: buyerR.did, profile: 'demo/v0', request: null, terms: { deal_key: keys.seller.did }, ttlMs: 3_600_000, now: new Date(T0) });
    return { cert: { closure, sigs: vals.slice(0, signers).map(v => signChainClosure(v, closure)) }, keys, link };
  };
  const review = (d: ReturnType<typeof deal>, rating: number) => {
    const sig = toB64u(signBytes(d.keys.buyer, concat(utf8(REVIEW_AUTHOR_DOMAIN), canonicalBytes({ agreement: d.cert.closure.agreement, author: buyerR.did, subject: sellerR.did, role: 'seller' }))));
    const r: SignedRecord = signRecord(buyerR, { seq: seq++, prev: prev ? recordId(prev) : null, type: RT_REVIEW, created_at: iso(T0 + seq * 1000),
      body: { subject: sellerR.did, role: 'seller', agreement: d.cert.closure.agreement, rating, text: 'отзыв', closure: d.cert, link: d.link, author_proof: { role: 'buyer', sig } } as never });
    prev = r; return r;
  };
  const d1 = deal(), d2 = deal(), d3 = deal({}, 2), d4 = deal({ refunded: true });
  const reviews = { good: review(d1, 5), ok: review(d2, 3), weak_cert: review(d3, 1), refunded: review(d4, 1) };
  const rep = computeReputation(sellerR.did, Object.values(reviews), { trustedChains: trusted });
  await save('reputation.json', {
    description: 'AOX: справка сети о закрытии сделки (больше 2/3 валидаторов), отзыв со справкой, репутация. См. spec/07-reputation.md',
    keys: [...vals.map((v, i) => keyRow(`validator_${i}`, 0xa0 + i, v)), keyRow('buyer', 0xa5, buyerR), keyRow('seller', 0xa6, sellerR)],
    trusted_chains: trusted,
    certs: [{ name: '3 из 4 валидаторов', cert: d1.cert, expected_ok: true }, { name: '2 из 4 — мало', cert: d3.cert, expected_ok: false }],
    reviews, subject: sellerR.did,
    expected_reputation: rep,
  });
}
// ---------- 02: закрытые записи в выдаче журнала ----------
{
  const owner = K(0xc0), friend = K(0xc1), stranger = K(0xc2);
  const { Log, MemoryLogStorage, handleLogGet, createEnvelope } = await import('../src/index.ts');
  const log = await Log.open(owner, new MemoryLogStorage());
  await log.append({ type: 'example.note', created_at: iso(T0), body: { text: 'для всех' } });
  await log.append({ type: 'example.note', created_at: iso(T0 + 1000), body: { text: 'только другу' }, visibility: { to: [friend.did] } });
  await log.append({ type: 'example.note', created_at: iso(T0 + 2000), body: { text: 'для себя' }, visibility: 'private' });
  await log.append({ type: 'example.note', created_at: iso(T0 + 3000), body: { text: 'снова для всех' } });
  const view = async (who: KeyPair) => ((await handleLogGet(owner, log, createEnvelope(who, { to: owner.did, type: 'aox.log.get', body: { from_seq: 0 } }))).body as unknown as { records: unknown[] }).records;
  const sView = await view(stranger), fView = await view(friend);
  const head = await log.head();
  await save('logs-redacted.json', {
    description: 'AOX: закрытые записи в выдаче журнала — заглушка { v, redacted, author, seq, prev, id } на месте записи, не адресованной читателю. См. spec/02-records-and-journal.md §Закрытые записи, ADR 0029',
    keys: [keyRow('owner', 0xc0, owner), keyRow('friend', 0xc1, friend), keyRow('stranger', 0xc2, stranger)],
    views: [
      { reader: 'stranger', records: sView, expected_redacted: [false, true, true, false], expected_head: head },
      { reader: 'friend', records: fView, expected_redacted: [false, false, true, false], expected_head: head },
    ],
    invalid: [
      { reason: 'подменён id заглушки — следующая запись подписала другой prev', records: [sView[0], { ...(sView[1] as object), id: H(1) }, ...sView.slice(2)] },
      { reason: 'заглушка не на своём месте', records: [sView[0], { ...(sView[1] as object), seq: 7 }, ...sView.slice(2)] },
      { reason: 'лишнее поле в заглушке (содержимое)', records: [sView[0], { ...(sView[1] as object), body: { text: '?' } }, ...sView.slice(2)] },
    ],
  });
}
console.log('готово');
