// End-to-end "classifieds board" scenarios (board/v0, ADR 0018): a person posts a listing from their gateway (a bond
// to the venue), the venue accepts it by its own rules (a limit by the passport anchor, duplicates of an object), the buyer — another person —
// buys safely (escrow until the meeting, handover by a meeting of phones over the near channel) or directly. People have no nodes of their own.
import { drawnArbiter } from '../../accord-chain/src/index.ts';
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, principalsOf, type HashId, type Json } from '../../accord-core/src/index.ts';
import { fileClaim, type Agent } from '../../accord-agent/src/index.ts';
import { complain, bondEvidence } from '../../accord-agent/examples/bond/bond.ts';
import { quoteLot, placeBid, onBidOutcome, stopBidTimers, type BidOutcome } from '../../accord-agent/src/auction.ts';
import { startAuction } from '../../accord-agent/examples/board/board.ts';
import { saleFor } from '../../accord-agent/examples/board/board.ts';
import { postListing, withdrawListing, quoteListing, buyListing, handOver, mySales, disputeSale, saleEvidence } from '../../accord-agent/examples/board/board.ts';
import { SCHEMA, LISTING } from '../../accord-agent/examples/board/profile.ts';
import { HitBook, coreTools } from '../../accord-gateway/src/tools.ts';
import { claimsSection } from '../../accord-gateway/src/claims.ts';
import { boardTools } from '../../accord-gateway/examples/board/board.ts';
import { createEnvelope, generateKeyPair, HttpChannel, request } from '../../accord-core/src/index.ts';
import { MT_MOVED } from '../../accord-chain/src/index.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { boardSphere } from '../../accord-gateway/examples/board/board.ts';
import { startBoardWorld, type BoardWorld, type Person } from '../src/board-world.ts';

let w: BoardWorld;
beforeAll(async () => {
  w = await startBoardWorld({ dir: new URL('../.test-data/board/', import.meta.url).pathname, tune: f => { f.rules.max_active = 2; } });
}, 180_000);
afterAll(() => w?.stop());

const post = (p: Person, title: string, extra: Record<string, unknown> = {}) =>
  postListing(p.gw.agent, w.boardRef, { title, price: { amount: 150_000, currency: 'RUB' }, deals: ['safe', 'direct'], ...extra }, { chain: w.chain, publicUrl: p.url });
/** Handover at a meeting: the seller's phone calls, the buyer's phone (answer) confirms. */
async function meet(seller: Agent, id: HashId, answer: (l: ReturnType<typeof proximityPair>[0]) => Promise<unknown>) {
  const [a, b] = proximityPair();
  const [r] = await Promise.all([handOver(seller, id, a), answer(b)]);
  return r;
}
const visible = async (p: Person, text: string) => (await p.gw.agent.searchEverywhere({ schema: SCHEMA, type: LISTING, text })).hits;

describe('classifieds board', () => {
  test('a listing: with a bond the venue shows it; withdrawn — gone, the bond came back', async () => {
    const ann = await w.person('Anya', 'D-100', 100_000), bob = await w.person('Borya', 'D-200', 0);
    const before = w.bal(ann.gw.agent.party);
    const r = await post(ann, 'Mountain bicycle');
    expect(r.accepted).toBe(true);
    expect(w.bal(ann.gw.agent.party)).toBe(before - 1000);
    expect((await visible(bob, 'bicycle')).map(h => h.author)).toEqual([ann.gw.agent.did]);
    await withdrawListing(ann.gw.agent, w.boardRef, r.code);
    await ann.gw.agent.party!.wallet.waitUntil(() => w.bal(ann.gw.agent.party) === before);
    expect(await visible(bob, 'bicycle')).toHaveLength(0);
  });

  test('without a bond the venue does not accept', async () => {
    const cat = await w.person('Katya', 'D-300', 0);
    await cat.gw.agent.publish(w.boardRef.did, SCHEMA, LISTING, { code: 'fake-1', title: 'Without a bond', price: { amount: 100, currency: 'RUB' }, deals: ['direct'], deposit: 'sha256:' + '0'.repeat(64), status: 'active', until: new Date(Date.now() + 86_400_000).toISOString() } as unknown as Json);
    const receipt = await cat.gw.agent.registerAt(w.boardRef.did, cat.url, ['human', 'anchor_board']);
    expect(receipt.rejected.flatMap(x => x.errors).join(' ')).toMatch(/no bond/);
  });

  test('the limit is per person, not per account: a second account with the same document hits the same limit', async () => {
    const one = await w.person('Dima-1', 'D-400', 100_000), two = await w.person('Dima-2', 'D-400', 100_000);
    expect((await post(one, 'Guitar')).accepted).toBe(true);
    expect((await post(two, 'Amplifier')).accepted).toBe(true);
    const third = await post(two, 'Effects pedal');
    expect(third.accepted).toBe(false);
    expect(third.errors.join(' ')).toMatch(/at most 2/);
    // refused — the bond is not needed: we withdraw it and it comes back
    await withdrawListing(two.gw.agent, w.boardRef, third.code);
  });

  test('object anchor: one person has one listing of an item; different sellers share one card', async () => {
    const eva = await w.person('Eva', 'D-500', 100_000), fil = await w.person('Filipp', 'D-600', 100_000), buyer = await w.person('Gosha', 'D-700', 0);
    expect((await post(eva, 'Laptop', { object: 'serial:NB-778' })).accepted).toBe(true);
    const again = await post(eva, 'Laptop, almost new', { object: 'serial:NB-778' });
    expect(again.errors.join(' ')).toMatch(/same object/);
    expect((await post(fil, 'Selling a laptop', { object: 'serial:NB-778' })).accepted).toBe(true);
    const tools = boardTools({ chain: w.chain })(buyer.gw, new HitBook());
    const found = await tools.find(t => t.name === 'board_search')!.run({ text: 'laptop' }) as { items: { object: string | null; offers: unknown[] }[] };
    expect(found.items).toHaveLength(1);
    expect(found.items[0]!.object).toBe('serial:NB-778');
    expect(found.items[0]!.offers).toHaveLength(2);
  });

  test('safe deal: money in escrow, at the meeting — the buyer\'s phone nearby, the seller gets paid', async () => {
    const seller = await w.person('Zhenya', 'D-800', 100_000), buyer = await w.person('Zina', 'D-900', 500_000);
    const l = await post(seller, 'Armchair');
    const s0 = w.bal(seller.gw.agent.party), b0 = w.bal(buyer.gw.agent.party);
    const q = await quoteListing(buyer.gw.agent, { did: seller.gw.agent.did, url: seller.url }, l.code, 'safe');
    const deal = await buyListing(buyer.gw.agent, { did: seller.gw.agent.did, url: seller.url }, q, { chain: w.chain });
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === b0 - 150_000);
    expect(mySales(seller.gw.agent).map(d => d.id)).toContain(deal.id);
    // meeting: a stranger's phone nearby does not know the deal — no handover; the buyer's phone confirms
    const stranger = await w.person('Outsider', 'D-950', 0);
    await expect(meet(seller.gw.agent, deal.id as HashId, l => stranger.gw.agent.answerMeeting(l, () => true))).rejects.toThrow(/no such deal/);
    await meet(seller.gw.agent, deal.id as HashId, l => buyer.gw.agent.answerMeeting(l, q => q.escrow === deal.id && q.peerRole === 'seller'));
    const r = await buyer.gw.agent.deals.fact(deal.id as HashId, 'received');
    expect(r.ok).toBe(true);
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s0 + 150_000);
    expect(w.bal(seller.gw.agent.party)).toBe(s0 + 150_000);
  });

  test('directly: the arrangement is signed, there is no money in the network', async () => {
    const seller = await w.person('Ira', 'D-1000', 100_000), buyer = await w.person('Kostya', 'D-1100', 0);
    const l = await post(seller, 'Writing desk', { deals: ['direct'] });
    const peer = { did: seller.gw.agent.did, url: seller.url };
    await expect(quoteListing(buyer.gw.agent, peer, l.code, 'safe')).rejects.toThrow(/does not offer/);
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code), { chain: w.chain });
    expect(deal.deal).toBe('direct');
    expect(buyer.gw.agent.deals.agreement(deal.id)).not.toBeNull();
    expect(seller.gw.agent.provided().deal(deal.id)?.status).toBe('concluded');
  });

  test('through the gateway: the seller\'s AI posts, the buyer\'s AI finds and buys, at the meeting — phones, money to the seller', async () => {
    const sel = await w.person('Liza', 'D-1200', 100_000), buy = await w.person('Misha', 'D-1300', 500_000);
    const ai = (p: Person) => {
      const tools = boardTools({ chain: w.chain })(p.gw, new HitBook());
      let seq = p.gw.lastSeq();
      const run = (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
      const confirm = async (c: string) => {
        await p.gw.decide(c, true);
        for (;;) { const e = await p.gw.nextEvent(seq); seq = e.seq; const d = e.data as { id?: string; result?: any; error?: string }; if ((e.kind === 'action.done' || e.kind === 'action.failed') && d.id === c) { expect(d.error ?? null).toBeNull(); return d.result; } }
      };
      return { run, confirm };
    };
    const s = ai(sel), b = ai(buy);
    const posted = await s.confirm((await s.run('board_post', { title: 'Three-person tent', price: 90_000, deals: ['safe'] })).confirmation);
    expect(posted.accepted).toBe(true);
    const found = await b.run('board_search', { text: 'tent' });
    const offer = found.items[0].offers[0];
    expect(offer.seller).toBe(sel.gw.agent.did);
    const s0 = w.bal(sel.gw.agent.party);
    const bought = await b.confirm((await b.run('board_buy', { hit: offer.id })).confirmation);
    expect(bought.deal).toBe('safe');
    expect((await s.run('board_mine', {})).sales.map((x: { agreement: string }) => x.agreement)).toContain(bought.agreement);
    // meeting: the seller's phone calls, the buyer agrees on their gateway page (the AI sees only the request)
    let seq = buy.gw.lastSeq();
    await meet(sel.gw.agent, bought.agreement as HashId, async l => {
      const answered = buy.gw.answerMeeting(l);
      for (;;) { const e = await buy.gw.nextEvent(seq); seq = e.seq; if (e.kind === 'confirmation.requested' && String((e.data as { title: string }).title).startsWith('Meeting for the deal')) { await buy.gw.decide((e.data as { id: string }).id, true); break; } }
      expect(await answered).not.toBeNull();
    });
    expect((await buy.gw.agent.deals.fact(bought.agreement as HashId, 'received')).ok).toBe(true);
    await sel.gw.agent.party!.wallet.waitUntil(() => w.bal(sel.gw.agent.party) === s0 + 90_000);
    await s.confirm((await s.run('board_withdraw', { code: posted.code })).confirmation);
    expect((await b.run('board_search', { text: 'tent' })).items).toHaveLength(0);
  });

  test('a complaint about a listing: the venue opens the dispute with its own deposit for the arbiter; the author is wrong — the bond goes to the venue and the listing is gone, right — the bond goes to them', async () => {
    const liar = await w.person('Oleg-K', 'D-1100', 100_000), honest = await w.person('Irina', 'D-1200', 100_000), buyer = await w.person('Pavel', 'D-1300', 0);
    const fake = await post(liar, 'Quadcopter almost for free');
    const fair = await post(honest, 'Touring kayak');
    expect([fake.accepted, fair.accepted]).toEqual([true, true]);
    const hostBefore = w.bal(w.board.party), liarAfterPost = w.bal(liar.gw.agent.party), honestAfterPost = w.bal(honest.gw.agent.party);
    const idOf = async (text: string) => (await visible(buyer, text))[0]!.id;
    const c1 = await complain(buyer.gw.agent, w.boardRef, { about: await idOf('quadcopter'), text: 'Asks for prepayment to a card, there is no quadcopter', evidence: ['https://example.org/chat-1'] });
    const c2 = await complain(buyer.gw.agent, w.boardRef, { about: await idOf('kayak'), text: 'I did not like the price', evidence: ['https://example.org/chat-2'] });
    expect([c1.bond, c2.bond]).toEqual([fake.deposit, fair.deposit]);
    const arbiterOf = async (id: string) => { const d = await drawnArbiter(w.board.party, w.board.bonds.deals.deal(id as HashId)!.agreement.offer); return w.arbiters.find(x => x.a.did === d.did)!; };
    for (const [c, why] of [[c1, 'A bait listing'], [c2, 'The buyer is unhappy with the price']] as const) await w.board.bonds.dispute(c.id, why);
    const a1 = await arbiterOf(fake.deposit);
    const ev = await bondEvidence(liar.gw.agent, { did: a1.a.did, url: a1.url }, fake.deposit, 'The quadcopter exists, it is just cheap');
    expect(ev.evidence.map(e => e.text)).toContain('The quadcopter exists, it is just cheap');
    const ruled = new Promise<void>(res => { let n = 0; const off = w.board.bonds.onRuling(() => { if (++n === 2) { off(); res(); } }); });
    await a1.a.rule(fake.deposit, { amounts: { host: 1000 }, forfeit: ['author'], reason: 'there is no item, asked for prepayment outside the deal' });
    await (await arbiterOf(fair.deposit)).a.rule(fair.deposit, { amounts: { host: 0 }, forfeit: ['host'], reason: 'a price is not a violation' });
    await ruled;
    expect(w.board.bonds.complaints().filter(c => [c1.id, c2.id].includes(c.id)).map(c => c.status).sort()).toEqual(['rejected', 'upheld']);
    expect(await visible(buyer, 'quadcopter')).toHaveLength(0);
    await honest.gw.agent.party!.wallet.waitUntil(() => w.bal(honest.gw.agent.party) === honestAfterPost + 1000);   // right — the bond came back
    await w.board.party.wallet.waitUntil(() => w.bal(w.board.party) !== hostBefore);
    expect(w.bal(liar.gw.agent.party)).toBe(liarAfterPost);                       // wrong — the bond did not come back
  });

  test('a dispute in a safe deal: the network draws the arbiter; the seller pays the arbiter\'s fee in by itself; the ruling splits the price, the loser pays', async () => {
    const seller = await w.person('Roman', 'D-1400', 100_000), buyer = await w.person('Sveta', 'D-1500', 500_000);
    const l = await post(seller, 'Washing vacuum cleaner');
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const b0 = w.bal(buyer.gw.agent.party);
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    expect(deal.arbiters).toEqual([w.arbiters[0]!.a.did]);                     // the second one's fee is above the caps
    const fee = deal.arbiter_fee!;
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === b0 - 150_000);
    await meet(seller.gw.agent, deal.id as HashId, l => buyer.gw.agent.answerMeeting(l, q => q.escrow === deal.id));
    const s1 = w.bal(seller.gw.agent.party), b1 = w.bal(buyer.gw.agent.party);
    await disputeSale(buyer.gw.agent, deal.id, 'The vacuum cleaner does not turn on');
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s1 - fee);     // the seller put up their arbiter's fee by itself
    const c = await saleEvidence(seller.gw.agent, deal.id, 'It worked when I had it');
    expect(c.statement).toBe('The vacuum cleaner does not turn on');
    expect(c.evidence.map(e => e.text)).toContain('It worked when I had it');
    const drawn = await buyer.gw.agent.drawnArbiter(deal.id), arb = w.arbiters.find(x => x.a.did === drawn.did)!;
    await arb.a.rule(deal.id, { amounts: { seller: 50_000 }, forfeit: ['seller'], reason: 'faulty; a third to the seller for spare parts' });
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s1 - fee + 50_000);
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === b1 + 100_000);     // the rest of the price and their own arbiter's fee come back
  });
  const step = <T,>(label: string, p: Promise<T>, ms = 40_000) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`haggling: timed out waiting — ${label}`)), ms))]);
  test('a claim against a person who sold: their gateway tells them, they answer with a deposit; the ruling takes a part, the rest comes back', async () => {
    const seller = await w.person('Vera', 'D-1550', 100_000), buyer = await w.person('Gleb', 'D-1560', 500_000);
    const l = await post(seller, 'Film camera'), peer = { did: seller.gw.agent.did, url: seller.url };
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain }), id = deal.id as HashId;
    const s0 = w.bal(seller.gw.agent.party), event = async (p: Person, fits: (e: { kind: string; data: any }) => boolean) => { let seq = 0; for (;;) { const e = await p.gw.nextEvent(seq); seq = e.seq; if (fits(e)) return e.data as Record<string, any>; } };
    await meet(seller.gw.agent, id, x => buyer.gw.agent.answerMeeting(x, q => q.escrow === id));
    expect((await buyer.gw.agent.deals.fact(id, 'received')).ok).toBe(true);
    await Promise.all([buyer, seller].map(p => event(p, e => e.kind === 'escrow.closed' && e.data.agreement === id)));
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s0 + 150_000);

    const c = await fileClaim(buyer.gw.agent, { deal: id, role: 'seller', amount: 60_000, statement: 'The shutter was <b>glued</b>, the listing said it works', url: seller.url });
    const got = await event(seller, e => e.kind === 'claim.received');
    expect(got).toMatchObject({ claim: c.id, agreement: id, state: 'to_answer', amount: 60_000, what: { title: 'Film camera' }, their_words: expect.stringContaining('glued') });
    expect(claimsSection(seller.gw)).not.toContain('<b>glued');                 // seen without any AI, and somebody else's words are only text
    expect(claimsSection(buyer.gw)).toBe('');

    const run = (nm: string, a: Record<string, unknown>) => coreTools(seller.gw, new HitBook()).find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
    const ask = await run('accord_claim_answer', { claim: c.id, text: 'It worked at the meeting, the buyer tried it', deposit: true });
    expect(ask.summary.deposit).toBe(got.deposit_to_secure);
    expect(seller.gw.agent.claims.get(c.id)!.answered).toBeUndefined();              // nothing goes out before the person agrees
    await seller.gw.decide(ask.confirmation, true);
    const done = await event(seller, e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === ask.confirmation);
    expect(done.result).toMatchObject({ state: 'answered', deposit: got.deposit_to_secure });
    const drawn = await buyer.gw.agent.drawnArbiter(c.id), arb = w.arbiters.find(x => x.a.did === drawn.did)!;
    expect(arb.a.case(c.id)!.evidence.map(e => e.text)).toContain('It worked at the meeting, the buyer tried it');
    await arb.a.rule(c.id, { amounts: { claimant: 40_000 }, reason: 'the defect was hidden; the camera is still worth something' });
    await event(seller, e => e.kind === 'escrow.closed' && e.data.agreement === c.id);
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s0 + 150_000 - 40_000);
    expect((await run('accord_claims_received', {}))[0]).toMatchObject({ claim: c.id, state: 'lost' });     // lost and paid
    await expect(run('accord_claim_answer', { claim: c.id, text: 'more', deposit: false })).rejects.toThrow('the claim is over');
  });

  test('the seller has moved: the claim finds them at the new address, and nobody can move them instead', async () => {
    const seller = await w.person('Nina', 'D-1570', 100_000), buyer = await w.person('Egor', 'D-1580', 500_000);
    const l = await post(seller, 'Record player'), peer = { did: seller.gw.agent.did, url: seller.url }, old = seller.url;
    const { id } = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    const closed = [buyer, seller].map(async p => { let seq = 0; for (;;) { const e = await p.gw.nextEvent(seq); seq = e.seq; if (e.kind === 'escrow.closed' && (e.data as { agreement: string }).agreement === id) return; } });
    await meet(seller.gw.agent, id, x => buyer.gw.agent.answerMeeting(x, q => q.escrow === id));
    await buyer.gw.agent.deals.fact(id, 'received');
    await Promise.all(closed);
    const dir = seller.gw.dir;
    seller.srv.stop(true); seller.gw.agent.close();

    const c = await fileClaim(buyer.gw.agent, { deal: id, role: 'seller', amount: 10_000, statement: 'It does not turn', url: old });
    const drawn = await buyer.gw.agent.drawnArbiter(c.id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a;
    // somebody who knows the quote says "I have moved": it is about themselves only
    const liar = generateKeyPair(), quotes = (buyer.gw.agent.deals.agreement(id)!.offer.terms as { arbiter_quotes: { id: string; issuer: string }[] }).arbiter_quotes.filter(q => q.issuer === arb.did).map(q => q.id);
    const move = (body: object) => request(new HttpChannel(drawn.url!), liar, createEnvelope(liar, { to: arb.did, type: MT_MOVED, body: body as Json }), MT_MOVED);
    expect((await move({ url: buyer.url, quotes: [...quotes, '../../keys', 'A'.repeat(22)] })).body).toEqual({ known: 1 });
    await expect(move({ url: 'file:///etc/passwd', quotes })).rejects.toThrow('url');
    const waits = arb.case(c.id)!.claim!, DAY = 86_400_000;
    expect(waits.told).toBeNull();
    expect((Date.parse(waits.answer_until) - Date.now()) / DAY).toBeCloseTo(14, 1);          // so long the arbiter tries to reach the seller
    await expect(arb.rule(c.id, { amounts: { claimant: 10_000 }, reason: 'silent' })).rejects.toThrow('may answer until');

    seller.gw = await Gateway.open(dir);
    seller.srv = await startGateway(seller.gw, { port: 0, chain: w.chain, spheres: [boardSphere({ chain: w.chain })] });
    seller.url = seller.srv.url;
    expect(seller.url).not.toBe(old);
    let seq = 0; for (;;) { const e = await seller.gw.nextEvent(seq); seq = e.seq; if (e.kind === 'claim.received') { expect(e.data).toMatchObject({ claim: c.id, state: 'to_answer' }); break; } }
    // and the time for the answer runs from now, not from when the claim was made
    expect((Date.parse(seller.gw.agent.claims.get(c.id)!.answer_until) - Date.now()) / DAY).toBeCloseTo(3, 1);
    await seller.gw.agent.whereabouts.at(seller.url);
    expect(seller.gw.agent.whereabouts.pending()).not.toContain(arb.did);
  });

  test('the seller has moved: the board shows the listing with the new address, and it can be bought; a board that was off learns it when it is back', async () => {
    const seller = await w.person('Rita', 'D-1590', 100_000), buyer = await w.person('Yan', 'D-1595', 500_000), me = seller.gw.agent.did;
    const l = await post(seller, 'Barometer'), old = seller.url, dir = seller.gw.dir;
    expect(seller.gw.agent.registrations()[w.boardRef.did]).toEqual({ disclose: ['human', 'anchor_board'] });
    seller.srv.stop(true); seller.gw.agent.close();

    seller.gw = await Gateway.open(dir);
    // the board is out of reach at the first attempt
    const real = seller.gw.agent.registerAt.bind(seller.gw.agent);
    let tries = 0;
    seller.gw.agent.registerAt = (...a) => ++tries === 1 ? Promise.reject(new Error('fetch failed')) : real(...a);
    const told = new Promise<void>(res => { const off = w.board.ix.onReceipt(r => { if (r.author === me) { off(); res(); } }); });
    seller.srv = await startGateway(seller.gw, { port: 0, chain: w.chain, spheres: [boardSphere({ chain: w.chain })] });
    seller.url = seller.srv.url;
    expect(seller.url).not.toBe(old);
    await step('the board learns the new address', told);
    expect(tries).toBe(2);

    const [hit] = await visible(buyer, 'barometer');
    expect(hit).toMatchObject({ author: me, url: seller.url + '/' });
    const peer = { did: me, url: seller.url };
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    expect(mySales(seller.gw.agent).map(d => d.id)).toContain(deal.id);
  });

  test('haggling: the seller\'s AI answers by itself under the person\'s rule — a counter-price, the last price; the purchase is at the haggled price', async () => {
    const sel = await w.person('Zoya', 'D-2400', 100_000), buy = await w.person('Oleg', 'D-2500', 500_000);
    const peer = { did: sel.gw.agent.did, url: sel.url };
    // without a haggling rule — the listing price
    const plain = await post(sel, 'Desk globe');
    const q0 = await quoteListing(buy.gw.agent, peer, plain.code, 'direct', { offer: 100_000 });
    expect(q0.terms.bargain?.answer).toBe('no_haggle');
    expect(q0.terms.what.price.amount).toBe(150_000);
    // the rule: not below 1,600 ₽, two counter-prices; the floor does not get into the listing
    const l = await postListing(sel.gw.agent, w.boardRef, { title: 'Electric scooter', price: { amount: 200_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: sel.url, haggle: { floor: 160_000, rounds: 2 } });
    expect(JSON.stringify(l.record.body)).not.toContain('160000');
    const tools = boardTools({ chain: w.chain })(buy.gw, new HitBook());
    const run = (nm: string, x: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(x) as Promise<Record<string, any>>;
    const offer = (await run('board_search', { text: 'scooter' })).items[0].offers[0];
    expect(offer.haggle).toBe(true);
    let seq = sel.gw.lastSeq();
    const answers = [];
    for (let i = 0; i < 3; i++) { const r = await run('board_offer', { hit: offer.id, price: 150_000 }); answers.push([r.answer, r.price.amount]); }
    expect(answers).toEqual([['counter', 175_000], ['counter', 162_500], ['last', 162_500]]);
    // the human seller learns about every offer by an event
    const seen = [];
    while (seen.length < 3) { const e = await step('the board.offer event at the seller', sel.gw.nextEvent(seq)); seq = e.seq; if (e.kind === 'board.offer') seen.push((e.data as { offered: number }).offered); }
    expect(seen).toEqual([150_000, 150_000, 150_000]);
    // the purchase follows the seller's last answer
    const b0 = w.bal(buy.gw.agent.party);
    const ask = await run('board_buy', { hit: offer.id });
    expect(ask.summary.what.price.amount).toBe(162_500);
    await buy.gw.decide(ask.confirmation, true);
    let bseq = 0, bought: any;
    for (;;) { const e = await step('the purchase after confirmation', buy.gw.nextEvent(bseq), 80_000); bseq = e.seq; const d = e.data as { id?: string; result?: any; error?: string }; if ((e.kind === 'action.done' || e.kind === 'action.failed') && d.id === ask.confirmation) { expect(d.error ?? null).toBeNull(); bought = d.result; break; } }
    await step('locking the price', buy.gw.agent.party!.wallet.waitUntil(() => w.bal(buy.gw.agent.party) === b0 - 162_500));
    expect(w.bal(buy.gw.agent.party)).toBe(b0 - 162_500);
    expect(mySales(sel.gw.agent).map(d => d.id)).toContain(bought.agreement);
  });
});

describe('classifieds board: auction (ADR 0084)', () => {
  test('a person sells by auction: sealed bids, the winner buys with a safe deal at their price, the winner\'s bid deposit is credited towards the price, whoever does not open loses theirs', async () => {
    const seller = await w.person('Auction-seller', 'D-990', 100_000);
    const [ira, kim, lev] = await Promise.all([['Auction-Ira', 'D-991'], ['Auction-Kim', 'D-992'], ['Auction-Lev', 'D-993']].map(([n, d]) => w.person(n!, d!, 500_000)));
    const r = await post(seller, 'Vintage film camera', { deals: ['safe'] });
    expect(r.accepted).toBe(true);
    const lot = await startAuction(seller.gw.agent, w.boardRef, r.code, { chains: [w.chain.did], min_price: 100_000, deposit: 10_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 });
    const sellerRef = { did: seller.gw.agent.did, url: seller.url };
    // it cannot be bought before the result
    await expect(quoteListing(ira!.gw.agent, sellerRef, r.code)).rejects.toThrow('by auction');
    await Promise.all([seller, ira, kim, lev].map(p => p!.gw.agent.party!.idle()));
    const [s0, i0, k0, l0] = [seller, ira, kim, lev].map(p => w.bal(p!.gw.agent.party));
    const outcomes = new Map<string, BidOutcome>();
    const done = new Promise<void>(res => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) res(); }));
    const bid = async (p: Person, amount: number, reveal = true) => {
      const a = p.gw.agent;
      return placeBid(a, await quoteLot(a, { organizer: sellerRef.did, url: sellerRef.url, lot }), { amount, chain: w.chain, arbiters: { trusted: (await a.trust()).arbiters().map(x => ({ did: x.did, url: x.url })) }, reveal });
    };
    const iraBid = await bid(ira!, 180_000), kimBid = await bid(kim!, 150_000);
    await bid(lev!, 300_000, false);                                   // did not open — the bid deposit goes to the seller
    await done;
    expect(outcomes.get(iraBid)).toMatchObject({ ok: true, won: true, price: 180_000 });
    expect(outcomes.get(kimBid)).toMatchObject({ ok: true, won: false });
    await expect(quoteListing(kim!.gw.agent, sellerRef, r.code, 'safe', { auction: lot })).rejects.toThrow('won by another');
    const q = await quoteListing(ira!.gw.agent, sellerRef, r.code, 'safe', { auction: lot, credit: 10_000 });
    expect(q.terms.what.price.amount).toBe(170_000);                   // the bid deposit is credited towards the price
    const sale = await buyListing(ira!.gw.agent, sellerRef, q, { chain: w.chain });
    await meet(seller.gw.agent, sale.id, l => ira!.gw.agent.answerMeeting(l, x => x.escrow === sale.id));
    await ira!.gw.agent.deals.fact(sale.id, 'received');
    const wait = (p: Person, v: number) => p.gw.agent.party!.wallet.waitUntil(() => w.bal(p.gw.agent.party) === v);
    await Promise.all([wait(ira!, i0 - 180_000), wait(kim!, k0), wait(lev!, l0 - 10_000), wait(seller, s0 + 180_000 + 10_000)]);
    expect([w.bal(ira!.gw.agent.party), w.bal(kim!.gw.agent.party), w.bal(lev!.gw.agent.party), w.bal(seller.gw.agent.party)]).toEqual([i0 - 180_000, k0, l0 - 10_000, s0 + 190_000]);
    for (const p of [ira, kim, lev]) stopBidTimers(p!.gw.agent);
  });
});

describe('board: the seller is disconnected', () => {
  test('the buyer opened a dispute while the seller\'s agent was disconnected: after connecting — the arbiter\'s fee is put up by itself, once', async () => {
    const seller = await w.person('Timur', 'D-3400', 100_000), buyer = await w.person('Vika', 'D-3500', 500_000);
    const l = await post(seller, 'Espresso machine');
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    await meet(seller.gw.agent, deal.id as HashId, x => buyer.gw.agent.answerMeeting(x, q => q.escrow === deal.id));
    const s1 = w.bal(seller.gw.agent.party);
    seller.gw.agent.disconnectChain();
    await disputeSale(buyer.gw.agent, deal.id, 'Does not hold pressure');
    await buyer.gw.agent.party!.idle();
    const fee = deal.arbiter_fee!;
    const own = (p: NonNullable<Agent['party']>) => (p.deal(deal.id)?.lines ?? []).filter(x => x?.funder === 'seller');
    const party = await seller.gw.agent.connectChain(w.chain);
    await new Promise<void>(r => { const check = () => { if (own(party).length) r(); }; party.on(check); check(); });
    expect(own(party)).toHaveLength(1);
    await party.wallet.waitUntil(() => w.bal(party) === s1 - fee);
    seller.gw.agent.disconnectChain();
    const again = await seller.gw.agent.connectChain(w.chain);
    await Bun.sleep(1_000); await again.idle();
    expect(own(again)).toHaveLength(1);
    expect(w.bal(again)).toBe(s1 - fee);
  });

  test('sale by power of attorney: a son sells his mother\'s item — the power of attorney is in his acceptance, the money goes to the mother; revoked — no sale', async () => {
    const mom = await w.person('Ksenia', 'D-3000', 0), son = await w.person('Fyodor', 'D-3100', 100_000), buyer = await w.person('Elvira', 'D-3200', 500_000);
    const power = mom.gw.agent.grantPower(son.gw.agent.did, { profiles: ['board'], roles: ['seller'] }, { ttlMs: 86_400_000 });
    expect(await son.gw.agent.acceptPower(power)).toBe(true);
    await expect(postListing(son.gw.agent, w.boardRef, { title: 'Someone else\'s', price: { amount: 1000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: son.url, for: { principal: buyer.gw.agent.did, pay_to: buyer.gw.agent.payTo() } })).rejects.toThrow('no valid power of attorney');
    // the same listing on behalf of the mother: the money goes to her address
    const l2 = await postListing(son.gw.agent, w.boardRef, { title: 'Sideboard', price: { amount: 150_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: son.url, for: { principal: mom.gw.agent.did, pay_to: mom.gw.agent.payTo() } });
    expect(saleFor(son.gw.agent, l2.code)?.principal).toBe(mom.gw.agent.did);
    const peer = { did: son.gw.agent.did, url: son.url };
    const q = await quoteListing(buyer.gw.agent, peer, l2.code, 'safe');
    expect(q.terms.for).toBe(mom.gw.agent.did);
    const deal = await buyListing(buyer.gw.agent, peer, q, { chain: w.chain });
    const ag = buyer.gw.agent.deals.agreement(deal.id)!;
    expect(principalsOf(ag)).toEqual({ seller: mom.gw.agent.did });
    const s0 = w.bal(son.gw.agent.party);
    await meet(son.gw.agent, deal.id as HashId, x => buyer.gw.agent.answerMeeting(x, z => z.escrow === deal.id));
    expect((await buyer.gw.agent.deals.fact(deal.id as HashId, 'received')).ok).toBe(true);
    await mom.gw.agent.party!.wallet.waitUntil(() => w.bal(mom.gw.agent.party) === 150_000);
    expect(w.bal(son.gw.agent.party)).toBe(s0);
    // the mother revoked the power of attorney — the buyer sees the revocation in the network and does not conclude
    expect((await mom.gw.agent.revokePower(power.document.id)).ok).toBe(true);
    const l3 = await postListing(son.gw.agent, w.boardRef, { title: 'Chest of drawers', price: { amount: 90_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: son.url, for: { principal: mom.gw.agent.did, pay_to: mom.gw.agent.payTo() } }).catch(() => null);
    // refused already at the quote if the son's agent has heard of the revocation by then
    if (l3) await expect((async () => buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l3.code, 'safe'), { chain: w.chain }))()).rejects.toThrow('revoked');
    else throw new Error('the listing was not posted');
  });
});
