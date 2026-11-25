// Сквозные сценарии «цифровые подписки» (media/v0, ADR 0017): онлайн-кино (подписка и прокат), музыка (покупка
// трека навсегда), канал (закрытые посты), продление в конце периода без участия человека, отмена, подорожание.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { request, createEnvelope, HttpChannel, holderProofFromQr, type Json } from '../../aox-core/src/index.ts';
import type { Agent } from '../../aox-agent/src/index.ts';
import { subscribe, cancelSubscription, purchase, play, readPosts, onRenewalProblem, subscription, fieldsOf } from '../../aox-agent/examples/media/media.ts';
import { ACCESS_TYPE } from '../../aox-agent/examples/media/profile.ts';
import { startMediaWorld, type MediaWorld } from '../src/media-world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let w: MediaWorld;
// сутки мира — 2 с: подписка на 3 дня — 6 с; ключ канала меняется каждые 2 дня — 4 с; прокат 48 ч — 4 с
beforeAll(async () => {
  w = await startMediaWorld({ dir: new URL('../.test-data/media/', import.meta.url).pathname, tune: (k, f) => {
    if (k === 'video') f.plans[0]!.period_days = 3;
    if (k === 'channel') { f.plans[0]!.period_days = 3; f.key_epoch_days = 2; }
  } });
}, 180_000);
afterAll(() => w?.stop());
const accesses = (a: Agent) => a.documents.list(ACCESS_TYPE);

describe('цифровые подписки', () => {
  test('онлайн-кино: подписка — каталог; новинка не входит — напрокат; прокат кончился — не смотришь', async () => {
    const ira = await w.person('Ира', 1_000_000);
    await subscribe(ira, w.svc.video.ref, 'base', { chain: w.chain, maxPrice: 50_000 });
    expect((await play(ira, w.svc.video.ref, 'f-river')).content).toContain('Тихая река');
    await expect(play(ira, w.svc.video.ref, 'f-new')).rejects.toThrow(/не входит/);
    const rent = await purchase(ira, w.svc.video.ref, { item: 'f-new' }, { chain: w.chain });
    expect(fieldsOf(rent.access).kind).toBe('rental');
    expect((await play(ira, w.svc.video.ref, 'f-new')).content).toContain('Новинка');
    cancelSubscription(ira, w.svc.video.ref.did);
    await sleep(Date.parse(fieldsOf(rent.access).until) - Date.now() + 300);
    await expect(play(ira, w.svc.video.ref, 'f-new')).rejects.toThrow();
  });

  test('подписка продлевается сама ровно в конце периода; отменил — следующего периода нет, доступ кончается', async () => {
    const oleg = await w.person('Олег', 1_000_000);
    const provider = w.svc.video.org.node.party!;
    await Promise.all([oleg.party!.idle(), provider.idle()]);
    const p0 = w.bal(provider);
    await subscribe(oleg, w.svc.video.ref, 'base', { chain: w.chain, maxPrice: 50_000 });
    const until1 = subscription(oleg, w.svc.video.ref.did)!.until;
    // агент продлит сам по сроку: ждём второй документ доступа — событие выдачи у агента
    await new Promise<void>(res => { const off = oleg.party!.on(e => { if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued' && accesses(oleg).length >= 1) { off(); res(); } }); });
    await sleep(500);
    await oleg.fetchDocuments(w.svc.video.ref.did, w.svc.video.ref.url);
    const all = accesses(oleg).map(fieldsOf).sort((a, b) => a.from.localeCompare(b.from));
    expect(all).toHaveLength(2);
    expect(all[1]!.from).toBe(until1);                                   // встык к прошлому периоду
    cancelSubscription(oleg, w.svc.video.ref.did);
    await Promise.race([provider.wallet.waitUntil(() => w.bal(provider) === p0 + 2 * 39_900), sleep(15_000)]);
    expect(w.bal(provider)).toBe(p0 + 2 * 39_900);
    await sleep(Date.parse(all[1]!.until) - Date.now() + 500);
    expect(accesses(oleg)).toHaveLength(2);                              // третьего периода нет
    await expect(play(oleg, w.svc.video.ref, 'f-river')).rejects.toThrow();
  });

  test('музыка: трек навсегда — без подписки; другой трек — нет; пересланный чужой код не работает', async () => {
    const anya = await w.person('Аня', 500_000), kolya = await w.person('Коля', 0);
    const buy = await purchase(anya, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain });
    expect(fieldsOf(buy.access).kind).toBe('purchase');
    expect((await play(anya, w.svc.music.ref, 't-morning')).content).toContain('Утро');
    await expect(play(anya, w.svc.music.ref, 't-road')).rejects.toThrow(/не входит/);
    // Аня переслала свой код Коле: код выписан Ане — Коле сервис не отдаст
    const code = holderProofFromQr(anya.holderCode(buy.access.document.id, anya.did));
    await expect(request(new HttpChannel(w.svc.music.ref.url), kolya.keys, createEnvelope(kolya.keys, { to: w.svc.music.ref.did, type: 'media.play', body: { item: 't-morning', proof: code as unknown as Json } }), 'media.play')).rejects.toThrow(/не вам/);
  });

  test('канал: посты зашифрованы в открытом журнале; подписчику открыт архив; после конца подписки новые посты не открываются, старые — да', async () => {
    const ch = w.svc.channel.s;
    await ch.post('Первый пост: только для подписчиков');
    const lena = await w.person('Лена', 500_000), stranger = await w.person('Прохожий', 0);
    const sub = await subscribe(lena, w.svc.channel.ref, 'channel', { chain: w.chain, maxPrice: 50_000 });
    cancelSubscription(lena, w.svc.channel.ref.did);
    expect((await readPosts(lena, w.svc.channel.ref)).map(p => p.text)).toEqual(['Первый пост: только для подписчиков']);
    expect((await readPosts(stranger, w.svc.channel.ref)).map(p => p.text)).toEqual([null]);
    // ждём начала периода ключа, который целиком после конца подписки
    const epochMs = 2 * w.day_ms, until = Date.parse(fieldsOf(sub.access).until);
    await sleep(Math.ceil(until / epochMs) * epochMs - Date.now() + 200);
    await ch.post('Второй пост: подписка уже кончилась');
    expect((await readPosts(lena, w.svc.channel.ref)).map(p => p.text)).toEqual(['Первый пост: только для подписчиков', null]);
  });

  test('подорожание: агент сам не продлевает, а спрашивает человека', async () => {
    const max = await w.person('Макс', 500_000);
    const asked = new Promise<{ reason: string }>(r => { const off = onRenewalProblem(e => { if (e.service === w.svc.video.ref.did) { off(); r(e); } }); });
    await subscribe(max, w.svc.video.ref, 'base', { chain: w.chain, maxPrice: 40_000 });
    w.svc.video.s.setPrice('base', { amount: 45_000, currency: 'RUB' });
    expect((await asked).reason).toMatch(/выше согласия/);
    expect(subscription(max, w.svc.video.ref.did)!.active).toBe(false);
    expect(accesses(max)).toHaveLength(1);
  });
});
