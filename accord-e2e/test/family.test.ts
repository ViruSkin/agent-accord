// A family as one party (joint purse, ADR 0127): common money of two adults and a child, purchases by the rules the
// network enforces, a common refrigerator, refunds. The purse itself (offline members, leaving) is in purse.test.ts.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(25_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { proximityPair, serveParticipant, type Did, type HashId, type Json, type PurseMember } from '../../accord-core/src/index.ts';
import { Agent, Device, fileClaim, type PurseQuestion } from '../../accord-agent/src/index.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { HitBook, coreTools } from '../../accord-gateway/src/tools.ts';
import { paidTo } from '../../accord-gateway/src/claims.ts';
import { bringBack, commerceTools, returnsSection } from '../../accord-gateway/examples/commerce/purchase.ts';
import { buy, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import { askReturn, startReturn, handBack } from '../../accord-agent/examples/commerce/returns.ts';
import { acceptReturnAtCounter, handOut } from '../../accord-node/examples/shop/shop-service.ts';
import { goodsForDevice } from '../../accord-agent/examples/commerce/device.ts';
import { familyCharter } from '../../accord-agent/examples/family/family.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8'));
const order = json('examples/commerce/order.json'), bulbs = json('examples/queries/warm-bulbs-near.json');
const DAY = 86_400_000, policy = { confirm_ms: 2000, handover_ms: 8_000, pickup_ms: 60_000 }, m = (amount: number) => ({ amount, currency: CUR });
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>, mom: Agent, dad: Agent, kid: Agent, fridge: Device, id: string, seq = 0;
const servers = new Map<Agent, ReturnType<typeof serveParticipant>>();
const urlOf = (a: Agent) => a === mom ? srv.url : `http://127.0.0.1:${servers.get(a)!.port}`;
const serve = (a: Agent, port = 0) => { servers.set(a, serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), log: a.log, port, hostname: '127.0.0.1' })); a.purses.online(urlOf(a)); };
const serveGran = (a: Agent) => { const s = serveParticipant({ keys: a.keys, handlers: a.onBehalf.handlers(), log: a.log, port: 0, hostname: '127.0.0.1' }); servers.set(a, s); a.onBehalf.online(`http://127.0.0.1:${s.port}`); };
const member = (name: string, a: Agent): PurseMember => ({ name, did: a.did, url: urlOf(a) });
const question = (a: Agent, text: string) => a.purses.until(() => a.purses.questions().find(q => q.title.includes(text))) as Promise<PurseQuestion>;
const left = (a: Agent, p = id) => a.purses.balance(p, CUR);
const leftIs = (a: Agent, v: number, p = id) => a.party!.purseWallet(p).waitUntil(() => left(a, p) === v);
/** The person on mom's page. */
const page = async (text: string, ok: boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (e.kind === 'confirmation.requested' && String((e.data as { title: string }).title).includes(text)) { await gw.decide((e.data as { id: string }).id, ok); return e.data as unknown as { title: string; details: Record<string, Json> }; } } };
const shopping = (a: Agent, quantity: number, title: string) => buy(a, { query: bulbs, quantity, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, fulfillment: 'pickup', policy, onBehalf: { purse: id, title } });

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/family/', import.meta.url).pathname, policy });
  gw = await Gateway.init(join(w.dir, 'mom'), { zone: order.zone, address: order.address }); mom = gw.agent;
  [dad, kid] = await Promise.all(['dad', 'kid'].map(n => Agent.init(join(w.dir, n)))) as [Agent, Agent];
  for (const [a, name] of [[mom, 'Mali'], [dad, 'Somchai'], [kid, 'Nok']] as const) {
    await a.applyCredential(w.verifier.did, w.verifierUrl, { name, birth_date: '1985-03-08' });
    const passport = a.awaitCredential(); await w.approveLast(); await passport;
    await a.addIndexer(w.indexers[0]!.ix.did, w.indexers[0]!.url); a.addAccreditor(w.accreditor.did, w.accreditorUrl);
  }
  srv = await startGateway(gw, { port: 0, chain: w.chain });
  for (const a of [dad, kid]) { await a.connectChain(w.chain); serve(a); }
  await w.accreditChain(w.verifier.did, ['verifier']);
  for (const a of [mom, dad, kid]) await a.enrollPassport();                 // operations on the network do not name them
  for (const a of [mom, dad]) { await w.mint(a.payTo(), 1_000_000); await a.party!.wallet.waitBalance(CUR, 1_000_000); }
  fridge = await Device.init(join(w.dir, 'fridge'), [goodsForDevice({ chain: w.chain, arbiters: w.buyerArbiters, policy })]);
  await fridge.agent.addIndexer(w.indexers[0]!.ix.did, w.indexers[0]!.url); fridge.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await fridge.start({ chain: w.chain, port: 0 });
}, 180_000);
afterAll(async () => { fridge?.stop(); srv?.stop(true); for (const s of servers.values()) s.stop(true); for (const a of [dad, kid]) a?.close(); w?.stop(); await shutdownZk(); });

describe('family', () => {
  test('mom proposes, everyone agrees on the same rules, the purse opens; both adults put money in', async () => {
    mom.purses.propose(familyCharter({ name: 'Home', adults: [member('Mali', mom), member('Somchai', dad)], children: [{ member: member('Nok', kid), pocket: m(5_000) }], freely: { max: m(60_000), per: { count: 3, ms: DAY } } }));
    for (const a of [dad, kid]) { const q = await question(a, 'invites you'); expect(JSON.stringify(q.details)).toContain('pocket money: Nok'); await a.purses.answer(q.id, true); }
    [id] = await Promise.all([mom, dad, kid].map(a => a.purses.until(() => a.purses.ids()[0]))) as [string];
    expect(new Set([mom, dad, kid].map(a => a.purses.ids()[0])).size).toBe(1);
    for (const [a, x] of [[mom, 300_000], [mom, 300_000], [dad, 300_000]] as const) expect((await a.purses.put(id, m(x))).error ?? '').toBe('');
    await Promise.all([mom, dad, kid].map(a => leftIs(a, 900_000)));
    await kid.purses.until(() => (kid.purses as any).s.purses[id].entries.length === 3);
    const v = await kid.purses.view(id);
    expect(v.members.map(x => x.put[CUR] ?? 0)).toEqual([600_000, 300_000, 0]);
  });

  test('mom buys within the everyday rule without asking; the others see it; not handed over in time — the money is back in the purse, claimed by whoever is online', async () => {
    const r = await shopping(mom, 2, 'bulbs'), price = (r.summary.total_max as { amount: number }).amount;
    expect(r.refusals ?? []).toEqual([]);
    expect(price).toBeLessThan(60_000);
    const e = await dad.purses.until(() => (dad.purses as any).s.purses[id].entries.find((x: { escrow?: string }) => x.escrow === r.agreementId));
    expect(e).toMatchObject({ by: mom.did, title: 'bulbs', amount: price, kind: 'spent' });
    expect(left(dad)).toBe(900_000 - price);
    srv.stop(true);                                                          // the one who bought is offline
    await Promise.all([dad, kid].map(a => leftIs(a, 900_000)));
    await dad.purses.until(() => e.outcome === 'returned');
    expect(dad.party!.wallet.balance(CUR)).toBe(700_000);
    gw = await Gateway.open(join(w.dir, 'mom')); mom = gw.agent; seq = 0;
    srv = await startGateway(gw, { port: 0, chain: w.chain });
    await leftIs(mom, 900_000);
    expect((await mom.purses.view(id)).unexplained).toBe(0);
    policy.handover_ms = DAY;                                                // no more refunds by the deadline
  });

  test('the child asks for more than the pocket money: the agreement is shown to the adults, one of them is enough; taking money out alone does not work', async () => {
    const buying = shopping(kid, 2, 'lamp for my room');
    const q = await question(dad, 'lamp for my room');
    expect(JSON.stringify(q.details)).toContain(w.shop.node.did);             // the parties of the signed agreement, not the child's words
    await dad.purses.answer(q.id, true);
    const lamps = await buying;
    expect(lamps.ok).toBe(true);
    bought = lamps.agreementId as HashId;
    const out = kid.purses.pay(id, kid.payTo(), m(50_000), 'a gift').then(() => 'paid', e => (e as Error).message);
    await dad.purses.answer((await question(dad, 'a gift')).id, false);
    expect(await Promise.race([out, Bun.sleep(300).then(() => 'waiting')])).toBe('waiting');      // mom may still agree
    await page('a gift', false);
    expect(await out).toContain('declined');
  });

  let bought: HashId;
  test('the child returns what was bought from the purse: the money goes back to the purse, not to the child (ADR 0139)', async () => {
    const shop = { did: w.shop.node.did, url: w.shop.url }, over = (e: string) => new Promise<void>(r => { const t = () => !!kid.party!.deal(e)?.closed; const off = kid.party!.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
    await w.shop.node.fact(bought, 'ready');
    const [a, b] = proximityPair();
    await Promise.all([kid.answerMeeting(a, () => true), handOut(w.shop.node, bought, b)]);
    await kid.deals.fact(bought, 'received');
    await over(bought);
    const before = left(kid), own = kid.party!.wallet.balance(CUR), o = await askReturn(kid, shop, bought), rid = await startReturn(kid, shop, bought, o, w.chain);
    await new Promise<void>(r => { const t = () => kid.party!.myLines(rid).length > 0; const off = kid.party!.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
    const [phone, counter] = proximityPair();
    await Promise.all([handBack(kid, rid, phone), acceptReturnAtCounter(w.shop.node, rid, counter)]);
    await leftIs(dad, before + o.refund.amount);
    expect(kid.party!.wallet.balance(CUR)).toBe(own);
  });

  test('mom buys for grandma from her allowance and returns a part; grandma sees the purchase and returns the rest herself (ADR 0147, 0148)', async () => {
    const gran = await Agent.init(join(w.dir, 'gran'));
    await gran.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Malee', birth_date: '1950-03-08' });
    const passport = gran.awaitCredential(); await w.approveLast(); await passport;
    await gran.connectChain(w.chain);
    await w.mint(gran.payTo(), 200_000); await gran.party!.wallet.waitBalance(CUR, 200_000);
    serveGran(gran); const told = new Promise<void>(r => { const off = gran.onBehalf.on(() => { queueMicrotask(() => off()); r(); }); });
    const seen = (a: { party: Agent['party'] }, ok: () => boolean) => new Promise<void>(r => { const t = () => { if (ok()) { off(); r(); } }, off = a.party!.on(t); t(); });
    const run = async (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
    const book = new HitBook(), tools = [...coreTools(gw, book), ...commerceTools({ chain: w.chain, arbiters: w.buyerArbiters, policy })(gw, book)];
    const approve = async (c: string) => { await gw.decide(c, true); for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; const d = e.data as any; if (e.kind.startsWith('action.') && d.id === c) { if (e.kind !== 'action.done') throw new Error(JSON.stringify(d)); return d.result; } } };

    const kit = gran.grantPowerKit(mom.did, { profiles: ['commerce'], roles: ['buyer'] }, { ttlMs: DAY });
    await run('accord_power_accept', { kit });
    const from = await gran.openAllowance(await run('accord_allowance_key', { ref: 'gran' }) as never, m(150_000));
    await run('accord_allowance_accept', { allowance: from, ref: 'gran', principal: gran.did });
    await seen(mom, () => mom.allowanceLeft(from) === 150_000);
    const own = mom.party!.wallet.balance(CUR), had = gran.party!.wallet.balance(CUR);
    const hit = book.put((await mom.searchEverywhere(bulbs)).hits.find(h => h.author === w.shop.node.did)!);
    await expect(run('commerce_prepare_purchase', { hit, quantity: 1, fulfillment: 'pickup', from_allowance: from })).rejects.toThrow('for its principal');
    const buying = await run('commerce_prepare_purchase', { hit, quantity: 2, fulfillment: 'pickup', for_principal: gran.did, from_allowance: from });
    const deal = (await approve(buying.confirmation)).agreementId as HashId;
    await seen(w.shop.node, () => !!w.shop.node.party!.deal(deal));
    await w.shop.node.fact(deal, 'ready');
    const [a, b] = proximityPair();
    await Promise.all([mom.answerMeeting(a, () => true), handOut(w.shop.node, deal, b)]);
    await mom.deals.fact(deal, 'received');
    await seen(mom, () => !!mom.party!.deal(deal)?.closed);

    await told;
    const known = await gran.onBehalf.terms(deal) as unknown as { goods: { items: { sku: string; quantity: number }[] } }, item = known.goods.items[0]!;
    expect(item.quantity).toBe(2);                                            // what was bought, not only for how much
    expect(gran.onBehalf.key(deal)!.did).toBe((mom.deals.agreement(deal)!.offer.terms as any).payment.keys.buyer);
    expect(gran.onBehalf.unexplained()).toEqual([]);

    const ask = await run('commerce_return', { agreement: deal, items: [{ sku: item.sku, quantity: 1 }] });
    expect(JSON.stringify(ask.summary.money_goes_to)).toContain(gran.did.slice(0, 16));   // the person sees whose money it is
    const rid = (await approve(ask.confirmation)).return as HashId;
    await seen(mom, () => mom.party!.myLines(rid).length > 0);
    expect(returnsSection(gw)).toContain(String(ask.summary.refund.amount / 100));
    const [phone, counter] = proximityPair(), taken = acceptReturnAtCounter(w.shop.node, rid, counter), back = bringBack(gw, phone);
    await page('Give the goods back', true);
    expect((await back)!.ok).toBe(true);
    expect(await taken).not.toBeNull();
    await gran.party!.wallet.waitUntil(() => gran.party!.wallet.balance(CUR) === had + ask.summary.refund.amount);
    await seen(mom, () => !!mom.party!.deal(rid)?.closed);
    expect(mom.party!.wallet.balance(CUR)).toBe(own);

    // the shop itself does not let the money go elsewhere, whoever asks
    const shop = { did: w.shop.node.did, url: gran.onBehalf.get(deal)!.urls[w.shop.node.did]! }, right = mom.backTo;
    mom.backTo = () => mom.payTo();
    await expect(startReturn(mom, shop, deal, await askReturn(mom, shop, deal), w.chain)).rejects.toThrow('the address in the purchase');
    mom.backTo = right;
    await expect(dad.deals.requestQuote(shop.did, shop.url, { return_of: deal })).rejects.toThrow('no such purchase');
    await gran.party!.wallet.flush();
    const before = gran.party!.wallet.balance(CUR), o = await askReturn(gran, shop, deal), last = await startReturn(gran, shop, deal, o, w.chain);
    await seen(gran, () => gran.party!.myLines(last).length > 0);
    const [hers, till] = proximityPair();
    await Promise.all([handBack(gran, last, hers), acceptReturnAtCounter(w.shop.node, last, till)]);
    await gran.party!.wallet.waitUntil(() => gran.party!.wallet.balance(CUR) === before + o.refund.amount);
    gran.close();
  }, 90_000);

  test('a common refrigerator: its allowance is from the purse, what is left goes back there', async () => {
    const before = left(mom), rules = { until: new Date(Date.now() + 30 * DAY).toISOString(), otherwise: 'refuse' as const, rules: [{ name: 'everyday', service: 'commerce', mode: 'auto' as const, max: m(50_000), limits: [{ per_ms: DAY, count: 3 }] }] };
    await gw.devices.grant(fridge.pairing(), 'Refrigerator', rules, m(50_000), id);
    await leftIs(mom, before - 50_000);
    fridge.need({ id: 'n1', service: 'commerce', want: { filters: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }], quantity: 1 } as unknown as Record<string, Json> });
    const done = await fridge.until('n1');
    expect(done).toMatchObject({ state: 'done' });
    await w.shop.node.fact(done.agreement as HashId, 'handed_over');                  // otherwise the order is cancelled by its deadline and the money comes back
    const own = mom.party!.wallet.balance(CUR);
    await gw.devices.revoke(fridge.agent.did);
    await leftIs(kid, before - done.amount!.amount);
    expect(mom.party!.wallet.balance(CUR)).toBe(own);

    // everybody in the family sees what it has bought; the key of the deal is only for the adults (ADR 0150), at once: each could have paid this sum alone (ADR 0154)
    const about = (a: Agent, ok: () => unknown) => new Promise<void>(r => { const off = a.onBehalf.on(t), net = a.party!.on(t); function t() { if (ok()) { queueMicrotask(() => { off(); net(); }); r(); } } t(); });
    const dealId = done.agreement as HashId;
    await Promise.all([dad, kid].map(a => about(a, () => a.onBehalf.get(dealId))));
    await dad.purses.until(() => dad.onBehalf.key(dealId) ?? undefined);
    expect(kid.onBehalf.key(dealId)).toBeNull(); expect(() => kid.acting(dealId)).toThrow('those who decide');
    for (const a of [dad, kid]) { expect((await a.onBehalf.terms(dealId) as any).goods.items[0].quantity).toBe(1); }
    const [courier, near] = proximityPair(), [cosign] = await Promise.all([w.carrier.node.meet(done.agreement as HashId, courier, { with: 'buyer' }), dad.answerMeeting(near, () => true)]);   // the refrigerator cannot open the door, dad can
    expect((await w.carrier.node.fact(done.agreement as HashId, 'delivered', { cosign: cosign as unknown as Json })).ok).toBe(true);
    expect((await dad.deals.fact(dealId, 'received')).ok).toBe(true);
    // dad returns what it has bought, though it is mom who has connected it: the money goes to the purse (ADR 0149, 0150)
    const bought = mom.onBehalf.get(dealId)!, buyer = (bought.agreement.offer.terms as any).payment.pay_to.buyer, shop = { did: w.shop.node.did, url: dad.onBehalf.get(dealId)!.urls[w.shop.node.did]! };
    expect(buyer).toEqual(mom.purses.address(id));
    expect(paidTo(gw, dealId)).toEqual({ money_goes_to: 'the joint purse "Home"' });
    await new Promise<void>(r => { const t = () => { if (w.shop.node.party!.deal(dealId)?.closed) { off(); r(); } }, off = w.shop.node.party!.on(t); t(); });
    await dad.purses.until(() => dad.onBehalf.key(dealId) ?? undefined);
    await expect(askReturn(kid, shop, dealId)).rejects.toThrow('those who decide in the purse');
    const right = dad.acting(dealId)!;
    await expect(kid.deals.requestQuote(shop.did, shop.url, { return_of: dealId, acting: right })).rejects.toThrow('no such purchase');   // the right is dad's, not whoever's
    const cash = dad.party!.wallet.balance(CUR), o = await askReturn(dad, shop, dealId), rid = await startReturn(dad, shop, dealId, o, w.chain), [phone, till] = proximityPair();
    await new Promise<void>(r => { const t = () => { if (dad.party!.myLines(rid).length) { off(); r(); } }, off = dad.party!.on(t); t(); });
    await Promise.all([handBack(dad, rid, phone), acceptReturnAtCounter(w.shop.node, rid, till)]);
    await leftIs(kid, before - done.amount!.amount + o.refund.amount);
    expect(dad.party!.wallet.balance(CUR)).toBe(cash);
    expect(mom.party!.wallet.balance(CUR)).toBe(own);

    // he can complain too, and the others know of it; a child cannot
    await expect(fileClaim(kid, { deal: dealId, role: 'seller', amount: 1_000, statement: 'broken' })).rejects.toThrow('those who decide in the purse');
    // the fee is from the purse, by its rules: today's purchases without asking are used up, so mom has to agree (ADR 0151)
    const had = left(dad), paper = { deal: dealId, role: 'seller', amount: 1_000, statement: 'it came broken', url: shop.url };
    await expect(fileClaim(dad, { ...paper, from: { purse: 'another' } })).rejects.toThrow('its own purchase');
    const asked = page('the fee of the arbiter', true), claim = await fileClaim(dad, { ...paper, from: { purse: id } });
    await asked;
    expect(claim.case.status).toBe('open');
    await about(mom, () => mom.onBehalf.get(claim.id)?.claim);
    const { fee } = await new Promise<{ fee: number }>(r => { const off = w.shop.node.claims.on(c => { if (c.id === claim.id) { queueMicrotask(() => off()); r(c); } }); });
    await leftIs(mom, had - fee);
    const line = await kid.purses.until(() => (kid.purses as any).s.purses[id].entries.find((e: { escrow?: string }) => e.escrow === claim.id));
    expect(line).toMatchObject({ title: 'claim: the fee of the arbiter', deal: { claim_about: dealId, ruled_money_goes_to: 'this purse' } });
    await w.shop.node.claims.answer(claim.id, { text: 'it was whole', deposit: true });
    await w.arbiters[0]!.a.rule(claim.id, { amounts: { claimant: 1_000 + fee }, reason: 'broken' });
    await leftIs(kid, had + 1_000);                                          // the ruled sum and the fee
    expect(dad.party!.wallet.balance(CUR)).toBe(cash);
  }, 90_000);

  test('what the refrigerator has ordered does not come, mom is away: dad opens a dispute, the deposit is from the purse, all the money comes back there (ADR 0154)', async () => {
    const before = left(dad), own = dad.party!.wallet.balance(CUR), arb = w.arbiters[0]!.a;
    const rules = { until: new Date(Date.now() + 30 * DAY).toISOString(), otherwise: 'refuse' as const, rules: [{ name: 'everyday', service: 'commerce', mode: 'auto' as const, max: m(50_000), limits: [{ per_ms: DAY, count: 3 }] }] };
    const given = question(dad, 'Refrigerator');                             // today's purchases without asking are used up
    const grant = gw.devices.grant(fridge.pairing(), 'Refrigerator', rules, m(50_000), id);
    await dad.purses.answer((await given).id, true); await grant;
    fridge.need({ id: 'n2', service: 'commerce', want: { filters: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }], quantity: 1 } as unknown as Record<string, Json> });
    const done = await fridge.until('n2'), deal = done.agreement as HashId;
    expect(done).toMatchObject({ state: 'done' });
    await w.shop.node.fact(deal, 'handed_over');
    await gw.devices.revoke(fridge.agent.did);
    await dad.purses.until(() => dad.onBehalf.key(deal) ?? undefined);
    expect((await dad.deals.fact(deal, 'disputed', { reason: 'nothing has come' })).ok).toBe(true);
    const asked = page('the fee of the arbiter', true), d = await disputeDeposit(dad, deal);
    await asked;
    expect(d.ok).toBe(true);
    expect(await dad.openDispute(deal, 'nothing has come')).toMatchObject({ status: 'open', opened_by: dad.did });
    await arb.rule(deal, { amounts: { seller: 0, carrier: 0 }, forfeit: ['carrier'], reason: 'lost on the way' });
    await leftIs(kid, before);
    expect(dad.party!.wallet.balance(CUR)).toBe(own);
  }, 90_000);
});
