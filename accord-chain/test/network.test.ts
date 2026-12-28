import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, acceptOffer, offerId, signFact, type EscrowPlan } from 'accord-core';
import { ChainNode, ChainClient, stateHash, provenState, validatorsOf, signVote, type Peer } from '../src/index.ts';
import { world } from './helpers.ts';
import { draftDocument, signDocument, statusTag } from 'accord-core';
import { documentRevocation, documentRevokeBody } from '../src/client.ts';

const dir = new URL('../.test-data/net/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(4);
const fast = { propose: 300, vote: 200, step: 100 };
const nodes: ChainNode[] = [];
const peers: Peer[] = [];
const start = (i: number) => {
  const n = new ChainNode({ dir: dir + 'n' + i, genesis: W.g, keys: W.nodes[i]!, port: 0, peers: [...peers], timeouts: fast });
  return n;
};
for (let i = 0; i < 4; i++) { const n = start(i); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
afterAll(() => { clients.forEach(c => c.close()); nodes.forEach(n => n.stop()); rmSync(dir, { recursive: true, force: true }); });

const connect = async (k: ReturnType<typeof generateKeyPair>, node = 0) => { const c = await ChainClient.connect(nodes[node]!.url, k, W.g.chain); clients.push(c); return c; };
/** Wait until the node reaches a height (on the new block event). */
const reach = (n: ChainNode, h: number) => new Promise<void>(r => { if (n.height >= h) return r(); const off = n.onBlock(() => { if (n.height >= h) { off(); r(); } }); });
const same = () => new Set(nodes.map(n => stateHash(n.state))).size === 1;

describe('a network of four nodes', () => {
  test('an operation gets into a block, all nodes come to the same state', async () => {
    const verifier = await connect(W.verifier, 1), issuer = await connect(W.issuerA, 2);
    await verifier.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 10_000_000_00, until: Date.now() + 3600_000 });
    const alice = generateKeyPair();
    const a = await connect(alice, 3);
    const got = new Promise<number>(r => a.on(e => { if (e.kind === 'account') r(a.account!.balances.THB!); }));
    const res = await issuer.must('issue', { to: alice.did, currency: 'THB', amount: 25_000_00 });
    expect(await got).toBe(25_000_00);              // Alice learned about the money by a subscription on another node
    await Promise.all(nodes.map(n => reach(n, res.height)));
    expect(same()).toBe(true);
    // light check: Alice's balance with a proof from any node — without trusting it
    const trust = { chain: W.g.chain, validators: validatorsOf(nodes[0]!.state) };
    expect((await provenState(nodes[2]!.url, ['balance', alice.did, 'THB'], trust)).value).toBe(25_000_00);
    expect((await provenState(nodes[1]!.url, ['balance', alice.did, 'USD'], trust)).value).toBeNull();
    await expect(provenState(nodes[0]!.url, ['balance', alice.did, 'THB'], { ...trust, validators: [generateKeyPair().did] })).rejects.toThrow(/quorum/);
  });

  test('the subscription broke — the client reconnects itself, the node resends what was missed and the operation results', async () => {
    const bob = generateKeyPair();
    const b = await connect(bob, 0);
    (b as unknown as { ws: WebSocket }).ws.close();            // a break against our will
    const got = new Promise<number>(r => b.on(e => { if (e.kind === 'account') r(b.account!.balances.THB!); }));
    const issuer = await connect(W.issuerA, 2);
    await issuer.must('issue', { to: bob.did, currency: 'THB', amount: 1_00 });
    expect(await got).toBe(1_00);
    const r = await b.send('document.use', { tag: 'not a tag' });  // the result of one's own operation arrives too
    expect(r.ok).toBe(false);
    expect(r.error).toContain('tag');
  });

  test('links between nodes broke without a restart — the nodes dial each other again and the network goes on', async () => {
    const socks = (n: ChainNode) => (n as unknown as { links: Map<{ close(): void }, unknown> }).links;
    const h = Math.max(...nodes.map(n => n.height));
    for (const n of nodes) for (const p of [...socks(n).keys()]) p.close();
    const issuer = await connect(W.issuerA, 2), dan = generateKeyPair();
    const res = await issuer.must('issue', { to: dan.did, currency: 'THB', amount: 3_00 });
    expect(res.height).toBeGreaterThan(h);
    await Promise.all(nodes.map(n => reach(n, res.height)));
    expect(same()).toBe(true);
  });

  test('a stranger can neither take a validator\'s place nor start a height; an old answer does not fit another connection', async () => {
    const n = nodes[0]!, links = () => [...(n as unknown as { links: Map<unknown, { did: string | null }> }).links.values()].map(l => l.did);
    const u = n.url.replace('http', 'ws') + '/p2p', victim = W.nodes[1]!.did, height = n.height, before = links().filter(d => d === victim).length;
    const step = () => (n as unknown as { consensus: { step: string } }).consensus.step;
    const ws = new WebSocket(u), got: string[] = [];
    await new Promise<void>(r => { ws.onmessage = ev => { got.push(String(ev.data)); r(); }; });
    const c = (JSON.parse(got[0]!) as { c: string }).c;
    // the victim's own hello for another connection
    ws.send(JSON.stringify({ t: 'hello', did: victim, height: 1e9, c, sig: (nodes[1] as unknown as { hello(c: string): { sig: string } }).hello('A'.repeat(43)).sig }));
    ws.send(JSON.stringify({ t: 'vote', v: signVote(generateKeyPair(), { chain: W.g.chain, kind: 'prevote', height: height + 1, round: 0, block: null }) }));
    ws.send(JSON.stringify({ t: 'get_blocks', from: 1 }));
    // the node answers our own challenge after everything sent above: by then it has processed it
    await new Promise<void>(r => { ws.onmessage = ev => { if (String(ev.data).includes('"hello"')) r(); }; ws.send(JSON.stringify({ t: 'challenge', c: 'B'.repeat(43) })); });
    expect(links().filter(d => d === victim).length).toBe(before);
    expect(step()).toBe('idle');
    expect(got.length).toBe(1);
    ws.close();
  });

  test('transferable document: only the current holder transfers it, and no more than allowed', async () => {
    const [issuer, k0, k1, k2] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const tag = 'sha256:' + 'ab'.repeat(32);
    const [ci, c0, c1] = [await connect(issuer), await connect(k0), await connect(k1)];
    // a stranger who learned the tag registers it to themselves first — this does not take the issuing party's place
    const c2 = await connect(k2);
    expect((await c2.send('document.register', { tag, holder: k2.did, transfers: 5 })).ok).toBe(true);
    expect((await ci.send('document.register', { tag, holder: k0.did, transfers: 1 })).ok).toBe(true);
    expect((await ci.send('document.register', { tag, holder: issuer.did, transfers: 5 })).error).toContain('already');
    const issuerDid = issuer.did;
    expect((await c1.send('document.transfer', { tag, issuer: issuerDid, to: k1.did })).error).toContain('current holder');
    expect((await c0.send('document.transfer', { tag, issuer: issuerDid, to: k1.did })).ok).toBe(true);
    expect((await c0.send('document.transfer', { tag, issuer: issuerDid, to: k2.did })).ok).toBe(false);      // the same ticket cannot be sold twice
    expect((await c1.send('document.transfer', { tag, issuer: issuerDid, to: k2.did })).error).toContain('any further');
    const h = await (await fetch(new URL(`/holding?issuer=${issuerDid}&tag=` + encodeURIComponent(tag), nodes[0]!.url))).json() as { holder: string; hops: number };
    expect(h.holder).toBe(k1.did);
  });

  test('document revocation: the event goes to everyone at once, but only a signer\'s revocation counts', async () => {
    const [agency, holder, stranger, relying] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const doc = signDocument(agency, draftDocument({ type: 'permit', holder: holder.did, fields: { kind: 'kitchen' }, ttlMs: 86_400_000 }).document);
    const [ca, cs, cr] = [await connect(agency), await connect(stranger), await connect(relying, 1)];
    // a stranger's "revocation" with the same tag does not count: the stranger did not sign the document
    expect((await cs.send('document.revoke', documentRevokeBody(doc))).ok).toBe(true);
    expect(await documentRevocation({ url: nodes[0]!.url, chain: W.g.chain }, doc)).toBeNull();
    const heard = new Promise<{ by: string }>(r => cr.on(e => { if (e.kind === 'document' && e.tag === statusTag(doc) && e.by === agency.did) r(e as never); }));
    expect((await ca.send('document.revoke', documentRevokeBody(doc))).ok).toBe(true);
    expect((await heard).by).toBe(agency.did);                       // the verifying party learned of it at the moment of revocation
    expect((await documentRevocation(ca, doc))?.by).toBe(agency.did);
    expect((await ca.send('document.revoke', documentRevokeBody(doc))).error).toContain('already');
  });

  test('one node of four is switched off — the network works; switched on — it caught up', async () => {
    const off = nodes[3]!; off.stop();
    peers.splice(3, 1);
    const issuer = await connect(W.issuerA, 0);
    const bob = generateKeyPair();
    const r1 = await issuer.must('issue', { to: bob.did, currency: 'THB', amount: 100_00 });
    const r2 = await issuer.must('issue', { to: bob.did, currency: 'THB', amount: 200_00 });
    expect(r2.height).toBeGreaterThan(r1.height - 1);
    // the node restarts with the same data and catches up from its neighbors' blocks
    const back = start(3); nodes[3] = back; peers.push({ did: back.did, url: back.url });
    await reach(back, nodes[0]!.height);
    expect(back.state.balances[bob.did]?.THB).toBe(300_00);
    expect(same()).toBe(true);
  });

  test('payout at a deadline: the block appears exactly at the deadline, without operations and without polling', async () => {
    const issuer = await connect(W.issuerA, 0);
    const buyer = generateKeyPair(), shop = generateKeyPair(), courier = generateKeyPair();
    const b = await connect(buyer, 1), s = await connect(shop, 2), c = await connect(courier, 0);
    await issuer.must('issue', { to: buyer.did, currency: 'THB', amount: 2_000_00 });
    const plan: EscrowPlan = { mode: 'escrow', ledger: W.g.ledger, payer: 'buyer', currency: 'THB',
      payouts: [
        { to: 'seller', cap: 1_500_00, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms: 1500 } }] } },
        { to: 'carrier', cap: 80_00, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms: 1500 } }] } },
      ],
      refund_all: { all: [{ deadline: { ms: 3600_000 } }, { not: { fact: 'handed_over', by: 'seller' } }] } };
    const offer = createOffer(buyer, { profile: 'commerce/v0', roles: { buyer: buyer.did, seller: shop.did, carrier: courier.did }, terms: { payment: plan as never }, ttlMs: 60_000 });
    const ag = { offer, acceptances: [acceptOffer(shop, offer), acceptOffer(courier, offer)] };
    const id = offerId(offer);
    await b.must('escrow.open', { agreement: ag as never });
    await s.must('escrow.fact', { fact: signFact(shop, { agreement: id, role: 'seller', event: 'handed_over' }) as never });
    const closed = new Promise<number>(r => s.on(e => { if (e.kind === 'escrow' && (e.change as { kind: string }).kind === 'closed') r(Date.now()); }));
    const d = await c.must('escrow.fact', { fact: signFact(courier, { agreement: id, role: 'carrier', event: 'delivered' }) as never });
    const deliveredAt = nodes[0]!.state.escrows[id]!.facts[1]!.received_at;
    const at = await closed;
    expect(at - deliveredAt).toBeGreaterThanOrEqual(1500 - 50);
    expect(at - deliveredAt).toBeLessThan(1500 + 2000);
    expect(s.account!.balances.THB).toBe(1_500_00);
    expect(nodes[0]!.height).toBeGreaterThan(d.height);
    await Promise.all(nodes.map(n => reach(n, nodes[0]!.height)));
    expect(same()).toBe(true);
  }, 15_000);

  test('many operations at once to different nodes — one order for all', async () => {
    const issuer = await connect(W.issuerA, 0);
    const people = Array.from({ length: 6 }, () => generateKeyPair());
    await Promise.all(people.map(p => issuer.must('issue', { to: p.did, currency: 'THB', amount: 1_000_00 })));
    const cs = await Promise.all(people.map((p, i) => connect(p, i % 4)));
    const results = await Promise.all(cs.flatMap((c, i) => [1, 2].map(k => c.send('transfer', { to: people[(i + k) % people.length]!.did, currency: 'THB', amount: 10_00 * k }))));
    expect(results.every(r => r.ok)).toBe(true);
    const top = Math.max(...results.map(r => r.height));
    await Promise.all(nodes.map(n => reach(n, top)));
    expect(same()).toBe(true);
    const total = people.reduce((t, p) => t + (nodes[2]!.state.balances[p.did]?.THB ?? 0), 0);
    expect(total).toBe(6 * 1_000_00);
  }, 15_000);

  test('a validator voted twice — the nodes send the proof themselves: the role is removed, the stake seized, the network goes on', async () => {
    const bad = W.nodes[3]!;
    const issuer = await connect(W.issuerA, 2), b = await connect(bad, 3);
    await issuer.must('issue', { to: bad.did, currency: 'THB', amount: 50_000_00 });
    await b.must('stake.lock', { currency: 'THB', amount: 50_000_00, beneficiary: W.accreditor.did, purpose: 'validator' });
    await Promise.all(nodes.map(n => reach(n, nodes[3]!.height)));
    // two votes for different blocks at the current height — to node 0 (as if they came over the network)
    const h = nodes[0]!.height + 1;
    const out = validatorsOf(nodes[0]!.state).includes(bad.did) ? new Promise<void>(r => { const off = nodes[0]!.onBlock(() => { if (!validatorsOf(nodes[0]!.state).includes(bad.did)) { off(); r(); } }); }) : Promise.resolve();
    for (const block of ['sha256:' + '11'.repeat(32), 'sha256:' + '22'.repeat(32)])
      (nodes[0] as unknown as { consensus: { receive(m: unknown): void } }).consensus.receive({ t: 'vote', v: signVote(bad, { chain: W.g.chain, kind: 'prevote', height: h, round: 0, block: block as never }) });
    await out;
    const st = nodes[0]!.state;
    expect(Object.values(st.stakes).find(x => x.party === bad.did && x.purpose === 'validator')!.state).toBe('slashed');
    expect(Object.values(st.equivocations ?? {}).map(e => e.validator)).toEqual([bad.did]);
    // the network of the three remaining ones goes on deciding
    const r = await issuer.must('issue', { to: generateKeyPair().did, currency: 'THB', amount: 1_00 });
    await Promise.all(nodes.slice(0, 3).map(n => reach(n, r.height)));
    expect(new Set(nodes.slice(0, 3).map(n => stateHash(n.state))).size).toBe(1);
  });
});
