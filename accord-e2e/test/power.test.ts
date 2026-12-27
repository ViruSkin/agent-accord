// Сделка по доверенности (spec 04 §Сделка по доверенности, ADR 0096) на сфере цифровых подписок: сын покупает
// матери музыку по её доверенности — платит и ведёт сделку он, доступ у неё; мать отзывает доверенность — новая
// покупка не проходит в тот же момент; сервис без правил проверки доверенностей таких сделок не принимает.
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

describe('доверенность', () => {
  test('сын покупает матери трек по её доверенности: платит он, доступ у неё; у сына доступа нет', async () => {
    const vera = await w.person('Вера', 0, { passport: true }), artem = await w.person('Артём', 500_000);
    const power = vera.grantPower(artem.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: 30 * DAY });
    expect(power.document.type).toBe(POWER_TYPE);
    expect(vera.acceptPower(power)).toBe(false);                          // выдана не ей
    expect(artem.acceptPower(power)).toBe(true);
    const holder = vera.holderKey('media:от-сына');                       // ключ владельца доступа — её
    const a0 = artem.party!.wallet.balance(CUR);
    const r = await purchaseFor(artem, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: vera.did, holder });
    expect(artem.deals.agreement(r.id)!.offer.principals!.buyer!.principal).toBe(vera.did);
    await artem.party!.wallet.waitUntil(() => artem.party!.wallet.balance(CUR) === a0 - r.price.amount);
    expect(await vera.fetchDocuments(w.svc.music.ref.did, w.svc.music.ref.url)).toBe(1);
    const access = vera.documents.list(ACCESS_TYPE)[0]!;
    expect(access.document.holder).toBe(holder);
    expect(fieldsOf(access).item).toBe('t-morning');
    expect((await play(vera, w.svc.music.ref, 't-morning')).content).toContain('Утро');
    expect(artem.documents.list(ACCESS_TYPE)).toHaveLength(0);
    await expect(play(artem, w.svc.music.ref, 't-morning')).rejects.toThrow();
  });

  test('доверенность не на эту сферу — агент представителя сделку не составит; сервис без правил проверки — отказ', async () => {
    const nina = await w.person('Нина', 0, { passport: true }), lesha = await w.person('Лёша', 500_000);
    lesha.acceptPower(nina.grantPower(lesha.did, { profiles: ['tickets'], roles: ['buyer'] }, { ttlMs: DAY }));
    await expect(purchaseFor(lesha, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: nina.did, holder: nina.holderKey('m') })).rejects.toThrow('нет действующей доверенности');
    lesha.acceptPower(nina.grantPower(lesha.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY }));
    // онлайн-кино в этом мире доверенностей не проверяет — и сделок по ним не принимает
    await expect(purchaseFor(lesha, w.svc.video.ref, { item: 'f-new' }, { chain: w.chain, principal: nina.did, holder: nina.holderKey('v') })).rejects.toThrow('не принимаем');
  });

  test('мать отозвала доверенность в сети — следующая покупка сына не проходит сразу, деньги не заблокированы', async () => {
    const olga = await w.person('Ольга', 0, { passport: true }), kirill = await w.person('Кирилл', 500_000);
    const p = olga.grantPower(kirill.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY });
    kirill.acceptPower(p);
    await purchaseFor(kirill, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: olga.did, holder: olga.holderKey('1') });
    expect((await olga.revokePower(p.document.id)).ok).toBe(true);
    await kirill.party!.idle();
    const k0 = kirill.party!.wallet.balance(CUR);
    await expect(purchaseFor(kirill, w.svc.music.ref, { item: 't-road' }, { chain: w.chain, principal: olga.did, holder: olga.holderKey('2') })).rejects.toThrow('отозвана');
    expect(kirill.party!.wallet.balance(CUR)).toBe(k0);
  });

  test('средства по доверенности: мать кладёт сумму на сына, он платит из неё за её покупки; сверх остатка — нет; закрыла — остаток вернулся', async () => {
    const galina = await w.person('Галина', 200_000, { passport: true }), denis = await w.person('Денис', 0);
    denis.acceptPower(galina.grantPower(denis.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY }));
    const escrow = await galina.openAllowance(denis.allowanceKey('мама'), { amount: 15_000, currency: CUR });
    denis.acceptAllowance(escrow, 'мама');
    await galina.party!.wallet.waitUntil(() => galina.party!.wallet.balance(CUR) === 185_000);
    await new Promise<void>(r => { const ok = () => denis.allowanceLeft(escrow) === 15_000; const off = denis.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    const r = await purchaseFor(denis, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: galina.did, holder: galina.holderKey('a'), allowance: escrow });
    expect(r.price.amount).toBe(9_900);
    expect(denis.party!.wallet.balance(CUR)).toBe(0);                          // свои деньги сын не тратил
    expect(await galina.fetchDocuments(w.svc.music.ref.did, w.svc.music.ref.url)).toBe(1);
    expect((await play(galina, w.svc.music.ref, 't-morning')).content).toContain('Утро');
    // в средствах 5 100 — на второй трек не хватит
    await new Promise<void>(res => { const ok = () => denis.allowanceLeft(escrow) === 5_100; const off = denis.party!.on(() => { if (ok()) { off(); res(); } }); if (ok()) { off(); res(); } });
    await expect(purchaseFor(denis, w.svc.music.ref, { item: 't-road' }, { chain: w.chain, principal: galina.did, holder: galina.holderKey('b'), allowance: escrow })).rejects.toThrow('осталось 5100');
    expect((await galina.closeAllowance(escrow)).ok).toBe(true);
    await galina.party!.wallet.waitUntil(() => galina.party!.wallet.balance(CUR) === 200_000 - 9_900);
    expect(denis.party!.wallet.balance(CUR)).toBe(0);
  });

  test('отзыв доверенности закрывает средства под неё сам — по событию сети и после перезапуска агента доверителя', async () => {
    const { ChainClient, documentRevokeBody } = await import('../../accord-chain/src/index.ts');
    const tamara = await w.person('Тамара', 100_000, { passport: true }), oleg = await w.person('Олег', 0);
    const p1 = tamara.grantPower(oleg.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY });
    oleg.acceptPower(p1);
    const a1 = await tamara.openAllowance(oleg.allowanceKey('1'), { amount: 20_000, currency: CUR, power: p1 });
    oleg.acceptAllowance(a1, '1');
    await new Promise<void>(r => { const ok = () => oleg.allowanceLeft(a1) === 20_000; const off = oleg.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    await purchaseFor(oleg, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain, principal: tamara.did, holder: tamara.holderKey('1'), allowance: a1 });
    // отозвала доверенность — средства закрылись сами, остаток 10 100 вернулся
    expect((await tamara.revokePower(p1.document.id)).ok).toBe(true);
    await tamara.party!.wallet.waitUntil(() => tamara.party!.wallet.balance(CUR) === 100_000 - 9_900);
    await expect(purchaseFor(oleg, w.svc.music.ref, { item: 't-road' }, { chain: w.chain, principal: tamara.did, holder: tamara.holderKey('2'), allowance: a1 })).rejects.toThrow();

    // вторая доверенность и средства; агент Тамары не на связи, когда доверенность отзывают
    const p2 = tamara.grantPower(oleg.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY });
    oleg.acceptPower(p2);
    const a2 = await tamara.openAllowance(oleg.allowanceKey('2'), { amount: 30_000, currency: CUR, power: p2 });
    await tamara.party!.wallet.waitUntil(() => tamara.party!.wallet.balance(CUR) === 90_100 - 30_000);
    tamara.disconnectChain();
    const c = await ChainClient.connect(w.chain.url, tamara.keys, w.chain.chain);
    expect((await c.send('document.revoke', documentRevokeBody(p2.document))).ok).toBe(true);
    c.close();
    await tamara.connectChain(w.chain);                                          // разовая проверка при запуске — и закрытие
    await tamara.party!.wallet.waitUntil(() => tamara.party!.wallet.balance(CUR) === 90_100);
    void a2;
  });

  test('через шлюз: ИИ сына принимает набор доверенности и средства матери, покупает ей из них — человек подтверждает', async () => {
    const { Gateway, startGateway } = await import('../../accord-gateway/src/index.ts');
    const { HitBook, coreTools } = await import('../../accord-gateway/src/tools.ts');
    const { mediaTools } = await import('../../accord-gateway/examples/media/media.ts');
    const nina = await w.person('Римма', 100_000, { passport: true });
    const gw = await Gateway.init(w.dir + 'gw-power');
    await gw.agent.addIndexer(w.mediaIndexer.ix.did, w.mediaIndexer.url);
    const srv = await startGateway(gw, { port: 0, chain: w.chain });
    try {
      const book = new HitBook();
      const tools = [...coreTools(gw, book), ...mediaTools({ chain: w.chain })(gw, book)];
      const run = async (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
      let seq = gw.lastSeq();
      const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (pred(e)) return e as any; } };
      const confirm = async (c: string) => { await gw.decide(c, true); const d = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === c); if (d.kind !== 'action.done') throw new Error(`действие не выполнено: ${JSON.stringify(d.data)}`); return d.data.result; };
      // набор от матери: доверенность, её адрес, ключи для покупок
      const kit = nina.grantPowerKit(gw.agent.did, { profiles: ['media'], roles: ['buyer'] }, { ttlMs: DAY, holders: 2 });
      expect((await run('accord_power_accept', { kit })).held[0]).toMatchObject({ principal: nina.did, holders_left: 2 });
      const key = await run('accord_allowance_key', { ref: 'nina' });
      const escrow = await nina.openAllowance(key as never, { amount: 20_000, currency: CUR, power: kit.power });
      await run('accord_allowance_accept', { allowance: escrow, ref: 'nina', principal: nina.did });
      await new Promise<void>(r => { const ok = () => gw.agent.allowanceLeft(escrow) === 20_000; const off = gw.agent.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
      expect((await run('accord_powers', {})).allowances_held).toEqual([{ escrow, principal: nina.did, left: 20_000 }]);
      const item = book.put((await gw.agent.searchEverywhere({ schema: 'media', type: 'media.item', filters: [{ path: 'code', op: 'eq', value: 't-road' }] })).hits[0]!);
      await expect(run('media_buy', { hit: item, for_principal: w.verifier.did })).rejects.toThrow('нет действующей доверенности');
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
