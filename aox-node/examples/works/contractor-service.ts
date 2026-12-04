// Пример узла исполнителя работ (ADR 0036, профиль works/v0): мастер на дом или удалённый исполнитель. Смета этапами
// по запросу, допуск к работам — в паспорте, согласие только по плану профиля с арбитром по жребию, гарантия платы
// арбитру, акт каждого этапа с фото или файлами, сдача этапа, остановка работы.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AoxError, replyTo, toB64u, blobId, selectDisclosures, type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, MAX_STAGES, TRADES, PERMIT, DEFAULT_FEE_CAP, worksPlan, samePlan, checkWorksArbiter, actHash, ev, pricesOk,
  type Trade, type Stage, type Act, type Money, type ContractorQuoteTerms, type PricePart, type WorksPayment } from './profile.ts';

/** Смета: этапы с ценой и сроком в днях. null — такую работу не берём. Своя у каждого исполнителя (пример — в тестах). */
export type Estimate = (req: { trade: Trade; job: string }) => { title: string; price: Money; days: number }[] | null;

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
  log?: (s: string) => void;
}

/** Что исполнитель хранит о сделке: этапы, акты и файлы результата. */
interface DealFile { trade: Trade; stages: Stage[]; acts: (Act | null)[]; files: Record<string, string> }

export class Contractor {
  constructor(readonly node: Node, readonly opts: ContractorOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'works'); }
  private get day() { return this.opts.day_ms ?? 86_400_000; }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeFileSync(join(this.dDir, `${id.replace(':', '-')}.json`), JSON.stringify(d, null, 2) + '\n'); }

  /** Допуск к работе — в нашем паспорте: без него работу по допуску не берём. */
  private permitted(trade: Trade): boolean {
    const p = PERMIT[trade];
    return !p || !!this.node.credentialState()?.disclosures?.some(d => d.name === p && d.value === true);
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { trade?: unknown; job?: unknown };
        const trade = b.trade as Trade;
        if (!TRADES.includes(trade) || !this.opts.trades.includes(trade)) throw new AoxError('not_found', 'такие работы не делаем');
        if (typeof b.job !== 'string' || !b.job.trim() || b.job.length > 4000) throw new AoxError('bad_request', '{ trade, job: описание работы }');
        if (!this.permitted(trade)) throw new AoxError('forbidden', 'нет допуска к этим работам');
        const est = this.opts.estimate({ trade, job: b.job });
        if (!est?.length) throw new AoxError('not_found', 'по такому описанию смету не составить');
        if (est.length > MAX_STAGES) throw new AoxError('internal', `смета больше ${MAX_STAGES} этапов`);
        let due = 0;
        const stages: Stage[] = est.map(s => { due += s.days * this.day; return { title: s.title, due_ms: due + (this.opts.grace_ms ?? this.day), accept_ms: this.opts.accept_ms ?? 3 * this.day }; });
        const price: PricePart = { stages: est.map(s => s.price), total: { amount: est.reduce((s, x) => s + x.price.amount, 0), currency: est[0]!.price.currency } };
        if (!pricesOk(price, stages)) throw new AoxError('internal', 'смета: цены в одной валюте и больше нуля');
        const c = this.node.credentialState();
        if (!c?.credential || !c.disclosures) throw new AoxError('internal', 'у исполнителя нет паспорта');
        const show = ['human', 'legal_name', 'organization', ...Object.values(PERMIT)].filter((x): x is string => !!x);
        const terms: ContractorQuoteTerms = { trade, job: b.job, stages, prices: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, show) },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('contractor') || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в сделке только исполнитель');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,client,contractor') throw new AoxError('forbidden', 'роли client, contractor и arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as ContractorQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as WorksPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть AOX');
        try { checkWorksArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AoxError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, worksPlan(qt.stages))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.contractor !== qt.deal_key || JSON.stringify(p.pay_to?.contractor) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AoxError('forbidden', 'ключи и адреса — из котировок');
      },
      escrow: async (e: DealEvent) => {
        if (e.kind !== 'line' || !e.line || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, p = (offer.terms as unknown as { payment: WorksPayment }).payment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as ContractorQuoteTerms;
        const k = e.line.payout;
        if (k >= qt.stages.length) return;
        const price = await unseal(qt.prices as never, this.node.keys) as unknown as PricePart;
        if (e.line.opening.cap !== price.stages[k]!.amount) { this.opts.log?.(`оплата этапа ${k + 1} по ${e.escrow} не та — не работаем`); return; }
        if (k !== 0) return;
        this.saveDeal(e.escrow, { trade: qt.trade, stages: qt.stages, acts: qt.stages.map(() => null), files: {} });
        // гарантия платы арбитру: если неправы окажемся мы — платим мы
        const aq = ((offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'contractor', p.currency, [{ payout: qt.stages.length, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `работа по ${e.escrow} оплачена, гарантия арбитру внесена` : `гарантия не внесена: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Оплачена ли работа (первый этап заблокирован с верной суммой) — можно начинать. */
  funded(id: HashId): boolean { return !!this.dealFile(id); }

  /** Акт этапа: что сделано, фото (хеши) и файлы результата. Файлы хранятся у нас и отдаются заказчику с актом. */
  stageAct(id: HashId, stage: number, o: { summary: string; photos?: string[]; files?: { name: string; data: Uint8Array }[] }): Act {
    const d = this.dealFile(id);
    if (!d) throw new Error('работа не оплачена');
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
    const act = this.dealFile(id)?.acts[stage];
    if (!act) throw new Error('сначала акт этапа');
    return this.node.fact(id, ev('done', stage), { about: actHash(act) });
  }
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
        if (!d || d.agreement.offer.roles.client !== env.from) throw new AoxError('forbidden', 'это не ваш заказ');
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
