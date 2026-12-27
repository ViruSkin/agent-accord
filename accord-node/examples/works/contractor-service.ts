// Пример узла исполнителя работ (ADR 0036, профиль works/v0): мастер на дом или удалённый исполнитель. Смета этапами
// по запросу, допуск к работам — в паспорте, согласие только по плану профиля с арбитром по жребию, гарантия платы
// арбитру, акт каждого этапа с фото или файлами, сдача этапа, остановка работы. Длинная работа (больше 4 этапов):
// первая сделка держит строку продолжения, заказчик переносит её в сделку продолжения, которую мы называем фактом
// continue (ADR 0094) — вся сумма заблокирована с начала.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, offerId, AccordError, replyTo, toB64u, blobId, selectDisclosures, type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { nodeBidder } from '../../src/auction.ts';
import type { Bidder } from 'accord-core';
import { PROFILE, MAX_STAGES, LONG_HEAD, nextMax, continueTerms, TRADES, PERMIT, DEFAULT_FEE_CAP, contractPlan, arbiterPayout, earnestOk, stageLines, samePlan, checkWorksArbiter, actHash, ev, pricesOk, scaleTo, type TenderAbout,
  type Trade, type Stage, type Act, type Money, type ContractorQuoteTerms, type PricePart, type WorksPayment } from './profile.ts';

/** Смета: этапы с ценой и сроком в днях. null — такую работу не берём. Своя у каждого исполнителя (пример — в тестах). */
export type Estimate = (req: { trade: Trade; job: string }) => { title: string; price: Money; days: number; on_site?: boolean }[] | null;

export interface ContractorOptions {
  chains: Did[];
  trades: Trade[];
  estimate: Estimate;
  /** Доверенные аккредиторы — арбитры (живой список). */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Длина дня (в тестах — секунды), запас к сроку этапа, срок проверки этапа заказчиком. */
  day_ms?: number; grace_ms?: number; accept_ms?: number;
  /** Гарантия после сдачи (ADR 0042): дни гарантии, дни на исправление, удержание с последнего этапа в базисных пунктах. */
  warranty?: { days: number; fix_days: number; bp: number };
  /** Согласны на предварительный договор (ADR 0079): задаток — доля первого этапа, дни до остатка и до встречного задатка. */
  earnest?: { bp: number; due_days: number; counter_days: number };
  log?: (s: string) => void;
}

/** Что исполнитель хранит о сделке: этапы, акты и файлы результата. */
interface DealFile { trade: Trade; stages: Stage[]; acts: (Act | null)[]; files: Record<string, string>; earnest?: number; paid?: boolean }

export class Contractor {
  private readonly paidFns = new Map<string, (() => void)[]>();
  /** Работа оплачена (остаток внесён) — можно начинать: событие, а не опрос. */
  whenFunded(id: HashId): Promise<void> {
    if (this.funded(id)) return Promise.resolve();
    return new Promise(r => this.paidFns.set(id, [...(this.paidFns.get(id) ?? []), r]));
  }
  private markPaid(id: string, d: DealFile) { this.saveDeal(id, { ...d, paid: true }); for (const f of this.paidFns.get(id) ?? []) f(); this.paidFns.delete(id); }
  constructor(readonly node: Node, readonly opts: ContractorOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'works'); }
  private get day() { return this.opts.day_ms ?? 86_400_000; }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeFileSync(join(this.dDir, `${id.replace(':', '-')}.json`), JSON.stringify(d, null, 2) + '\n'); }

  private bidderX: Bidder | null = null;
  /** Участник обратных торгов (ADR 0084): узел ставит цену своей работы. */
  get bidder(): Bidder { return this.bidderX ??= nodeBidder(this.node); }
  /**
   * Ставка на тендер заказчика: работа из лота — наша (вид работ, допуск, смета есть); цена по умолчанию — наша смета,
   * не выше потолка заказчика.
   */
  async bidTender(o: { organizer: Did; url: string; lot: string; chain: { did: Did; url: string }; arbiters: { trusted: { did: Did; url: string }[] }; amount?: number }) {
    const c = await this.bidder.quoteLot(o);
    const a = c.terms.lot.about as unknown as TenderAbout | undefined;
    if (!c.terms.lot.reverse || !a || !this.opts.trades.includes(a.trade) || !this.permitted(a.trade)) throw new Error('это не тендер на наши работы');
    const est = this.opts.estimate({ trade: a.trade, job: a.job });
    if (!est?.length) throw new Error('по такому описанию смету не составить');
    const amount = o.amount ?? est.reduce((s, x) => s + x.price.amount, 0);
    const id = await this.bidder.place(c, { amount, chain: o.chain, arbiters: o.arbiters });
    writeFileSync(this.tendersFile, JSON.stringify({ ...this.tenders(), [o.lot]: a }, null, 2) + '\n');
    return id;
  }
  private get tendersFile() { return join(this.dDir, 'tenders.json'); }
  /** Работа по каждому тендеру, на который мы ставили. */
  private tenders(): Record<string, TenderAbout> { return existsSync(this.tendersFile) ? JSON.parse(readFileSync(this.tendersFile, 'utf8')) : {};
  }

  /** Допуск к работе — в нашем паспорте: без него работу по допуску не берём. */
  private permitted(trade: Trade): boolean {
    const p = PERMIT[trade];
    return !p || !!this.node.credentialState()?.disclosures?.some(d => d.name === p && d.value === true);
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { trade?: unknown; job?: unknown; change_of?: unknown; preliminary?: unknown; lot?: unknown; continues?: unknown };
        // продолжение длинной работы: этапы и цены — из первой сделки, только её заказчику, пока она не закрыта
        if (b.continues !== undefined) return this.continueQuote(req.id, req.from, b.continues);
        // по итогу тендера: только организатору, только выигранный нами проверенный итог, работа — из лота
        let tender: { lot: string; price: number } | undefined;
        if (b.lot !== undefined) {
          const w = typeof b.lot === 'string' ? this.bidder.won(b.lot) : null;
          if (!w || w.bid.organizer !== req.from || b.change_of !== undefined || b.preliminary === true) throw new AccordError('forbidden', 'этот тендер мы у вас не выигрывали');
          const about = this.tenders()[w.bid.lot];
          if (!about || about.trade !== b.trade || about.job !== b.job) throw new AccordError('forbidden', 'смета — только на работу из тендера');
          tender = { lot: w.bid.lot, price: w.bid.amount };
        }
        const eo = this.opts.earnest;
        if (b.preliminary === true && (!eo || b.change_of !== undefined)) throw new AccordError('forbidden', 'предварительный договор не предлагаем');
        // доп. смета: только заказчику начатой и не закрытой работы
        if (b.change_of !== undefined) {
          const pd = typeof b.change_of === 'string' ? this.node.deals().deal(b.change_of as HashId) : null;
          if (!pd || pd.agreement.offer.profile !== PROFILE || pd.agreement.offer.roles.client !== req.from) throw new AccordError('forbidden', 'такой работы у нас с вами нет');
          if (this.node.party?.deal(pd.id)?.closed !== false) throw new AccordError('forbidden', 'работа уже закрыта — нужен новый заказ');
        }
        const trade = b.trade as Trade;
        if (!TRADES.includes(trade) || !this.opts.trades.includes(trade)) throw new AccordError('not_found', 'такие работы не делаем');
        if (typeof b.job !== 'string' || !b.job.trim() || b.job.length > 4000) throw new AccordError('bad_request', '{ trade, job: описание работы }');
        if (!this.permitted(trade)) throw new AccordError('forbidden', 'нет допуска к этим работам');
        const est0 = this.opts.estimate({ trade, job: b.job });
        if (!est0?.length) throw new AccordError('not_found', 'по такому описанию смету не составить');
        const scaled = tender ? scaleTo(est0.map(s => s.price), tender.price) : null;
        const est = scaled ? est0.map((s, i) => ({ ...s, price: scaled[i]! })) : est0;
        const wr = this.opts.warranty;
        // длинная работа: больше MAX_STAGES этапов — первая сделка и продолжение (гарантия — в продолжении; не по тендеру и не доп. смета)
        const long = est.length > MAX_STAGES - (wr ? 1 : 0);
        if (long && (tender || b.change_of !== undefined || est.length > LONG_HEAD + nextMax(wr))) throw new AccordError('internal', `смета больше ${LONG_HEAD + nextMax(wr)} этапов или длинная работа по тендеру`);
        const toStages = (xs: typeof est) => { let due = 0; return xs.map(s => { due += s.days * this.day; return { title: s.title, due_ms: due + (this.opts.grace_ms ?? this.day), accept_ms: this.opts.accept_ms ?? 3 * this.day, ...(s.on_site ? { on_site: true as const } : {}) }; }); };
        const stages: Stage[] = toStages(long ? est.slice(0, LONG_HEAD) : est), next = long ? toStages(est.slice(LONG_HEAD)) : undefined;
        const total = est.reduce((s, x) => s + x.price.amount, 0), cur = est[0]!.price.currency;
        // удержание на гарантию — из цены последнего этапа: итог для заказчика тот же
        const keep = wr ? Math.floor(total * wr.bp / 10_000) : 0;
        const prices = est.map((s, i) => i === est.length - 1 ? { ...s.price, amount: s.price.amount - keep } : s.price);
        const price: PricePart = { stages: long ? prices.slice(0, LONG_HEAD) : prices, total: { amount: total, currency: cur }, ...(keep ? { retention: { amount: keep, currency: cur } } : {}),
          ...(long ? { next: prices.slice(LONG_HEAD) } : {}) };
        if (!pricesOk(price, stages, next)) throw new AccordError('internal', 'смета: цены в одной валюте и больше нуля');
        const c = this.node.credentialState();
        if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у исполнителя нет паспорта');
        const show = ['human', 'legal_name', 'organization', ...Object.values(PERMIT)].filter((x): x is string => !!x);
        const terms: ContractorQuoteTerms = { trade, job: b.job, stages, prices: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, show) },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(),
          ...(wr ? { warranty: { ms: wr.days * this.day, fix_ms: wr.fix_days * this.day } } : {}),
          ...(b.preliminary === true && eo ? { earnest: { amount: Math.floor(prices[0]!.amount * eo.bp / 10_000), due_ms: eo.due_days * this.day, counter_ms: eo.counter_days * this.day } } : {}),
          ...(b.change_of !== undefined ? { change_of: b.change_of as HashId } : {}), ...(tender ? { tender: tender.lot } : {}), ...(next ? { next } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('contractor') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в сделке только исполнитель');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,client,contractor') throw new AccordError('forbidden', 'роли client, contractor и arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as ContractorQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as WorksPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        if (((offer.terms as Record<string, Json>).change_of ?? null) !== (qt.change_of ?? null)) throw new AccordError('forbidden', 'доп. смета — к той работе, что в нашей котировке');
        if (((offer.terms as Record<string, Json>).continues ?? null) !== (qt.continues ?? null)) throw new AccordError('forbidden', 'продолжение — той работы, что в нашей котировке');
        const parentId = qt.change_of ?? qt.continues;
        const parentArb = parentId ? this.node.deals().deal(parentId)?.agreement.offer.roles.arbiter : undefined;
        try { checkWorksArbiter(offer, q, this.opts.arbiters, parentArb); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        const price = await unseal(qt.prices as never, this.node.keys) as unknown as PricePart;
        if (!earnestOk(qt, price) || !samePlan(p.plan, contractPlan(qt, price.total.amount))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.contractor !== qt.deal_key || JSON.stringify(p.pay_to?.contractor) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
      },
      // продолжение длинной работы заключено — называем его в первой сделке: заказчик перенесёт туда строку продолжения
      concluded: async a => {
        const t = a.offer.terms as unknown as { continues?: HashId; payment: WorksPayment };
        if (!t.continues) return;
        const r = await this.node.fact(t.continues, 'continue', { moves: [{ escrow: offerId(a.offer), terms: continueTerms(t.payment) }] } as unknown as Record<string, Json>, 'contractor');
        this.opts.log?.(r.ok ? `продолжение ${t.continues} названо` : `продолжение не названо: ${r.error}`);
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (e.kind !== 'line' || !e.line || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, p = (offer.terms as unknown as { payment: WorksPayment }).payment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as ContractorQuoteTerms;
        const k = e.line.payout;
        const price = await unseal(qt.prices as never, this.node.keys) as unknown as PricePart;
        const A = arbiterPayout(qt), E = qt.earnest?.amount ?? 0;
        const aq = ((offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const guarantee = { payout: A, cap: ((aq.terms as Record<string, Json>).fee as unknown as Money).amount, to: p.pay_to.arbiter! };
        // предварительный договор: задаток пришёл — встречный задаток и гарантия платы арбитру
        if (qt.earnest && k === A + 1) {
          if (this.dealFile(e.escrow)) return;
          if (e.line.opening.cap !== E) { this.opts.log?.(`задаток по ${e.escrow} не тот`); return; }
          this.saveDeal(e.escrow, { trade: qt.trade, stages: qt.stages, acts: qt.stages.map(() => null), files: {}, earnest: E });
          const r = await this.node.deposit(e.escrow as HashId, 'contractor', p.currency, [{ payout: A + 2, cap: E, to: p.pay_to.client! }, guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `работа по ${e.escrow}: задаток получен, встречный внесён` : `встречный задаток не внесён: ${(r as { error?: string }).error}`);
          return;
        }
        const want = stageLines(price, qt.earnest);
        if (k >= want.length) return;
        if (e.line.opening.cap !== want[k]) { this.opts.log?.(`оплата строки ${k + 1} по ${e.escrow} не та — не работаем`); return; }
        if (k !== 0) return;
        if (qt.earnest) { const d = this.dealFile(e.escrow); if (d && !d.paid) this.markPaid(e.escrow, d); return; }
        if (this.dealFile(e.escrow)?.paid) return;                         // повтор после подключения: уже оплачено и гарантия внесена
        this.markPaid(e.escrow, { trade: qt.trade, stages: qt.stages, acts: qt.stages.map(() => null), files: {} });
        // гарантия платы арбитру: если неправы окажемся мы — платим мы
        const r = await this.node.deposit(e.escrow as HashId, 'contractor', p.currency, [guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `работа по ${e.escrow} оплачена, гарантия арбитру внесена` : `гарантия не внесена: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Смета продолжения длинной работы: этапы и цены — из первой сделки (не новые), арбитр — тот же. */
  private async continueQuote(reqId: string, from: Did, continues: unknown) {
    const pd = typeof continues === 'string' ? this.node.deals().deal(continues as HashId) : null;
    if (!pd || pd.agreement.offer.profile !== PROFILE || pd.agreement.offer.roles.client !== from) throw new AccordError('forbidden', 'такой работы у нас с вами нет');
    if (this.node.party?.deal(pd.id)?.closed !== false) throw new AccordError('forbidden', 'работа уже закрыта');
    const pq = pd.agreement.offer.quotes.find(x => x.issuer === this.did)!, pt = pq.terms as unknown as ContractorQuoteTerms;
    if (!pt.next) throw new AccordError('forbidden', 'у этой работы нет продолжения');
    const pp = await unseal(pt.prices as never, this.node.keys) as unknown as PricePart;
    const keep = pp.retention?.amount ?? 0;
    const price: PricePart = { stages: pp.next!, total: { amount: pp.next!.reduce((s, m) => s + m.amount, 0) + keep, currency: pp.total.currency }, ...(pp.retention ? { retention: pp.retention } : {}) };
    const terms: ContractorQuoteTerms = { ...(pt.warranty ? { warranty: pt.warranty } : {}), trade: pt.trade, job: pt.job, stages: pt.next, prices: await seal(price as unknown as Json, [from, this.did]) as unknown as Json,
      credential: pt.credential, arbiters: pt.arbiters, arbiter_fee_cap: pt.arbiter_fee_cap, require_arbiter: true,
      deal_key: this.node.dealKey(`quote:${reqId}`), pay_to: this.node.payTo(), continues: pd.id };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }

  /** Оплачена ли работа (первый этап заблокирован с верной суммой) — можно начинать. По предварительному договору — когда внесён остаток. */
  funded(id: HashId): boolean { return !!this.dealFile(id)?.paid; }
  /** Отказаться от предварительного договора до оплаты остатка: заказчику задаток назад и встречный задаток. */
  withdraw(id: HashId, reason: string) { return this.node.fact(id, 'withdraw', { reason }); }

  /** Акт этапа: что сделано, фото (хеши) и файлы результата. Файлы хранятся у нас и отдаются заказчику с актом. */
  stageAct(id: HashId, stage: number, o: { summary: string; photos?: string[]; files?: { name: string; data: Uint8Array }[] }): Act {
    const d = this.dealFile(id);
    if (!d?.paid) throw new Error('работа не оплачена');
    if (stage < 0 || stage >= d.stages.length) throw new Error('нет такого этапа');
    const act: Act = { stage, title: d.stages[stage]!.title, summary: o.summary, photos: o.photos ?? [],
      files: (o.files ?? []).map(f => ({ name: f.name, id: blobId(f.data) })), at: new Date().toISOString() };
    for (const f of o.files ?? []) d.files[blobId(f.data)] = toB64u(f.data);
    d.acts[stage] = act;
    this.saveDeal(id, d);
    return act;
  }
  /** Сдать этап: факт done_k с хешем акта. Дальше — принятие заказчика или его молчание (accept_ms). */
  report(id: HashId, stage: number) {
    const d = this.dealFile(id), act = d?.acts[stage];
    if (!act) throw new Error('сначала акт этапа');
    if (d!.stages[stage]!.on_site) throw new Error('этот этап сдаётся на месте — встречей с заказчиком');
    return this.node.fact(id, ev('done', stage), { about: actHash(act) });
  }
  /**
   * Сдача на месте (ADR 0076): встреча с заказчиком по ближнему каналу под хеш акта, затем факт done_k с подтверждением
   * встречи. Сеть сверяет подпись заказчика и что она — под тот же акт; этим этап и принят.
   */
  async handOver(id: HashId, stage: number, link: ProximityLink) {
    const d = this.dealFile(id), act = d?.acts[stage];
    if (!act) throw new Error('сначала акт этапа');
    if (!d!.stages[stage]!.on_site) throw new Error('этот этап сдаётся не на месте');
    const cosign = await this.node.meet(id, link, { with: 'client', role: 'contractor', about: actHash(act) });
    return this.node.fact(id, ev('done', stage), { about: actHash(act), cosign: cosign as unknown as Json }, 'contractor');
  }
  /** Устранить недостаток по претензии в гарантийный срок: факт `fixed`; дальше — принятие заказчика или его молчание. */
  fixDefect(id: HashId, summary: string) { return this.node.fact(id, 'fixed', { summary }); }
  /** Подменить файл результата (только для проверки, что агент заказчика это заметит). */
  tamper(id: HashId, fileId: string, data: Uint8Array) { const d = this.dealFile(id)!; d.files[fileId] = toB64u(data); this.saveDeal(id, d); }
  /** Остановить работу: несданные этапы отменяются, деньги за них — заказчику. */
  stop(id: HashId, reason: string) { return this.node.fact(id, 'stop', { reason }); }

  /**
   * Сообщение works.act: заказчик этой сделки забирает акты этапов и файлы результата, чтобы проверить их до
   * принятия. Другим — отказ.
   */
  handlers(): Record<string, MessageHandler> {
    return {
      'works.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.client !== env.from) throw new AccordError('forbidden', 'это не ваш заказ');
        const f = this.dealFile(id);
        return replyTo(this.node.keys, env, { type: 'works.act', body: { acts: (f?.acts ?? []) as unknown as Json, files: (f?.files ?? {}) as unknown as Json } });
      },
    };
  }
}

/** Опубликовать карточку и виды работ в каталоге индексатора (схема works). */
export async function publishServices(c: Contractor, indexer: Did, card: { name: string; kind: 'company' | 'private'; description?: string },
  services: { trade: Trade; title: string; price_from: Money; location?: { lat_e6: number; lon_e6: number }; radius_m?: number; remote: boolean }[]) {
  await c.node.publish(indexer, 'works', 'works.contractor', card as unknown as Json);
  for (const s of services) await c.node.publish(indexer, 'works', 'works.service', { code: s.trade, ...s } as unknown as Json);
}
