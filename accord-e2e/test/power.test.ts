// A deal by power of attorney (spec 04 §Deal by power of attorney, ADR 0096) in the digital subscriptions sphere: a son buys
// music for his mother under her power of attorney — he pays and runs the deal, she has the access; the mother revokes the power — a new
// purchase fails at that very moment; a service without rules for checking powers of attorney does not accept such deals.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { POWER_TYPE } from '../../accord-core/src/index.ts';
import { purchaseFor, play, fieldsOf } from '../../accord-agent/examples/media/media.ts';
import { ACCESS_TYPE } from '../../accord-agent/examples/media/profile.ts';
import { startMediaWorld, type MediaWorld } from '../src/media-world.ts';
import { CUR } from '../src/world.ts';

let w: MediaWorld;
beforeAll(async () => { w = await startMediaWorld({ dir: new URL('../.test-data/power/', import.meta.url).pathname, day_ms: 5000 }); }, 180_000);
afterAll(() => w?.stop());
const DAY = 86_400_000;

describe('power of attorney', () => {
  test('the son buys his mother a track under her power of attorney: he pays, she has the access; the son has no access', async () => {
    const vera = await w.person('Vera', 0, { passport: true }), artem = await w.person('Artem', 500_000);
    const power = vera.grantPower(artem.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: 30 * DAY });
    expect(power.document.type).toBe(POWER_TYPE);
    expect(await vera.acceptPower(power)).toBe(false);                          // not issued to her
    expect(await artem.acceptPower(power)).toBe(true);
    const holder = vera.holderKey('media:from-son');                       // the key of the access holder is hers
    const a0 = artem.party!.wallet.balance(CUR);
    const r = await purchaseFor(artem, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: vera.did, holder });
    expect(artem.deals.agreement(r.id)!.offer.principals!.buyer!.principal).toBe(vera.did);
    await artem.party!.wallet.waitUntil(() => artem.party!.wallet.balance(CUR) === a0 - r.price.amount);
    expect(await vera.fetchDocuments(w.svc.music.ref.did, w.svc.music.ref.url)).toBe(1);
    const access = vera.documents.list(ACCESS_TYPE)[0]!;
    expect(access.document.holder).toBe(holder);
    expect(fieldsOf(access).item).toBe('t-morning');
    expect((await play(vera, w.svc.music.ref, 't-morning')).content).toContain('Morning');
    expect(artem.documents.list(ACCESS_TYPE)).toHaveLength(0);
    await expect(play(artem, w.svc.music.ref, 't-morning')).rejects.toThrow();
  });

  test('the power of attorney is not for this sphere — the representative\'s agent does not make the deal; a service without checking rules refuses', async () => {
    const nina = await w.person('Nina', 0, { passport: true }), lesha = await w.person('Lesha', 500_000);
    await lesha.acceptPower(nina.grantPower(lesha.did, { profiles: ['tickets'], roles: ['buyer'] }, { ttlMs: DAY }));
    await expect(purchaseFor(lesha, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: nina.did, holder: nina.holderKey('m') })).rejects.toThrow('no valid power of attorney');
    await lesha.acceptPower(nina.grantPower(lesha.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY }));
    // the online cinema in this world does not check powers of attorney — and does not accept deals under them
    await expect(purchaseFor(lesha, w.svc.video.ref, { item: 'f-new' }, { chain: w.chain, principal: nina.did, holder: nina.holderKey('v') })).rejects.toThrow('not accepted');
  });

  test('the mother revoked the power of attorney in the network — the son\'s next purchase fails at once, no money is locked', async () => {
    const olga = await w.person('Olga', 0, { passport: true }), kirill = await w.person('Kirill', 500_000);
    const p = olga.grantPower(kirill.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY });
    await kirill.acceptPower(p);
    await purchaseFor(kirill, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: olga.did, holder: olga.holderKey('1') });
    expect((await olga.revokePower(p.document.id)).ok).toBe(true);
    await kirill.party!.idle();
    const k0 = kirill.party!.wallet.balance(CUR);
    await expect(purchaseFor(kirill, w.svc.music.ref, { item: 't-road' }, { chain: w.chain, principal: olga.did, holder: olga.holderKey('2') })).rejects.toThrow('revoked');
    expect(kirill.party!.wallet.balance(CUR)).toBe(k0);
  });

  test('allowance: the mother sets aside an amount for her son, he pays for her purchases from it; not beyond the remainder; she closed it — the remainder came back', async () => {
    const galina = await w.person('Galina', 200_000, { passport: true }), denis = await w.person('Denis', 0);
    await denis.acceptPower(galina.grantPower(denis.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY }));
    const escrow = await galina.openAllowance(denis.allowanceKey('mom'), { amount: 15_000, currency: CUR });
    denis.acceptAllowance(escrow, 'mom');
    await galina.party!.wallet.waitUntil(() => galina.party!.wallet.balance(CUR) === 185_000);
    await new Promise<void>(r => { const ok = () => denis.allowanceLeft(escrow) === 15_000; const off = denis.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    const r = await purchaseFor(denis, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: galina.did, holder: galina.holderKey('a'), allowance: escrow });
    expect(r.price.amount).toBe(9_900);
    expect(denis.party!.wallet.balance(CUR)).toBe(0);                          // the son did not spend his own money
    expect(await galina.fetchDocuments(w.svc.music.ref.did, w.svc.music.ref.url)).toBe(1);
    expect((await play(galina, w.svc.music.ref, 't-morning')).content).toContain('Morning');
    // the allowance has 5 100 — not enough for a second track
    await new Promise<void>(res => { const ok = () => denis.allowanceLeft(escrow) === 5_100; const off = denis.party!.on(() => { if (ok()) { off(); res(); } }); if (ok()) { off(); res(); } });
    await expect(purchaseFor(denis, w.svc.music.ref, { item: 't-road' }, { chain: w.chain, principal: galina.did, holder: galina.holderKey('b'), allowance: escrow })).rejects.toThrow('left in the allowance: 5100');
    expect((await galina.closeAllowance(escrow)).ok).toBe(true);
    await galina.party!.wallet.waitUntil(() => galina.party!.wallet.balance(CUR) === 200_000 - 9_900);
    expect(denis.party!.wallet.balance(CUR)).toBe(0);
  });

  test('revoking a power of attorney closes its allowance by itself — on the network event and after a restart of the principal\'s agent', async () => {
    const { ChainClient, documentRevokeBody } = await import('../../accord-chain/src/index.ts');
    const tamara = await w.person('Tamara', 100_000, { passport: true }), oleg = await w.person('Oleg', 0);
    const p1 = tamara.grantPower(oleg.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY });
    await oleg.acceptPower(p1);
    const a1 = await tamara.openAllowance(oleg.allowanceKey('1'), { amount: 20_000, currency: CUR, power: p1 });
    oleg.acceptAllowance(a1, '1');
    await new Promise<void>(r => { const ok = () => oleg.allowanceLeft(a1) === 20_000; const off = oleg.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    await purchaseFor(oleg, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: tamara.did, holder: tamara.holderKey('1'), allowance: a1 });
    // she revoked the power of attorney — the allowance closed by itself, the remaining 10 100 came back
    expect((await tamara.revokePower(p1.document.id)).ok).toBe(true);
    await tamara.party!.wallet.waitUntil(() => tamara.party!.wallet.balance(CUR) === 100_000 - 9_900);
    await expect(purchaseFor(oleg, w.svc.music.ref, { item: 't-road' }, { chain: w.chain, principal: tamara.did, holder: tamara.holderKey('2'), allowance: a1 })).rejects.toThrow();

    // a second power of attorney and allowance; Tamara's agent is offline when the power is revoked
    const p2 = tamara.grantPower(oleg.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY });
    await oleg.acceptPower(p2);
    const a2 = await tamara.openAllowance(oleg.allowanceKey('2'), { amount: 30_000, currency: CUR, power: p2 });
    await tamara.party!.wallet.waitUntil(() => tamara.party!.wallet.balance(CUR) === 90_100 - 30_000);
    tamara.disconnectChain();
    const c = await ChainClient.connect(w.chain.url, tamara.keys, w.chain.chain);
    expect((await c.send('document.revoke', documentRevokeBody(p2.document))).ok).toBe(true);
    c.close();
    await tamara.connectChain(w.chain);                                          // a single check at startup — and the closing
    await tamara.party!.wallet.waitUntil(() => tamara.party!.wallet.balance(CUR) === 90_100);
    void a2;
  });

  test('through the gateway: the son\'s AI accepts the mother\'s power of attorney and allowance bundle, buys for her out of it — the person confirms', async () => {
    const { Gateway, startGateway } = await import('../../accord-gateway/src/index.ts');
    const { HitBook, coreTools } = await import('../../accord-gateway/src/tools.ts');
    const { mediaTools } = await import('../../accord-gateway/examples/media/media.ts');
    const nina = await w.person('Rimma', 100_000, { passport: true });
    const gw = await Gateway.init(w.dir + 'gw-power');
    await gw.agent.addIndexer(w.mediaIndexer.ix.did, w.mediaIndexer.url);
    const srv = await startGateway(gw, { port: 0, chain: w.chain });
    try {
      const book = new HitBook();
      const tools = [...coreTools(gw, book), ...mediaTools({ chain: w.chain })(gw, book)];
      const run = async (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
      let seq = gw.lastSeq();
      const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (pred(e)) return e as any; } };
      const confirm = async (c: string) => { await gw.decide(c, true); const d = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === c); if (d.kind !== 'action.done') throw new Error(`action not completed: ${JSON.stringify(d.data)}`); return d.data.result; };
      // the bundle from the mother: the power of attorney, her address, keys for purchases
      const kit = nina.grantPowerKit(gw.agent.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY, holders: 2 });
      expect((await run('accord_power_accept', { kit })).held[0]).toMatchObject({ principal: nina.did, holders_left: 2 });
      const key = await run('accord_allowance_key', { ref: 'nina' });
      const escrow = await nina.openAllowance(key as never, { amount: 20_000, currency: CUR, power: kit.power });
      await run('accord_allowance_accept', { allowance: escrow, ref: 'nina', principal: nina.did });
      await new Promise<void>(r => { const ok = () => gw.agent.allowanceLeft(escrow) === 20_000; const off = gw.agent.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
      expect((await run('accord_powers', {})).allowances_held).toEqual([{ escrow, principal: nina.did, left: 20_000 }]);
      const item = book.put((await gw.agent.searchEverywhere({ schema: 'media', type: 'media.item', filters: [{ path: 'code', op: 'eq', value: 't-road' }] })).hits[0]!);
      await expect(run('media_buy', { hit: item, for_principal: w.verifier.did })).rejects.toThrow('no valid power of attorney');
      const ask = await run('media_buy', { hit: item, for_principal: nina.did, from_allowance: escrow });
      expect(ask.summary.for_principal).toBe(nina.did);
      const r = await confirm(ask.confirmation);
      expect(r.price.amount).toBe(9_900);
      expect(gw.agent.party!.wallet.balance(CUR)).toBe(0);
      expect(await nina.fetchDocuments(w.svc.music.ref.did, w.svc.music.ref.url)).toBe(1);
      expect((await run('accord_powers', {})).held[0].holders_left).toBe(1);
    } finally { srv.stop(true); gw.agent.close(); }
  });
});
