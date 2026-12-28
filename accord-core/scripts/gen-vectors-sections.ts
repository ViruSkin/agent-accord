// Test vectors by section of the specification: 01 (key rotation), 03 (schemas, search), 04 (agreements),
// 05 (facts, plan, meeting), 06 (arbiter tariffs), 07 (reputation), 09 (documents, entry), 11 (audit).
// Writes new files into accord-protocol/test-vectors/v0/ next to the earlier ones (does not touch them).
// Run: bun run gen-vectors:sections
import { sha256 } from '@noble/hashes/sha2.js';
import {
  keyPairFromSeed, fromHex, toHex, toB64u, fromB64u, utf8, concat, canonicalBytes, signBytes, rotateKeys, nextCommitment,
  hashId, signQuote, createOffer, acceptOffer, offerId, offerSigningBytes, verifyAgreement,
  signFact, factSigningBytes, planErrors, evalCond, payoutAmount, signMeeting, meetingErrors, meetingHint, entryHint,
  requestMeeting, answerMeeting, requestEntry, answerEntry, proximityPair,
  draftDocument, signDocument, documentDigest, useTag, holdingTag, signHolderProof, holderProofErrors,
  signRecord, recordId, schemaId, schemaErrors, validateBySchema, queryErrors, matchRecord, hitDistance, hitSortKey, compareHits,
  signSearchResponse, queryHash, verifySearchResults, nextPageQuery, seamErrors, omissionProof,
  tariffErrors, tariffFee, arbiterQuoteFee, buildSeat, percentFee, withinCap,
  splitSecret, combineShares, sealForAudit, signWarrant,
  signChainClosure, computeReputation, RT_REVIEW, REVIEW_AUTHOR_DOMAIN,
  type EscrowPlan, type ReceivedFact, type Cond, type SchemaBody, type SearchQuery, type SignedRecord, type ProximityLink, type HashId, type Did, type KeyPair, type ChainClosure, type Json,
} from '../src/index.ts';

const out = new URL('../../accord-protocol/test-vectors/v0/', import.meta.url);
const save = async (name: string, v: unknown) => { await Bun.write(new URL(name, out), JSON.stringify(v, null, 2) + '\n'); console.log('written:', new URL(name, out).pathname); };
// keys come from a seed: each has seed_hex so that another implementation derives the same dids
const seed = (n: number) => fromHex(n.toString(16).padStart(2, '0').repeat(32));
const K = (n: number, opts: { next?: Uint8Array } = {}) => keyPairFromSeed(seed(n), opts);
const keyRow = (name: string, n: number, k: KeyPair) => ({ name, seed_hex: toHex(seed(n)), did: k.did });
const T0 = Date.parse('2026-11-28T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const H = (n: number) => ('sha256:' + String(n).padStart(64, '0')) as HashId;

// ---------- 01: key rotation ----------
{
  const next = seed(0x21);
  const k = K(0x20, { next });
  const msg = utf8('accord: signature example');
  const before = toB64u(signBytes(k, msg));
  const did = k.did, inception = k.keyset;
  const rotation = rotateKeys(k, next, { now: new Date(T0) });
  const after = toB64u(signBytes(k, msg));
  await save('identity.json', {
    description: 'Accord: key rotation to the announced set. See spec/01-identity.md §Key rotation, ADR 0022, ADR 0115',
    keys: [{ name: 'org', seed_hex: toHex(seed(0x20)), next_seed_hex: toHex(next), did, inception_keyset: inception, next_commitment: nextCommitment(next) }],
    message_hex: toHex(msg),
    signature_before: before, before_at: iso(T0 - 3_600_000),
    rotation,
    keyset_after: k.keyset,
    signature_after: after,
    checks: [
      'the did does not change: did(inception_keyset) = did; the checker knows inception_keyset',
      'rotation passes verification: the one-time hash signature (LM-OTS, RFC 8554) opens the public key committed to in next of the previous set',
      'signature_after is verified by the did without knowing about the rotation (the rotation history is in the signature, AXS3)',
      'signature_before is not valid live once the rotation is known; it is valid for a moment before the rotation (before_at)',
    ],
    invalid: [
      { reason: 'the new key set is substituted', rotation: { ...rotation, keys: hashId(inception as unknown as Json) } },
      { reason: 'the rotation number is substituted', rotation: { ...rotation, n: 2 } },
      { reason: 'the declaration of a leak is substituted', rotation: { ...rotation, leaked: true } },
    ],
  });
}

// ---------- 04: quote, offer, acceptance ----------
const buyer = K(0x30), seller = K(0x31), carrier = K(0x32), stranger = K(0x33);
const quote = signQuote(seller, { to: buyer.did, profile: 'demo/v0', request: { item: 'chair' }, terms: { price: 5000 }, ttlMs: 3_600_000, now: new Date(T0) });
const offer = createOffer(buyer, { profile: 'demo/v0', roles: { buyer: buyer.did, seller: seller.did, carrier: carrier.did }, terms: { total: 5600 }, quotes: [quote], ttlMs: 3_600_000, now: new Date(T0 + 60_000) });
const accS = acceptOffer(seller, offer, new Date(T0 + 120_000)), accC = acceptOffer(carrier, offer, new Date(T0 + 180_000));
const agreementId = offerId(offer);
{
  const vs = (a: unknown) => { const r = verifyAgreement(a); return r.ok ? { ok: true, id: r.id, complete: r.complete, missing: r.missing } : { ok: false }; };
  await save('agreements.json', {
    description: 'Accord: quote, offer, acceptances, agreement. See spec/04-negotiation.md',
    keys: [keyRow('buyer', 0x30, buyer), keyRow('seller', 0x31, seller), keyRow('carrier', 0x32, carrier), keyRow('stranger', 0x33, stranger)],
    quote, offer, offer_signing_input_hex: toHex(offerSigningBytes(offer)), offer_id: agreementId,
    acceptances: { seller: accS, carrier: accC },
    agreements: [
      { name: 'all have accepted', agreement: { offer, acceptances: [accS, accC] }, expected: vs({ offer, acceptances: [accS, accC] }) },
      { name: 'the carrier is missing', agreement: { offer, acceptances: [accS] }, expected: vs({ offer, acceptances: [accS] }) },
      { name: 'terms changed after signing', agreement: { offer: { ...offer, terms: { total: 1 } }, acceptances: [accS, accC] }, expected: { ok: false } },
      { name: 'acceptance from an outsider', agreement: { offer, acceptances: [accS, { ...accC, party: stranger.did }] }, expected: { ok: false } },
      { name: 'acceptance of another offer', agreement: { offer, acceptances: [accS, { ...accC, offer: H(1) }] }, expected: { ok: false } },
    ],
  });
}

// ---------- 05: facts, plan, conditions ----------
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
    { name: 'got it — at once', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('got', 3 * HR)], now: T0 + 3 * HR },
    { name: 'brought, a day has not passed', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('brought', 2 * HR)], now: T0 + 20 * HR },
    { name: 'brought, a day has passed without a complaint', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('brought', 2 * HR)], now: T0 + 27 * HR },
    { name: 'brought, a day has passed, but there is a complaint', cond: plan.payouts[0]!.release, facts: [rf('made', HR), rf('brought', 2 * HR), rf('complaint', 3 * HR)], now: T0 + 27 * HR },
    { name: 'refund deadline: not made', cond: plan.refund_all!, facts: [], now: T0 + 49 * HR },
    { name: 'refund deadline: made', cond: plan.refund_all!, facts: [rf('made', HR)], now: T0 + 49 * HR },
    { name: 'before the refund deadline', cond: plan.refund_all!, facts: [], now: T0 + 47 * HR },
  ];
  const funded_at = T0;
  // meeting proof (ADR 0012, 0026)
  const escrow = H(77), challenge = toB64u(new Uint8Array(16).fill(7));
  const tokNear = signMeeting(client, { role: 'client', escrow, challenge, peer: courier.did, about: H(5), now: T0 });
  const tokPlain = signMeeting(client, { role: 'client', escrow, now: T0 });
  const me = (t: unknown, x: Record<string, unknown>) => meetingErrors(t, { key: client.did, escrow, now: T0 + 1000, ...x } as never).length === 0;
  const meetingCases = [
    { name: 'for the challenge, for the courier, for the act', token: tokNear, check: { key: client.did, escrow, now: T0 + 1000, about: H(5), peer: courier.did, challenge }, expected_ok: me(tokNear, { about: H(5), peer: courier.did, challenge }) },
    { name: 'the same token for another party', token: tokNear, check: { key: client.did, escrow, now: T0 + 1000, about: H(5), peer: maker.did, challenge }, expected_ok: me(tokNear, { about: H(5), peer: maker.did, challenge }) },
    { name: 'another act', token: tokNear, check: { key: client.did, escrow, now: T0 + 1000, about: H(6), peer: courier.did, challenge }, expected_ok: me(tokNear, { about: H(6), peer: courier.did, challenge }) },
    { name: 'out of date', token: tokPlain, check: { key: client.did, escrow, now: T0 + 6 * 60_000 }, expected_ok: me(tokPlain, { now: T0 + 6 * 60_000 }) },
    { name: 'signed with the wrong key', token: tokPlain, check: { key: maker.did, escrow, now: T0 + 1000 }, expected_ok: meetingErrors(tokPlain, { key: maker.did, escrow, now: T0 + 1000 }).length === 0 },
  ];
  const fact0 = (name: string, f: unknown) => ({ name, fact: f });
  const nearCond: Cond = { cosigned: { fact: 'delivered', by: 'courier', with: 'client', near: true } };
  const plainCond: Cond = { cosigned: { fact: 'delivered', by: 'courier', with: 'client' } };
  const delivered = (tok: unknown) => signFact(courier, { agreement: id, role: 'courier', event: 'delivered', data: { cosign: tok } as never, now: new Date(T0 + HR) });
  const dNear = delivered(tokNear), dPlain = delivered(tokPlain);
  const cosignCases = [nearCond, plainCond].flatMap(c => [['near', dNear], ['plain', dPlain]].map(([n, f]) =>
    ({ name: `${'near' in (c as { cosigned: object }).cosigned ? 'near: true' : 'without near'}, token ${n}`, cond: c, fact: f, expected: evalCond(c, [{ fact: f as never, received_at: T0 + HR }], T0, T0 + HR) })));
  await save('fulfillment.json', {
    description: 'Accord: fulfillment facts, payment plan, conditions, meeting proof. See spec/05-fulfillment-and-settlement.md',
    keys: [keyRow('client', 0x40, client), keyRow('maker', 0x41, maker), keyRow('courier', 0x42, courier)],
    offer: o, agreement_id: id, plan, plan_errors_expected: planErrors(plan, o),
    invalid_plans: [
      { reason: 'payout to a role outside the agreement', plan: { ...plan, payouts: [{ ...plan.payouts[0]!, to: 'nobody' }] }, expected_errors: planErrors({ ...plan, payouts: [{ ...plan.payouts[0]!, to: 'nobody' }] }, o).length > 0 },
      { reason: 'condition on a fact of a role outside the agreement', plan: { ...plan, payouts: [{ ...plan.payouts[1]!, release: { fact: 'got', by: 'ghost' } }] }, expected_errors: planErrors({ ...plan, payouts: [{ ...plan.payouts[1]!, release: { fact: 'got', by: 'ghost' } }] }, o).length > 0 },
    ],
    facts, fact_signing_input_hex: { made: toHex(factSigningBytes(facts.made)) },
    invalid_facts: [
      fact0('the role is signed with the key of someone else', signFact(courier, { agreement: id, role: 'maker', event: 'made', data: { amount: 1 }, now: new Date(T0) })),
      fact0('data changed after signing', { ...facts.made, data: { amount: 999 } }),
      fact0('a fact about another agreement', signFact(maker, { agreement: H(2), role: 'maker', event: 'made', data: null, now: new Date(T0) })),
    ],
    funded_at,
    conditions: cases.map(c => ({ ...c, funded_at, expected: evalCond(c.cond, resolve(c.facts), funded_at, c.now) })),
    payout_amounts: [
      { name: 'amount from a fact', payout: 0, facts: [rf('made', HR)], expected: payoutAmount(plan.payouts[0]!, resolve([rf('made', HR)])) },
      { name: 'amount from a fact above the cap — the cap', payout: 0, facts: [rf('made_over', HR)], expected: payoutAmount(plan.payouts[0]!, resolve([rf('made_over', HR)])) },
      { name: 'no amount — the cap', payout: 1, facts: [], expected: payoutAmount(plan.payouts[1]!, []) },
    ],
    meeting: { escrow, challenge, tokens: { near: tokNear, plain: tokPlain }, cases: meetingCases, cosigned: cosignCases },
  });
}

// ---------- 05 and 09: near channel — derivations and recorded sessions ----------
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
  if (!mt || mr.token.sig !== mt.sig) throw new Error('the meeting was not recorded');
  const venue = K(0x52), holder = K(0x53), tag = H(99);
  const e = record();
  const [er, ep] = await Promise.all([
    requestEntry(e.a, { key: venue, tags: [H(98), tag], holderOf: () => holder.did, now: () => T }),
    answerEntry(e.b, { tickets: [{ tag, issuer: venue.did, key: holder }], confirm: () => tag, now: () => T }),
  ]);
  if (!ep || er.proof.sig !== ep.sig) throw new Error('the entry was not recorded');
  const ch = (frames: { frame: unknown }[], t: string) => (frames.find(f => (f.frame as { t: string }).t === t)!.frame as { challenge: string }).challenge;
  const mch = ch(m.frames, 'hello'), ech = ch(e.frames, 'entry');
  const kdf = (dom: string, x: string, c: string) => toHex(sha256(concat(utf8(dom), utf8(x), utf8('\n'), fromB64u(c))));
  await save('proximity.json', {
    description: 'Accord: near channel (BLE, NFC) — meeting (spec 05 §Meeting over the near channel, ADR 0026) and entry by a document (spec 09 §Holder documents, ADR 0027). The sessions are recorded: verify the frames, do not reproduce them (the challenge and the IV are random).',
    derivations: {
      meeting: { escrow, challenge: mch, hint: meetingHint(escrow, mch), link_key_hex: kdf('accord/meet-key/v1\n', escrow, mch) },
      entry: { tag, challenge: ech, hint: entryHint(tag, ech), link_key_hex: kdf('accord/entry-key/v1\n', tag, ech) },
      pong_mac: 'first 16 bytes of SHA-256("accord/meet-pong/v1\\n" ‖ K ‖ n), base64url — for each ping/pong pair in the recording',
      box: 'base64url(IV of 12 bytes ‖ AES-256-GCM(K, AAD "accord/meet/v1", JSON))',
    },
    meeting_session: { verify_at: T, keys: [keyRow('carrier', 0x50, courier), keyRow('buyer', 0x51, buyerK)], escrow, role: 'carrier', with: 'buyer', about, frames: m.frames, token: mr.token,
      checks: ['hello.hint = derivations.meeting.hint', 'hello.box is decrypted with K, inside is the signature of carrier over "accord/meet-hello/v1\\n" ‖ JCS({escrow, role, with, challenge, at, about})',
        'each pong.mac matches the preceding ping.n', 'token.box is decrypted with K and equals token; token passes verification (spec 05) with peer = carrier, challenge, about'] },
    entry_session: { verify_at: T, keys: [keyRow('venue', 0x52, venue), keyRow('holder', 0x53, holder)], tags: [H(98), tag], holder: holder.did, frames: e.frames, proof: er.proof,
      checks: ['entry.sig is the signature of venue over "accord/entry-hello/v1\\n" ‖ JCS({venue, challenge, at})', 'present.hint = derivations.entry.hint',
        'the pong.mac values match (the key is derivations.entry.link_key_hex)', 'proof.box is decrypted with K and equals proof; the holder proof passes verification with for = venue and this challenge'] },
  });
}

// ---------- 09: documents and holder proof ----------
{
  const [doctor, clinic, holder, other] = [K(0x60), K(0x61), K(0x62), K(0x63)];
  const { document, disclosures } = draftDocument({ type: 'demo.permit', holder: holder.did, fields: { name: 'Example', level: 2 }, ttlMs: 365 * 86_400_000, uses: { count: 2, interval_ms: 0 }, transfers: 1, now: new Date(T0) });
  const signed = signDocument(clinic, signDocument(doctor, document));
  const tag = holdingTag(signed);
  const p1 = signHolderProof(holder, tag, new Date(T0 + 1000), clinic.did, 'Y2hhbGxlbmdlLTE');
  const p2 = signHolderProof(holder, tag, new Date(T0 + 1000), clinic.did);
  const hp = (p: unknown, o: Record<string, unknown>) => holderProofErrors(p, { tag, holder: holder.did, now: new Date(T0 + 2000), ...o } as never).length === 0;
  await save('documents.json', {
    description: 'Accord: holder documents, use and possession marks, holder proof. See spec/09-verification.md, ADR 0014, 0016, 0027',
    keys: [keyRow('doctor', 0x60, doctor), keyRow('clinic', 0x61, clinic), keyRow('holder', 0x62, holder), keyRow('other', 0x63, other)],
    verify_at: iso(T0 + 2000),
    document: signed, disclosures,
    expected: { digest: documentDigest(signed), use_tags: [useTag(signed, 0), useTag(signed, 1)], holding_tag: tag, signers: [doctor.did, clinic.did] },
    invalid_documents: [
      { reason: 'signatures in another order', document: { ...signed, sigs: [signed.sigs[1], signed.sigs[0]] } },
      { reason: 'the kind changed after signing', document: { ...signed, type: 'demo.other' } },
      { reason: 'no signatures', document },
    ],
    holder_proofs: [
      { name: 'for the challenge, for the clinic', proof: p1, check: { tag, holder: holder.did, requester: clinic.did, challenge: 'Y2hhbGxlbmdlLTE', now: iso(T0 + 2000) }, expected_ok: hp(p1, { requester: clinic.did, challenge: 'Y2hhbGxlbmdlLTE' }) },
      { name: 'the same code for another challenge', proof: p1, check: { tag, holder: holder.did, requester: clinic.did, challenge: 'b3RoZXI', now: iso(T0 + 2000) }, expected_ok: hp(p1, { requester: clinic.did, challenge: 'b3RoZXI' }) },
      { name: 'not issued to this checker', proof: p1, check: { tag, holder: holder.did, requester: other.did, now: iso(T0 + 2000) }, expected_ok: hp(p1, { requester: other.did }) },
      { name: 'held by someone else', proof: p2, check: { tag, holder: other.did, requester: clinic.did, now: iso(T0 + 2000) }, expected_ok: holderProofErrors(p2, { tag, holder: other.did, requester: clinic.did, now: new Date(T0 + 2000) }).length === 0 },
      { name: 'out of date', proof: p2, check: { tag, holder: holder.did, requester: clinic.did, now: iso(T0 + 10 * 60_000) }, expected_ok: holderProofErrors(p2, { tag, holder: holder.did, requester: clinic.did, now: new Date(T0 + 10 * 60_000) }).length === 0 },
    ],
  });
}

// ---------- 03: schema and search ----------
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
  const drill = rec(a, 1, pointA, 'demo.tool', { code: 'd1', title: 'Impact drill Ünal', kind: 'drill', since: '2026-01-01T00:00:00Z', options: [
    { props: { power: 600, color: 'blue' }, price: { amount: 50000, currency: 'XTS' } }, { props: { power: 900, color: 'red' }, price: { amount: 80000, currency: 'XTS' } }] });
  const pointB = rec(b, 0, null, 'demo.point', { code: 'p', geo: { lat_e6: 59_935_000, lon_e6: 30_370_000 } });
  const saw = rec(b, 1, pointB, 'demo.tool', { code: 's1', title: 'Circular saw', kind: 'saw', options: [{ props: { power: 1200, color: 'red' }, price: { amount: 120000, currency: 'XTS' } }] });
  const saw2 = rec(b, 2, saw, 'demo.tool', { code: 's2', title: 'Chain saw', kind: 'saw', options: [{ props: { power: 1800, color: 'red' }, price: { amount: 80000, currency: 'XTS' } }] });
  const records = { pointA, drill, pointB, saw, saw2 };
  const ctx: Record<string, SignedRecord[]> = { [a.did]: [pointA], [b.did]: [pointB] };
  const q = (x: Partial<SearchQuery>): SearchQuery => ({ v: 0, schema: S, type: 'demo.tool', ...x });
  const queries = {
    by_kind: q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }] }),
    red_cheap_first: q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }], sort: [{ path: 'options.price', currency: 'XTS' }] }),
    text: q({ text: 'ÜNAL imp' }),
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
  const resp = (items: typeof rows, more = false, qq = qs) => signSearchResponse(ix, { query_hash: queryHash(qq), at: iso(T0 + 60_000), total: rows.length, more, items, authors: {} });
  const recs = [...tools, pointA, pointB];
  const vr = (r: unknown, qq = qs) => verifySearchResults({ response: r, records: recs }, { indexer: ix.did, query: qq, schema }).ok;
  const honest = resp(rows), swapped = resp([rows[1]!, rows[0]!, ...rows.slice(2)]), lifted = resp([{ ...rows[rows.length - 1]!, key: [1] }, ...rows.slice(0, -1)]);
  const q1 = { ...qs, limit: 2 };
  const p1 = resp(rows.slice(0, 2), true, q1);
  const q2 = nextPageQuery(q1, p1)!;
  const p2 = resp(rows.slice(2), false, q2);
  const p2bad = resp([rows[0]!], false, q2);
  const q2forged = { ...q2, after: { ...q2.after!, id: rows[0]!.id } };
  const hidden = resp([rows[0]!, rows[2]!]);
  const missing = tools.find(r => recordId(r) === rows[1]!.id)!;
  const proof = omissionProof({ schema, query: qs }, hidden, { record: missing, context: ctx[missing.author]! });
  await save('schema.json', {
    description: 'Accord: the meta-schema of an indexer and checking data against it. See spec/03-indexer.md, ADR 0005',
    schema, schema_id: S, schema_errors_expected: schemaErrors(schema),
    invalid_schemas: [
      { reason: 'unknown field type', schema: { ...schema, record_types: { x: { key: 'code', fields: { code: { type: 'blob' } } } } } },
      { reason: 'the record key is not a field', schema: { ...schema, record_types: { x: { key: 'nope', fields: { code: { type: 'string' } } } } } },
    ].map(x => ({ ...x, expected_errors: schemaErrors(x.schema).length > 0 })),
    data: [
      { name: 'a valid tool', type: 'demo.tool', body: drill.body, expected_ok: validateBySchema(schema, 'demo.tool', drill.body).length === 0 },
      { name: 'the required title is missing', type: 'demo.tool', body: { code: 'x', kind: 'drill' }, expected_ok: validateBySchema(schema, 'demo.tool', { code: 'x', kind: 'drill' }).length === 0 },
      { name: 'a value outside the enum', type: 'demo.tool', body: { code: 'x', title: 't', kind: 'hammer' }, expected_ok: validateBySchema(schema, 'demo.tool', { code: 'x', title: 't', kind: 'hammer' }).length === 0 },
      { name: 'money without a currency', type: 'demo.tool', body: { code: 'x', title: 't', options: [{ props: {}, price: { amount: 1 } }] }, expected_ok: validateBySchema(schema, 'demo.tool', { code: 'x', title: 't', options: [{ props: {}, price: { amount: 1 } }] }).length === 0 },
    ],
  });
  await save('search.json', {
    description: 'Accord: query language, matching, sort key, signed response of an indexer, page boundary, omission proof. See spec/03-indexer.md, ADR 0025',
    keys: [keyRow('author_a', 0x70, a), keyRow('author_b', 0x71, b), keyRow('indexer', 0x72, ix)],
    schema, schema_id: S, records, context: ctx,
    queries,
    query_errors: Object.fromEntries(Object.entries({ ...queries, ...bad }).map(([n, qq]) => [n, { query: qq, expected_ok: queryErrors(schema, qq).length === 0 }])),
    matches,
    order: { query: qs, expected_ids: rows.map(r => r.id) },
    responses: [
      { name: 'honest response', query: qs, response: honest, expected_ok: vr(honest) },
      { name: 'rows swapped', query: qs, response: swapped, expected_ok: vr(swapped) },
      { name: 'sort key forged', query: qs, response: lifted, expected_ok: vr(lifted) },
    ],
    pages: [
      { name: 'pages by the cursor', query: q1, prev: p1, next_query: q2, next: p2, expected_ok: seamErrors(q1, p1, q2, p2).length === 0 },
      { name: 'the second page is not after the cursor', query: q1, prev: p1, next_query: q2, next: p2bad, expected_ok: seamErrors(q1, p1, q2, p2bad).length === 0 },
      { name: 'the cursor is not the last row of the previous page', query: q1, prev: p1, next_query: q2forged, next: p2, expected_ok: seamErrors(q1, p1, q2forged, p2).length === 0 },
    ],
    omission: { query: qs, response: hidden, candidate: { record: missing, context: ctx[missing.author] }, expected: proof ? { record: proof.record, before: proof.before?.id ?? null, after: proof.after?.id ?? null } : null },
  });
}

// ---------- 06: tariffs and drawing by lot ----------
{
  const t = { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 1000000, fee: 15000 }, { upto: 10000000, fee: 80000 }] };
  const tOpen = { ...t, brackets: [...t.brackets, { upto: null, fee: 200000 }] };
  const arbiterQuotes = [2000, 15000, 15000].map((fee, i) => signQuote(K(0x80 + i), { to: K(0x83).did, id: toB64u(new Uint8Array(16).fill(i + 1)), profile: 'arbiter/v0', request: {}, now: new Date('2026-12-28T00:00:00Z'), ttlMs: 600_000,
    terms: { fee: { amount: fee, currency: 'XTS' }, tariff: t, deal_key: K(0x84 + i).did } as unknown as Json }));
  const q = (fee: number, tariff: unknown = t) => ({ terms: { fee: { amount: fee, currency: 'XTS' }, tariff } });
  const num = (x: number | null) => x === Infinity ? 'Infinity' : x;
  await save('arbitration.json', {
    description: 'Accord: arbiter tariff in brackets, fee by quote, insurer percentage, cap, the arbiter\'s seat. See spec/06-arbitration.md, ADR 0024, 0122',
    tariffs: [
      { name: 'three brackets', tariff: t, expected_ok: tariffErrors(t).length === 0 },
      { name: 'with an open last one', tariff: tOpen, expected_ok: tariffErrors(tOpen).length === 0 },
      { name: 'a bracket narrower than ×2', tariff: { currency: 'XTS', brackets: [{ upto: 100000, fee: 2000 }, { upto: 150000, fee: 3000 }] }, expected_ok: false },
      { name: 'the fee decreases', tariff: { currency: 'XTS', brackets: [{ upto: 100000, fee: 5000 }, { upto: 1000000, fee: 3000 }] }, expected_ok: false },
      { name: 'the open one is not the last', tariff: { currency: 'XTS', brackets: [{ upto: null, fee: 1 }, { upto: 10, fee: 2 }] }, expected_ok: false },
      { name: 'no brackets', tariff: { currency: 'XTS', brackets: [] }, expected_ok: false },
    ],
    fees: [1, 100000, 100001, 300000, 999999, 3000000, 10000001].map(total => ({ tariff: 'three brackets', total, expected: tariffFee(t, total) }))
      .concat([{ tariff: 'with an open last one', total: 1e12, expected: tariffFee(tOpen, 1e12) }]),
    quote_fees: [
      { name: 'the fee of one of the brackets', quote: q(15000), total: null, expected: num(arbiterQuoteFee(q(15000))) },
      { name: 'the amount is known, the bracket matches', quote: q(15000), total: 500000, expected: num(arbiterQuoteFee(q(15000), 500000)) },
      { name: 'the fee is not from the bracket of the amount', quote: q(15000), total: 50000, expected: num(arbiterQuoteFee(q(15000), 50000)) },
      { name: 'the fee is not among the brackets', quote: q(12345), total: null, expected: num(arbiterQuoteFee(q(12345))) },
    ],
    percent: [{ tariff: { bp: 200, min: 10000, max: 200000, currency: 'XTS' }, total: 3000000, expected: percentFee({ bp: 200, min: 10000, max: 200000, currency: 'XTS' }, 3000000) },
      { tariff: { bp: 200, min: 10000, max: 200000, currency: 'XTS' }, total: 100, expected: percentFee({ bp: 200, min: 10000, max: 200000, currency: 'XTS' }, 100) }],
    caps: [{ fee: 15000, total: 1000000, cap: { bp: 300, max: 50000 }, expected: withinCap(15000, 1000000, { bp: 300, max: 50000 }) },
      { fee: 15000, total: 300000, cap: { bp: 300, max: 50000 }, expected: withinCap(15000, 300000, { bp: 300, max: 50000 }) }],
    // the arbiter's seat (ADR 0122): the secret, the did and the lot from the quotes of the eligible arbiters, in any order
    seats: [[0, 1, 2], [1]].map(ix => { const quotes = ix.map(i => arbiterQuotes[i]!), s = buildSeat([...quotes].reverse(), k => k.did); return { quotes, secret_hex: toHex(s.keys.secretKey), did: s.did, fee: s.fee, draw: s.draw }; }),
  });
}

// ---------- 11: audit ----------
{
  const [court, tax, bank] = [K(0x90), K(0x91), K(0x92)];
  const members = [court.did, tax.did, bank.did];
  const secret = new Uint8Array(32).map((_, i) => i * 7 + 1);
  const shares = splitSecret(secret, 5, 3);
  const sealed = await sealForAudit({ from: 'Alice', to: 'shop', amount: 150_000 }, members, 2, H(4));
  const w = signWarrant(court, { to: tax.did, scope: { escrow: H(3) } as never, reason: 'check in case no. 1', ttlMs: 86_400_000, now: new Date(T0) });
  await save('audit.json', {
    description: 'Accord: audit copy (Shamir k of n in GF(256), shares under a hybrid key), warrant. See spec/11-audit.md, ADR 0023',
    keys: [keyRow('court', 0x90, court), keyRow('tax', 0x91, tax), keyRow('bank', 0x92, bank)],
    shamir: { secret_hex: toHex(secret), n: 5, k: 3, shares: shares.map(s => ({ x: s.x, y_hex: toHex(s.y) })),
      combine: [[0, 2, 4], [1, 3, 4], [0, 1, 2]].map(ix => ({ use: ix, expected_hex: toHex(combineShares(ix.map(i => shares[i]!))) })),
      too_few: { use: [0, 1], expected_equal_secret: toHex(combineShares([shares[0]!, shares[1]!])) === toHex(secret) } },
    sealed: { members, k: 2, context: H(4), copy: sealed, expected_value: { from: 'Alice', to: 'shop', amount: 150_000 },
      checks: ['any 2 auditors open their shares with their own keys and assemble the value', 'one auditor cannot', 'the context (the transaction) is in the encryption: a copy moved to another one does not open', 'the order of members is part of the copy: another order is rejected'] },
    warrant: { warrant: w, verify_at: iso(T0 + 3_600_000), expected_ok: true, expired_at: iso(T0 + 2 * 86_400_000), tampered: { ...w, reason: 'another reason' } },
  });
}

// ---------- 07: closure certificate and reputation ----------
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
      body: { subject: sellerR.did, role: 'seller', agreement: d.cert.closure.agreement, rating, text: 'review', closure: d.cert, link: d.link, author_proof: { role: 'buyer', sig } } as never });
    prev = r; return r;
  };
  const d1 = deal(), d2 = deal(), d3 = deal({}, 2), d4 = deal({ refunded: true });
  const reviews = { good: review(d1, 5), ok: review(d2, 3), weak_cert: review(d3, 1), refunded: review(d4, 1) };
  const rep = computeReputation(sellerR.did, Object.values(reviews), { trustedChains: trusted });
  await save('reputation.json', {
    description: 'Accord: the network certificate of a deal closure (more than 2/3 of validators), a review with the certificate, reputation. See spec/07-reputation.md',
    keys: [...vals.map((v, i) => keyRow(`validator_${i}`, 0xa0 + i, v)), keyRow('buyer', 0xa5, buyerR), keyRow('seller', 0xa6, sellerR)],
    trusted_chains: trusted,
    certs: [{ name: '3 of 4 validators', cert: d1.cert, expected_ok: true }, { name: '2 of 4 — too few', cert: d3.cert, expected_ok: false }],
    reviews, subject: sellerR.did,
    expected_reputation: rep,
  });
}
// ---------- 02: private records when the journal is served ----------
{
  const owner = K(0xc0), friend = K(0xc1), stranger = K(0xc2);
  const { Log, MemoryLogStorage, handleLogGet, createEnvelope } = await import('../src/index.ts');
  const log = await Log.open(owner, new MemoryLogStorage());
  await log.append({ type: 'example.note', created_at: iso(T0), body: { text: 'for everyone' } });
  await log.append({ type: 'example.note', created_at: iso(T0 + 1000), body: { text: 'only for a friend' }, visibility: { to: [friend.did] } });
  await log.append({ type: 'example.note', created_at: iso(T0 + 2000), body: { text: 'for myself' }, visibility: 'private' });
  await log.append({ type: 'example.note', created_at: iso(T0 + 3000), body: { text: 'for everyone again' } });
  const view = async (who: KeyPair) => ((await handleLogGet(owner, log, createEnvelope(who, { to: owner.did, type: 'accord.log.get', body: { from_seq: 0 } }))).body as unknown as { records: unknown[] }).records;
  const sView = await view(stranger), fView = await view(friend);
  const head = await log.head();
  await save('logs-redacted.json', {
    description: 'Accord: private records when the journal is served — a placeholder (the signed header of the record and its signature) in place of a record not addressed to the reader. See spec/02-records-and-journal.md §Private records, ADR 0029, ADR 0116',
    keys: [keyRow('owner', 0xc0, owner), keyRow('friend', 0xc1, friend), keyRow('stranger', 0xc2, stranger)],
    views: [
      { reader: 'stranger', records: sView, expected_redacted: [false, true, true, false], expected_head: head },
      { reader: 'friend', records: fView, expected_redacted: [false, false, true, false], expected_head: head },
    ],
    invalid: [
      { reason: 'the content hash in the placeholder is substituted — the author signed another header', records: [sView[0], { ...(sView[1] as object), content: H(1) }, ...sView.slice(2)] },
      { reason: 'the placeholder is out of place', records: [sView[0], { ...(sView[1] as object), seq: 7 }, ...sView.slice(2)] },
      { reason: 'extra field in the placeholder (content)', records: [sView[0], { ...(sView[1] as object), body: { text: '?' } }, ...sView.slice(2)] },
    ],
  });
}
console.log('done');
