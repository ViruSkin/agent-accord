// Checking the core against the test vectors by section (scripts/gen-vectors-sections.ts). Near-channel recordings are
// checked by the description in the specification (key, hint, frames), not by core functions: this way the
// specification itself is checked too.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  keyPairFromSeed, fromHex, toHex, fromB64u, toB64u, utf8, concat, canonicalBytes, verifyBytes, verifyRotation, forgetKeySet, didOf,
  verifyAgreement, offerId, offerSigningBytes, verifyFact, factSigningBytes, planErrors, evalCond, payoutAmount, meetingErrors,
  verifyDocument, documentDigest, useTag, holdingTag, holderProofErrors, schemaId, schemaErrors, validateBySchema,
  queryErrors, matchRecord, hitDistance, hitSortKey, compareHits, verifySearchResults, seamErrors, omissionProof,
  tariffErrors, tariffFee, arbiterQuoteFee, buildSeat, percentFee, withinCap, combineShares, openAuditShare, openAudit, auditSealedErrors,
  verifyWarrant, unseal, verifyClosureCert, computeReputation, recordId, verifyChain, type Json,
} from '../src/index.ts';

const dir = process.env.ACCORD_VECTORS_DIR ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/', import.meta.url));
const load = (n: string) => { const p = dir + n; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; };
const keys = (v: { keys: { seed_hex: string; did: string }[] }) => { for (const k of v.keys) expect(keyPairFromSeed(fromHex(k.seed_hex)).did).toBe(k.did as never); };
const inf = (x: unknown) => x === 'Infinity' ? Infinity : x;

describe('test vectors by section', () => {
  test('01: key rotation', () => {
    const v = load('identity.json'); if (!v) return;
    const k = v.keys[0];
    expect(didOf(k.inception_keyset)).toBe(k.did);
    forgetKeySet(k.did);
    expect(verifyBytes(k.did, fromB64u(v.signature_after), fromHex(v.message_hex), { live: true })).toBe(true);
    expect(verifyRotation(v.rotation).ok).toBe(true);   // the signature has shown the history
    for (const x of v.invalid) expect([x.reason, verifyRotation(x.rotation).ok]).toEqual([x.reason, false]);
    // the rotation is known now: the previous set is good only for what the checker knows to be earlier
    expect(verifyBytes(k.did, fromB64u(v.signature_before), fromHex(v.message_hex), { live: true })).toBe(false);
    expect(verifyBytes(k.did, fromB64u(v.signature_before), fromHex(v.message_hex), { at: v.before_at, anchored: true })).toBe(true);
  });

  test('04: agreements', () => {
    const v = load('agreements.json'); if (!v) return;
    keys(v);
    expect(toHex(offerSigningBytes(v.offer))).toBe(v.offer_signing_input_hex);
    expect(offerId(v.offer)).toBe(v.offer_id);
    for (const c of v.agreements) {
      const r = verifyAgreement(c.agreement);
      expect(r.ok).toBe(c.expected.ok);
      if (r.ok) expect({ id: r.id, complete: r.complete, missing: r.missing }).toEqual({ id: c.expected.id, complete: c.expected.complete, missing: c.expected.missing });
    }
  });

  test('05: facts, plan, conditions, meeting', () => {
    const v = load('fulfillment.json'); if (!v) return;
    keys(v);
    expect(planErrors(v.plan, v.offer)).toEqual(v.plan_errors_expected);
    for (const p of v.invalid_plans) expect(planErrors(p.plan, v.offer).length > 0).toBe(p.expected_errors);
    for (const f of Object.values(v.facts)) expect(verifyFact(f, v.offer, v.agreement_id)).toEqual([]);
    expect(toHex(factSigningBytes(v.facts.made))).toBe(v.fact_signing_input_hex.made);
    for (const f of v.invalid_facts) expect(verifyFact(f.fact, v.offer, v.agreement_id).length).toBeGreaterThan(0);
    const rf = (xs: { fact: string; received_at: number }[]) => xs.map(x => ({ fact: v.facts[x.fact], received_at: x.received_at }));
    for (const c of v.conditions) expect([c.name, evalCond(c.cond, rf(c.facts), c.funded_at, c.now)]).toEqual([c.name, c.expected]);
    for (const p of v.payout_amounts) expect(payoutAmount(v.plan.payouts[p.payout], rf(p.facts))).toBe(p.expected);
    for (const c of v.meeting.cases) expect([c.name, meetingErrors(c.token, c.check).length === 0]).toEqual([c.name, c.expected_ok]);
    for (const c of v.meeting.cosigned) expect([c.name, evalCond(c.cond, [{ fact: c.fact, received_at: v.funded_at }], v.funded_at, v.funded_at)]).toEqual([c.name, c.expected]);
  });

  test('05, 09: near channel — by the description in the specification', async () => {
    const v = load('proximity.json'); if (!v) return;
    const kdf = (dom: string, x: string, c: string) => sha256(concat(utf8(dom), utf8(x), utf8('\n'), fromB64u(c)));
    const hint = (dom: string, x: string, c: string) => toB64u(kdf(dom, x, c).slice(0, 16));
    const mac = (k: Uint8Array, n: string) => toB64u(sha256(concat(utf8('accord/meet-pong/v1\n'), k, fromB64u(n))).slice(0, 16));
    const unbox = async (k: Uint8Array, s: string) => { const b = fromB64u(s); const key = await crypto.subtle.importKey('raw', k.slice().buffer as ArrayBuffer, 'AES-GCM', false, ['decrypt']);
      return JSON.parse(new TextDecoder().decode(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: utf8('accord/meet/v1').slice().buffer as ArrayBuffer }, key, b.slice(12))))); };
    const pongsOk = (frames: { frame: { t: string; n?: string; mac?: string } }[], k: Uint8Array) => {
      let pending: string | null = null, count = 0;
      for (const { frame: f } of frames) { if (f.t === 'ping') pending = f.n!; else if (f.t === 'pong') { expect(f.mac).toBe(mac(k, pending!)); pending = null; count++; } }
      return count;
    };
    const d = v.derivations;
    expect(d.meeting.hint).toBe(hint('accord/meet-hint/v1\n', d.meeting.escrow, d.meeting.challenge));
    expect(toHex(kdf('accord/meet-key/v1\n', d.meeting.escrow, d.meeting.challenge))).toBe(d.meeting.link_key_hex);
    expect(d.entry.hint).toBe(hint('accord/entry-hint/v1\n', d.entry.tag, d.entry.challenge));
    // meeting
    const m = v.meeting_session, mk = fromHex(d.meeting.link_key_hex);
    const hello = m.frames[0].frame;
    expect(hello.hint).toBe(d.meeting.hint);
    const inner = await unbox(mk, hello.box);
    const carrier = m.keys.find((x: { name: string }) => x.name === 'carrier').did;
    expect(verifyBytes(carrier, fromB64u(inner.sig), concat(utf8('accord/meet-hello/v1\n'), canonicalBytes({ escrow: m.escrow, role: inner.role, with: inner.with, challenge: hello.challenge, at: inner.at, about: inner.about } as Json)), { live: true })).toBe(true);
    expect(pongsOk(m.frames, mk)).toBe(8);
    const tokFrame = m.frames.find((f: { frame: { t: string } }) => f.frame.t === 'token').frame;
    expect(await unbox(mk, tokFrame.box)).toEqual(m.token);
    const buyer = m.keys.find((x: { name: string }) => x.name === 'buyer').did;
    expect(meetingErrors(m.token, { key: buyer, escrow: m.escrow, now: m.verify_at, about: m.about, peer: carrier, challenge: hello.challenge })).toEqual([]);
    // entry
    const e = v.entry_session, ek = fromHex(d.entry.link_key_hex);
    const ent = e.frames[0].frame;
    expect(verifyBytes(ent.venue, fromB64u(ent.sig), concat(utf8('accord/entry-hello/v1\n'), canonicalBytes({ venue: ent.venue, challenge: ent.challenge, at: ent.at })), { live: true })).toBe(true);
    expect(e.frames.find((f: { frame: { t: string } }) => f.frame.t === 'present').frame.hint).toBe(d.entry.hint);
    expect(pongsOk(e.frames, ek)).toBe(8);
    const pf = e.frames.find((f: { frame: { t: string } }) => f.frame.t === 'proof').frame;
    expect(await unbox(ek, pf.box)).toEqual(e.proof);
    expect(holderProofErrors(e.proof, { tag: d.entry.tag, holder: e.holder, requester: ent.venue, challenge: ent.challenge, now: new Date(e.verify_at) })).toEqual([]);
  });

  test('09: documents and holder proof', () => {
    const v = load('documents.json'); if (!v) return;
    keys(v);
    const r = verifyDocument(v.document, { now: new Date(v.verify_at) });
    expect(r.ok && r.signers).toEqual(v.expected.signers);
    expect(documentDigest(v.document)).toBe(v.expected.digest);
    expect([useTag(v.document, 0), useTag(v.document, 1)]).toEqual(v.expected.use_tags);
    expect(holdingTag(v.document)).toBe(v.expected.holding_tag);
    for (const x of v.invalid_documents) expect(verifyDocument(x.document, { now: new Date(v.verify_at) }).ok).toBe(false);
    for (const h of v.holder_proofs) expect([h.name, holderProofErrors(h.proof, { ...h.check, now: new Date(h.check.now) }).length === 0]).toEqual([h.name, h.expected_ok]);
  });

  test('03: schema', () => {
    const v = load('schema.json'); if (!v) return;
    expect(schemaId(v.schema)).toBe(v.schema_id);
    expect(schemaErrors(v.schema)).toEqual(v.schema_errors_expected);
    for (const x of v.invalid_schemas) expect(schemaErrors(x.schema).length > 0).toBe(x.expected_errors);
    for (const d of v.data) expect([d.name, validateBySchema(v.schema, d.type, d.body).length === 0]).toEqual([d.name, d.expected_ok]);
  });

  test('03: search', () => {
    const v = load('search.json'); if (!v) return;
    keys(v);
    for (const [n, c] of Object.entries(v.query_errors) as [string, { query: never; expected_ok: boolean }][]) expect([n, queryErrors(v.schema, c.query).length === 0]).toEqual([n, c.expected_ok]);
    const recs = Object.values(v.records) as never[];
    for (const [n, byId] of Object.entries(v.matches) as [string, Record<string, unknown>][]) {
      const qq = v.queries[n];
      for (const [id, exp] of Object.entries(byId)) {
        const r = recs.find(x => recordId(x) === id)!;
        const m = matchRecord(v.schema, qq, r);
        if (exp === null) { expect([n, id, m]).toEqual([n, id, null]); continue; }
        const e = exp as { variants: number[]; distance_m: number | null; key: never[] };
        const ctx = v.context[(r as { author: string }).author];
        const dist = hitDistance(v.schema, qq, r, [r, ...ctx]);
        expect([n, m!.variants, dist, hitSortKey(v.schema, qq, r, m!.variants, dist)]).toEqual([n, e.variants, e.distance_m, e.key]);
      }
    }
    const rows = v.responses[0].response.items;
    expect([...rows].sort((a, b) => compareHits(v.order.query, a as never, b as never)).map((x: { id: string }) => x.id)).toEqual(v.order.expected_ids);
    const all = [...recs, ...Object.values(v.context).flat()] as never[];
    const uniq = [...new Map(all.map(r => [recordId(r), r])).values()];
    for (const c of v.responses) expect([c.name, verifySearchResults({ response: c.response, records: uniq }, { indexer: v.keys.find((k: { name: string }) => k.name === 'indexer').did, query: c.query, schema: v.schema }).ok]).toEqual([c.name, c.expected_ok]);
    for (const p of v.pages) expect([p.name, seamErrors(p.query, p.prev, p.next_query, p.next).length === 0]).toEqual([p.name, p.expected_ok]);
    const pr = omissionProof({ schema: v.schema, query: v.omission.query }, v.omission.response, v.omission.candidate);
    expect(pr ? { record: pr.record, before: pr.before?.id ?? null, after: pr.after?.id ?? null } : null).toEqual(v.omission.expected);
  });

  test('06: tariffs and drawing by lot', () => {
    const v = load('arbitration.json'); if (!v) return;
    const byName = Object.fromEntries(v.tariffs.map((t: { name: string; tariff: unknown }) => [t.name, t.tariff]));
    for (const t of v.tariffs) expect([t.name, tariffErrors(t.tariff).length === 0]).toEqual([t.name, t.expected_ok]);
    for (const f of v.fees) expect(tariffFee(byName[f.tariff], f.total)).toBe(f.expected);
    for (const q of v.quote_fees) expect(arbiterQuoteFee(q.quote, q.total ?? undefined)).toBe(inf(q.expected) as number);
    for (const p of v.percent) expect(percentFee(p.tariff, p.total)).toBe(p.expected);
    for (const c of v.caps) expect(withinCap(c.fee, c.total, c.cap)).toBe(c.expected);
    for (const s of v.seats) { const x = buildSeat(s.quotes, k => k.did); expect([toHex(x.keys.secretKey), x.did, x.fee, x.draw]).toEqual([s.secret_hex, s.did, s.fee, s.draw]); }
  });

  test('11: audit', async () => {
    const v = load('audit.json'); if (!v) return;
    keys(v);
    const sh = v.shamir.shares.map((s: { x: number; y_hex: string }) => ({ x: s.x, y: fromHex(s.y_hex) }));
    for (const c of v.shamir.combine) expect(toHex(combineShares(c.use.map((i: number) => sh[i])))).toBe(c.expected_hex);
    expect(toHex(combineShares(v.shamir.too_few.use.map((i: number) => sh[i]))) === v.shamir.secret_hex).toBe(v.shamir.too_few.expected_equal_secret);
    const s = v.sealed;
    expect(auditSealedErrors(s.copy, s.members, s.k)).toEqual([]);
    expect(auditSealedErrors(s.copy, [...s.members].reverse(), s.k).length).toBeGreaterThan(0);
    const kp = (name: string) => { const k = v.keys.find((x: { name: string }) => x.name === name); return keyPairFromSeed(fromHex(k.seed_hex)); };
    const [t, b] = [await openAuditShare(s.copy, kp('tax'), s.context), await openAuditShare(s.copy, kp('bank'), s.context)];
    expect(await openAudit(s.copy, [t, b], s.context)).toEqual(s.expected_value);
    await expect(openAudit(s.copy, [t], s.context)).rejects.toThrow();
    expect(verifyWarrant(v.warrant.warrant, { now: new Date(v.warrant.verify_at) }).ok).toBe(true);
    expect(verifyWarrant(v.warrant.warrant, { now: new Date(v.warrant.expired_at) }).ok).toBe(false);
    expect(verifyWarrant(v.warrant.tampered, { now: new Date(v.warrant.verify_at) }).ok).toBe(false);
  });

  test('02: private records when the journal is served', () => {
    const v = load('logs-redacted.json'); if (!v) return;
    keys(v);
    for (const x of v.views) {
      expect(x.records.map((r: { redacted?: boolean }) => r.redacted === true)).toEqual(x.expected_redacted);
      expect(verifyChain(x.records)).toEqual({ ok: true, head: x.expected_head });
    }
    for (const x of v.invalid) expect([x.reason, verifyChain(x.records).ok]).toEqual([x.reason, false]);
  });

  test('07: closure certificate and reputation', () => {
    const v = load('reputation.json'); if (!v) return;
    keys(v);
    for (const c of v.certs) expect([c.name, verifyClosureCert(c.cert, v.trusted_chains).ok]).toEqual([c.name, c.expected_ok]);
    expect(computeReputation(v.subject, Object.values(v.reviews), { trustedChains: v.trusted_chains })).toEqual(v.expected_reputation);
  });
});

test('04: sealed data; 01: a root signature', async () => {
  const s = load('sealed.json'), r = load('root-signature.json'); if (!s || !r) return;
  for (const [i, k] of s.keys.entries()) expect(await unseal(s.sealed, keyPairFromSeed(fromHex(k.seed_hex))).catch(() => null)).toEqual(s.opens[i] ? s.value : null);
  const m = fromHex(r.message_hex);
  expect(keyPairFromSeed(fromHex(r.seed_hex), { root: true }).did).toBe(r.did);
  expect(verifyBytes(r.did, fromB64u(r.signature), m, { live: true })).toBe(true);
  for (const x of r.invalid) expect(verifyBytes(r.did, fromB64u(x.signature), m, { live: true })).toBe(false);
});
