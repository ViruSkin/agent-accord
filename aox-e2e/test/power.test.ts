// Сделка по доверенности (spec 04 §Сделка по доверенности, ADR 0096) на сфере цифровых подписок: сын покупает
// матери музыку по её доверенности — платит и ведёт сделку он, доступ у неё; мать отзывает доверенность — новая
// покупка не проходит в тот же момент; сервис без правил проверки доверенностей таких сделок не принимает.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { POWER_TYPE } from '../../aox-core/src/index.ts';
import { purchaseFor, play, fieldsOf } from '../../aox-agent/examples/media/media.ts';
import { ACCESS_TYPE } from '../../aox-agent/examples/media/profile.ts';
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
    const { ChainClient, documentRevokeBody } = await import('../../aox-chain/src/index.ts');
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
});
