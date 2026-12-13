// Сквозные сценарии сферы «связь» (ADR 0075, профиль telecom/v0): поиск тарифа по зоне (в чужой стране — местный
// оператор), лицензия оператора, подключение — профиль eSIM документом у абонента, двусторонний замер скорости, простои,
// счёт периода с компенсацией за часы без гарантии (агент платит сам, пересчитав счёт), честное использование только
// по записям расхода, возражение по счётчику устройства, окончание с актом и компенсацией из залога оператора.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { hashId, type HashId, type Json } from '../../aox-core/src/index.ts';
import type { Party, DealEvent } from '../../aox-chain/src/index.ts';
import type { Agent, Hit } from '../../aox-agent/src/index.ts';
import type { Operator } from '../../aox-node/examples/telecom/operator-service.ts';
import { quotePlan, signPlan, measure, contract, ownBill, endService, simOf, onTelecom, usageSeen, deviceCounted, stopTelecom, setCap, signConnect, fetchAct, type TelecomNotice } from '../../aox-agent/examples/telecom/telecom.ts';
import { proximityPair } from '../../aox-core/src/index.ts';
import { overageOf, usageChainErrors, signUsage, type TelecomPlan } from '../../aox-node/examples/telecom/profile.ts';
import { startTelecomWorld, CUR, type TelecomWorld } from '../src/telecom-world.ts';

const timing = { activate_ms: 20_000, claim_ms: 3_000, hour_ms: 1_000 };
const PERIOD = 20_000, FEE = 300_000, PER_HOUR = 20_000;
const plan = (code: string, zone: string, x: Partial<TelecomPlan> = {}): TelecomPlan => ({ code, kind: 'mobile', zone, period_ms: PERIOD, fee: { amount: FEE, currency: CUR },
  speed: { down_mbps: 300, up_mbps: 50 }, priority: 'standard', guarantee: { min_down_mbps: 50, min_up_mbps: 10, min_signal: -105, free_hours: 1, per_hour: { amount: PER_HOUR, currency: CUR } }, ...x });
let w: TelecomWorld, me: Agent, andaman: Operator, siberia: Operator, pirate: Operator, wave: Operator, fiber: Operator;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const notice = (pred: (n: TelecomNotice) => boolean) => new Promise<TelecomNotice>(r => { const off = onTelecom(n => { if (pred(n)) { off(); r(n); } }); });
// пакет 1000 МБ, сверх — 100 за МБ, лимит перерасхода до 50 000; другая зона, чтобы не смешивать с безлимитом
const PACK = plan('TH-PACK', 'TH-BKK', { allowances: { data_mb: 1_000 }, overage: { data_mb: 100 }, max_cap: 50_000 });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function find(zone: string): Promise<Hit[]> {
  const { hits } = await me.searchEverywhere({ schema: 'telecom', type: 'telecom.plan', filters: [{ path: 'zone', op: 'eq', value: zone }] });
  return hits;
}
/** Подключиться к тарифу: договор, залог оператора, факт activated и профиль eSIM у абонента. */
async function connect(code: string, zone: string, area: string, o: { number?: string; autopay?: boolean; cap?: number } = {}) {
  const hit = (await find(zone)).find(h => (h.record.body as { code: string }).code === code)!;
  const c = await quotePlan(me, hit, { area, arbiters: w.arbiters });
  const id = await signPlan(me, c, { chain: w.chain, autopay: o.autopay ?? true, ...(o.number ? { number: o.number } : {}), ...(o.cap !== undefined ? { cap: o.cap } : {}) });
  return { id, c };
}

beforeAll(async () => {
  w = await startTelecomWorld({ dir: new URL('../.test-data/telecom/', import.meta.url).pathname, timing });
  andaman = await w.addOperator('Andaman Mobile', { country: 'TH', plans: [plan('TH-UNL-300', 'TH-PKT'), plan('TH-FAIR', 'TH-PKT', { fair_use: { after_gb: 1, down_mbps: 5 }, guarantee: { min_down_mbps: 20, min_up_mbps: 5, free_hours: 1, per_hour: { amount: PER_HOUR, currency: CUR } } })] });
  siberia = await w.addOperator('Siberia Tel', { country: 'RU', plans: [plan('RU-UNL-100', 'RU-NSK', { speed: { down_mbps: 100, up_mbps: 20 } })] });
  pirate = await w.addOperator('Cheap SIM', { country: 'TH', licensed: false, plans: [plan('TH-CHEAP', 'TH-PKT', { fee: { amount: 10_000, currency: CUR } })] });
  wave = await w.addOperator('Phuket Wave', { country: 'TH', plans: [plan('TH-WAVE', 'TH-PKT', { speed: { down_mbps: 500, up_mbps: 100 } }), PACK] });
  fiber = await w.addOperator('Phuket Fiber', { country: 'TH', kind: 'home', plans: [plan('TH-HOME-1G', 'TH-PKT', { kind: 'home', speed: { down_mbps: 1000, up_mbps: 500 }, guarantee: { min_down_mbps: 500, min_up_mbps: 200, free_hours: 2, per_hour: { amount: PER_HOUR, currency: CUR } } })] });
  me = await w.addSubscriber('Анна', 20_000_000);
}, 300_000);
afterAll(() => { if (me) stopTelecom(me); w?.stop(); });

describe('связь: безлимит со скоростью', () => {
  test('приехав на Пхукет, агент находит местные тарифы по зоне; оператор без лицензии связи — отказ', async () => {
    const th = await find('TH-PKT');
    expect(th.map(h => (h.record.body as { code: string }).code).sort()).toEqual(['TH-CHEAP', 'TH-FAIR', 'TH-HOME-1G', 'TH-UNL-300', 'TH-WAVE']);
    expect(th.every(h => (h.record.body as { unlimited: boolean }).unlimited)).toBe(true);
    expect((await find('RU-NSK')).map(h => h.author)).toEqual([siberia.did]);
    const cheap = th.find(h => h.author === pirate.did)!;
    await expect(quotePlan(me, cheap, { area: 'PKT-PATONG', arbiters: w.arbiters })).rejects.toThrow('лицензии связи');
  });

  let id: HashId;
  test('подключение: профиль eSIM — документ у абонента, данные активации открываются только ключом устройства', async () => {
    const got = notice(n => n.kind === 'sim');
    ({ id } = await connect('TH-UNL-300', 'TH-PKT', 'PKT-PATONG'));
    expect((await got).agreement).toBe(id);
    const sim = simOf(me, id)!;
    expect(sim.document.type).toBe('telecom.sim');
    expect(sim.document.holder).toBe(me.did);
    expect(andaman.deal(id)!.paid).toEqual([0]);
  });

  test('медленный замер (подписи обеих сторон) и простой — часы без гарантии; в следующем периоде агент платит меньше', async () => {
    // перегруженная сота: точка замера видит 12 Мбит/с при хорошем сигнале — ниже гарантии 50
    andaman.setNetwork('PKT-PATONG', { down_mbps: 12, signal: -85 });
    const slow = await measure(me, id, 'down', 11);
    expect(slow.result.mbps).toBe(12);
    // замер в подвале (сигнал хуже порога) гарантию не нарушает
    andaman.setNetwork('PKT-PATONG', { down_mbps: 3, signal: -118 });
    await sleep(1_100);
    await measure(me, id, 'down');
    andaman.setNetwork('PKT-PATONG', null);
    // простой участка: запись в журнале оператора, агенту — по потоку
    const o = await andaman.outageStart(['PKT-PATONG', 'PKT-KATA']);
    await sleep(2_100);
    await andaman.outageEnd(o);
    await sleep(300);
    const c = contract(me, id)!;
    expect(c.outages.find(x => x.id === o)?.to).toBeTruthy();
    const mine = ownBill(me, id, 1);
    expect(mine.hours.length).toBeGreaterThanOrEqual(3);
    expect(mine.compensation).toBe(Math.min(FEE, (mine.hours.length - 1) * PER_HOUR));
    // платёж за период 2 — разовым триггером в начале периода; счёт оператора совпал со своим
    const paid = when(andaman.node.party!, e => e.kind === 'line' && (andaman.node.deals().deal(e.escrow as HashId)?.agreement.offer.terms as { period?: number } | undefined)?.period === 1);
    const ev = await paid;
    expect(ev.line!.opening!.cap).toBe(FEE - mine.compensation);
    expect(andaman.deal(id)!.bills[1]).toEqual(mine);
  });

  test('подделка: замер с чужой подписью устройства или изменённой скоростью оператор не принимает', async () => {
    const m = await measure(me, id, 'up');
    const c = contract(me, id)!;
    const { request, createEnvelope, HttpChannel } = await import('../../aox-core/src/index.ts');
    const forged = { result: { ...m.result, mbps: 1 }, device: m.device };
    const r = await request(new HttpChannel(c.url), me.keys, createEnvelope(me.keys, { to: c.operator, type: 'telecom.probe.claim', body: { agreement: id, results: [forged] } as unknown as Json }), 'telecom.probe.claimed');
    expect((r.body as { accepted: string[] }).accepted).toEqual([]);
  });

  test('окончание: акт с компенсацией за последний период — агент сверил и подтвердил; компенсация из залога оператора', async () => {
    andaman.setNetwork('PKT-PATONG', { down_mbps: 8 });
    await measure(me, id, 'down'); await sleep(1_100); await measure(me, id, 'down');
    andaman.setNetwork('PKT-PATONG', null);
    const before = me.party!.wallet.balance(CUR);
    const accepted = notice(n => n.agreement === id && n.kind === 'closing');
    await endService(me, id);
    const n = await accepted;
    expect(n.detail).toContain('акт принят');
    const k = Number((me.party!.deal(id)!.facts.find(f => f.event === 'closing')!.data as { period: number }).period);
    const comp = ownBill(me, id, k + 1).compensation;
    expect(comp).toBeGreaterThan(0);
    await Promise.race([me.party!.wallet.waitUntil(() => me.party!.wallet.balance(CUR) >= before + comp), sleep(40_000)]);
    expect(me.party!.wallet.balance(CUR)).toBe(before + comp);
    expect(andaman.deal(id)!.closed).toBe(true);
  });
});

describe('связь: честное использование и двусторонний счётчик', () => {
  let id: HashId;
  test('снизить скорость — только по записям расхода: до порога медленный замер нарушает гарантию, после — нет', async () => {
    const got = notice(n => n.kind === 'sim');
    ({ id } = await connect('TH-FAIR', 'TH-PKT', 'PKT-KATA'));
    await got;
    expect(andaman.throttled(id)).toBe(false);
    const fu = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail.startsWith('fair_use'));
    const recs = andaman.use(id, 'data', 1_200_000_000);   // 1,2 ГБ — порциями по 100 МБ
    expect(recs.length).toBe(12);
    await usageSeen(me, id, recs.at(-1)!.seq);
    await fu;
    expect(andaman.throttled(id)).toBe(true);
    const m = await measure(me, id, 'down');
    expect(m.result.mbps).toBe(5);
    const c = contract(me, id)!;
    expect(c.acks.every(a => a.ok)).toBe(true);
    expect(usageChainErrors(andaman.did, c.usage)).toEqual([]);
    // замер на скорости честного использования — не час без гарантии
    expect(ownBill(me, id, 1).hours).toEqual([]);
  });

  test('счётчик устройства насчитал меньше — возражение со своим числом', async () => {
    const k = Math.floor((Date.now() - Date.parse(contract(me, id)!.from)) / PERIOD);
    const total = contract(me, id)!.usage.filter(r => r.period === k && r.meter === 'data').reduce((s, r) => s + r.amount, 0);
    deviceCounted(id, k, 'data', total + 50_000_000);   // устройство видит на 50 МБ меньше, чем будет в записи
    const [r] = andaman.use(id, 'data', 100_000_000);
    await usageSeen(me, id, r!.seq);
    const ack = contract(me, id)!.acks.find(a => a.seq === r!.seq)!;
    expect(ack.ok).toBe(false);
    expect(ack.own).toBe(total + 50_000_000);
    expect(andaman.deal(id)!.acks.some(a => a.seq === r!.seq && !a.ok)).toBe(true);
  });

  test('перерасход по пакету: оспоренное — по устройству с допуском, не больше лимита; цепочку записей не подделать', () => {
    const p = plan('PACK', 'TH-PKT', { allowances: { data_mb: 1_000 }, overage: { data_mb: 100 }, max_cap: 50_000 });
    const keys = andaman.node.keys;
    let prev: string | null = null;
    const recs = [600e6, 600e6, 300e6].map((amount, seq, a) => { const r = signUsage(keys, { agreement: 'x', period: 0, seq, meter: 'data', amount, total: a.slice(0, seq + 1).reduce((s, v) => s + v, 0), prev, at: new Date().toISOString() }); prev = hashId(r as unknown as Json); return r; });
    expect(usageChainErrors(andaman.did, recs)).toEqual([]);
    expect(usageChainErrors(andaman.did, [recs[0]!, recs[2]!])).not.toEqual([]);   // выкинутая запись видна
    const acks = [{ agreement: 'x', seq: 0, record: '', ok: true }, { agreement: 'x', seq: 1, record: '', ok: true }, { agreement: 'x', seq: 2, record: '', ok: false, own: 1_300e6 }];
    // итог 1500 МБ, устройство 1300 МБ, допуск 2 % → 1326 МБ; сверх 1000 — 326 МБ × 100
    expect(overageOf(p, { cap: 50_000, tolerance_bp: 200, period: 0, usage: recs, acks })).toBe(32_600);
    expect(overageOf(p, { cap: 10_000, tolerance_bp: 200, period: 0, usage: recs, acks })).toBe(10_000);
    expect(overageOf(plan('U', 'TH-PKT'), { cap: 50_000, tolerance_bp: 200, period: 0, usage: recs, acks })).toBe(0);
  });
});

describe('связь: лимит перерасхода', () => {
  test('дойдя до лимита, оператор не даёт сверх пакета и шлёт порог; человек поднял лимит — снова', async () => {
    const got = notice(n => n.kind === 'sim');
    const { id } = await connect('TH-PACK', 'TH-BKK', 'BKK-SILOM', { autopay: false, cap: 20_000 });
    await got;
    const allow = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'allowance:data');
    const capped = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'cap:data');
    // 1500 МБ просят, а дать можно 1000 пакета и 200 МБ на 20 000 лимита
    const recs = wave.use(id, 'data', 1_500_000_000);
    expect(recs.length).toBe(12);
    expect(recs.at(-1)!.total).toBe(1_200_000_000);
    await Promise.all([allow, capped]);
    expect(wave.use(id, 'data', 100_000_000)).toEqual([]);
    await usageSeen(me, id, recs.at(-1)!.seq);
    await setCap(me, id, 50_000);
    const capped2 = notice(n => n.agreement === id && n.kind === 'threshold' && n.detail === 'cap:data');
    const more = wave.use(id, 'data', 500_000_000);
    expect(more.at(-1)!.total).toBe(1_500_000_000);
    await capped2;
    await usageSeen(me, id, more.at(-1)!.seq);
    const d = wave.deal(id)!;
    expect(overageOf(PACK, { cap: d.cap, tolerance_bp: 200, period: recs[0]!.period, usage: d.usage, acks: d.acks })).toBe(50_000);
    await expect(setCap(me, id, 60_000)).rejects.toThrow('max_cap');
  });
});

describe('связь: номер у абонента и интернет на дом', () => {
  test('номер от реестра нумерации: новый оператор принимает его без согласия прежнего; поддельный и чужой страны — нет', async () => {
    const num = w.issueNumber(me.did, '+66 81 234 5678', 'TH');
    const forged = w.issueNumber(me.did, '+66 80 000 0000', 'TH', true);
    const ru = w.issueNumber(me.did, '+7 913 000 0000', 'RU');
    expect(me.documents.add([num, forged, ru])).toBe(3);
    const got = notice(n => n.kind === 'sim');
    const { id: a } = await connect('TH-UNL-300', 'TH-PKT', 'PKT-KARON', { number: num.document.id, autopay: false });
    await got;
    expect(me.documents.fields(simOf(me, a)!.document.id).number).toBe('+66 81 234 5678');
    expect(andaman.deal(a)!.number).toBe('+66 81 234 5678');
    // переход: договор с другим оператором и тот же номер; прежний договор ещё идёт, а прежнего оператора не спрашивают
    const got2 = notice(n => n.kind === 'sim');
    const { id: b } = await connect('TH-WAVE', 'TH-PKT', 'PKT-KARON', { number: num.document.id, autopay: false });
    await got2;
    expect(me.documents.fields(simOf(me, b)!.document.id).number).toBe('+66 81 234 5678');
    expect(wave.deal(b)!.number).toBe('+66 81 234 5678');
    await expect(connect('TH-WAVE', 'TH-PKT', 'PKT-KARON', { number: forged.document.id, autopay: false })).rejects.toThrow('реестром нумерации');
    await expect(connect('TH-WAVE', 'TH-PKT', 'PKT-KARON', { number: ru.document.id, autopay: false })).rejects.toThrow('другой страны');
  });

  test('интернет на дом: первый период — оператору только после акта мастера и встречи абонента под этот акт', async () => {
    const dep = when(fiber.node.party!, e => e.kind === 'deposit' && e.change.role === 'operator');
    const { id } = await connect('TH-HOME-1G', 'TH-PKT', 'PKT-RAWAI-H7', { autopay: false });
    await dep;
    expect(fiber.deal(id)!.act).toBeUndefined();
    expect(simOf(me, id)).toBeNull();
    const act = fiber.connectAct(id, { photos: ['sha256:' + 'ab'.repeat(32), 'sha256:' + 'cd'.repeat(32)] });
    expect((await fetchAct(me, id)).pending).toEqual(act);
    // акт на другой адрес устройство абонента не подтвердит
    const [, phone0] = proximityPair();
    await expect(signConnect(me, id, { ...act, area: 'PKT-PATONG' }, phone0)).rejects.toThrow('этого адреса');
    const on = notice(n => n.agreement === id && n.kind === 'activated');
    const released = Promise.race([when(fiber.node.party!, e => e.escrow === id && e.kind === 'released'), sleep(60_000).then(() => null)]);
    const [door, phone] = proximityPair();
    const [r, t] = await Promise.all([fiber.connect(id, act, door), signConnect(me, id, act, phone)]);
    expect(t).not.toBeNull();
    expect(r.ok).toBe(true);
    await on;
    expect(fiber.deal(id)!.act).toEqual(act);
    expect(await released).not.toBeNull();
  });
});
