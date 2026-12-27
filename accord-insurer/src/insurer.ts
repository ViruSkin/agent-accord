// Фреймворк страховщика: берёт на себя риск стороны сделки за взнос. Обязательство обеспечено
// его собственным залогом в закрытом эскроу сделки (строка «возмещение»): её забирает застрахованный по
// факту независимой стороны (решению арбитра), поэтому платёжеспособность страховщика проверять не нужно.
// Покрытие и взнос запечатаны для покупателя, застрахованного и страховщика: курьер их не видит.
// Страховщик — организация: построен на фреймворке узла (accord-node). spec: 05 (выплаты из залога роли), 06 §Страховщик.
// Покрытие вносится только когда (spec 06 §Страховщик, §Спор): застрахованный внёс взнос не меньше котировки, а плата
// арбитру обеспечена залогом другой стороны — иначе решения, по которому выплачивается возмещение, может не быть.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, percentFee, seal, unseal, isSealed, type PercentTariff, type Did, type Json, type Cond, type Offer, type HashId } from 'accord-core';
import type { DealEvent, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';

interface ChainPayment { mode: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress>; currency: string }
const paymentOf = (offer: Offer) => (offer.terms as { payment?: ChainPayment } | null)?.payment;
interface Part { coverage: { amount: number; currency: string }; premium: { amount: number; currency: string } }
import { Node, type DealBehavior } from '../../accord-node/src/index.ts';

export const INSURER_ROLE = 'insurer';

/** Тариф: процент от покрытия (в сотых долях процента), не меньше min и не больше max. Взнос закрыт — его видят только стороны. */
export type InsurerTariff = PercentTariff;
export interface InsurerConfig { tariff: InsurerTariff; /** Наибольшее покрытие в одной сделке. */ max_coverage: number;
  /** Арбитры, которым мы доверяем: возмещение — только по их решению (spec 06 §Страховщик). */ arbiters?: Did[] }
/** Чем дополнить поведение: живой список доверенных арбитров (например, из журналов аккредиторов — по подписке) и журнал. */
export interface InsurerOptions { arbiters?: readonly Did[]; log?: (s: string) => void }

/** Строка закрытого эскроу, как её видит сторона (открытие — только если строка для нас). */
export interface CoverLine { payout: number; funder: string; opening: { cap: number; currency: string } | null }
/** Готовность внести покрытие: ready — можно; reason — не будем никогда (взнос не тот); иначе ждём залогов. */
export type CoverState = { ready: true; claim: number } | { ready: false; reason?: string };

/** Условие a влечёт b: совпадает с ним или с одной из ветвей b = { any: [...] } (проверка консервативная). */
function implies(a: Cond, b: Cond): boolean {
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  return 'any' in b && Array.isArray(b.any) && b.any.some(x => implies(a, x));
}

/**
 * Можно ли вносить покрытие (spec 06 §Страховщик): взнос из залога застрахованного уже внесён и не меньше котировки,
 * а плату арбитру (роль, чьё решение освобождает возмещение) обеспечил залог другой стороны, не наш.
 * Суммы строк арбитра нам не видны — их сверяет сам арбитр; мы проверяем, что строка есть.
 */
export function coverageState(plan: PlanPublic, lines: readonly (CoverLine | null | undefined)[], o: { insuredRole: string; premium: number; currency: string }): CoverState {
  const ls = lines.filter((l): l is CoverLine => !!l);
  if (ls.some(l => l.funder === INSURER_ROLE)) return { ready: false };
  const premiumIx = plan.payouts.findIndex(x => x.to === INSURER_ROLE && x.from_deposit === o.insuredRole);
  const claimIx = plan.payouts.findIndex(x => x.from_deposit === INSURER_ROLE);
  if (premiumIx < 0 || claimIx < 0) return { ready: false, reason: 'в плане нет взноса или возмещения' };
  const premium = ls.find(l => l.payout === premiumIx && l.funder === o.insuredRole);
  if (!premium) return { ready: false };
  if (!premium.opening) return { ready: false, reason: 'строка взноса не для нас' };
  if (premium.opening.currency !== o.currency) return { ready: false, reason: `взнос не в валюте котировки (${premium.opening.currency})` };
  if (premium.opening.cap < o.premium) return { ready: false, reason: `взнос ${premium.opening.cap} меньше котировки ${o.premium}` };
  const arbiterRole = (plan.payouts[claimIx]!.release as { by?: string }).by;
  const fee = plan.payouts.map((x, i) => ({ x, i })).filter(({ x }) => x.to === arbiterRole && (x.from_deposits || (x.from_deposit && x.from_deposit !== INSURER_ROLE))).map(({ i }) => i);
  if (!ls.some(l => fee.includes(l.payout) && l.funder !== INSURER_ROLE)) return { ready: false };
  return { ready: true, claim: claimIx };
}

/** Возмещение освобождается только фактом другой стороны (не нашим и не застрахованного) — например, решением арбитра. */
function independentRelease(c: Cond, roles: Record<string, Did>, me: Did, insured: Did): boolean {
  if (!('fact' in c && 'by' in c) || typeof c.by !== 'string') return false;
  const d = roles[c.by];
  return !!d && d !== me && d !== insured;
}

export class Insurer {
  private constructor(readonly node: Node) {}

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: InsurerTariff; max_coverage?: number; arbiters?: Did[] } = {}): Promise<Insurer> {
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeFileSync(join(dir, 'insurer.json'), JSON.stringify({ tariff: config.tariff ?? { bp: 0, min: 0, max: 0, currency: 'RUB' }, max_coverage: config.max_coverage ?? 0, arbiters: config.arbiters ?? [] }, null, 2) + '\n');
    return Insurer.open(dir);
  }
  static async open(dir: string): Promise<Insurer> { return new Insurer(await Node.open(dir)); }
  get did(): Did { return this.node.did; }

  config(): InsurerConfig {
    const p = join(this.node.dir, 'insurer.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as InsurerConfig : { tariff: { bp: 0, min: 0, max: 0, currency: 'RUB' }, max_coverage: 0 };
  }

  /** Условия из нашей котировки (запечатаны и для нас). */
  private async part(q: { terms: Json }): Promise<Part | null> {
    const s = (q.terms as { sealed?: unknown }).sealed;
    if (!isSealed(s)) return null;
    try { return await unseal(s, this.node.keys) as unknown as Part; } catch { return null; }
  }

  /** Внесённые покрытия и очередь проверок: события сделки разбираются по одному, чтобы не внести покрытие дважды. */
  private covered = new Set<string>();
  private coverQueue: Promise<void> = Promise.resolve();

  /** Внести покрытие, если взнос и плата арбитру уже обеспечены (вызывается по событиям сделки, не по таймеру). */
  private async cover(id: HashId, log?: (s: string) => void): Promise<void> {
    if (this.covered.has(id)) return;
    const node = this.node, d = node.deals().deal(id), view = node.party?.deal(id);
    if (!d || !view || view.closed) return;
    const offer = d.agreement.offer, p = paymentOf(offer);
    const q = offer.quotes.find(x => x.issuer === this.did);
    const part = q ? await this.part(q) : null;
    const insuredRole = Object.entries(offer.roles).find(([, x]) => x === (q?.terms as { insured?: Did } | undefined)?.insured)?.[0];
    if (!p || !part || !insuredRole || !p.pay_to[insuredRole]) return;
    const st = coverageState(p.plan, view.lines, { insuredRole, premium: part.premium.amount, currency: part.premium.currency });
    if (!st.ready) { if (st.reason) { this.covered.add(id); log?.(`покрытие по ${id} не вносим: ${st.reason}`); } return; }
    this.covered.add(id);
    try { await node.deposit(id, INSURER_ROLE, p.currency, [{ payout: st.claim, cap: part.coverage.amount, to: p.pay_to[insuredRole]! }]); log?.(`покрытие по ${id} внесено: ${part.coverage.amount}`); }
    catch (err) { this.covered.delete(id); log?.(`покрытие по ${id} не внесено: ${(err as Error).message}`); /* не хватает средств — застрахованный не передаст товар, сделка вернётся к сроку */ }
  }

  behavior(extra: DealBehavior = {}, opts: InsurerOptions = {}): DealBehavior {
    const me = this.did;
    const cfg = () => this.config();
    const node = this.node;
    const self = this;
    return {
      ...extra,
      // котировка: взнос за покрытие указанной суммы для указанного застрахованного
      async quote(req) {
        const c = cfg();
        const b = req.body as { coverage?: { amount?: number; currency?: string }; insured?: string } | null;
        if (!b?.coverage || !Number.isSafeInteger(b.coverage.amount) || b.coverage.currency !== c.tariff.currency || typeof b.insured !== 'string')
          throw new AccordError('bad_request', `{ coverage: { amount, currency: "${c.tariff.currency}" }, insured: did }`);
        if (b.coverage.amount! > c.max_coverage) throw new AccordError('forbidden', `покрытие больше ${c.max_coverage}`);
        const part = { coverage: b.coverage, premium: { amount: percentFee(c.tariff, b.coverage.amount!), currency: c.tariff.currency } };
        return { profile: 'insurer/v0', ttlMs: 10 * 60_000, terms: { sealed: await seal(part as unknown as Json, [...new Set([req.from, b.insured as Did, me])]) as unknown as Json, insured: b.insured, tariff: c.tariff as unknown as Json,
          deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json } };
      },
      async accept(offer: Offer, ctx) {
        if (!ctx.roles.includes(INSURER_ROLE) || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в соглашениях только страховщик');
        const trusted = new Set<Did>([...(cfg().arbiters ?? []), ...(opts.arbiters ?? [])]);
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as { insured: Did; deal_key: Did; pay_to: ShieldedAddress };
        const part = await self.part(q);
        if (!part) throw new AccordError('forbidden', 'наша котировка не открывается');
        const insuredRole = Object.entries(offer.roles).find(([, d]) => d === qt.insured)?.[0];
        if (!insuredRole) throw new AccordError('forbidden', 'застрахованный — не сторона сделки');
        const p = paymentOf(offer);
        if (!p?.plan || p.currency !== part.premium.currency) throw new AccordError('forbidden', 'нет плана оплаты в нашей валюте');
        // в закрытом эскроу залог привязан к строке: наше покрытие не пойдёт на плату арбитру и не будет удержано по forfeit (spec 05, 12)
        if (p.mode !== 'chain-escrow') throw new AccordError('forbidden', 'оплата — только закрытым эскроу сети Accord: там наш залог служит лишь возмещению');
        const premium = p.plan.payouts.find(x => x.to === INSURER_ROLE);
        if (!premium || premium.from_deposit !== insuredRole || premium.amount_from !== undefined) throw new AccordError('forbidden', 'в плане нет нашего взноса из залога застрахованного');
        const claims = p.plan.payouts.filter(x => x.from_deposit === INSURER_ROLE);
        if (!claims.length || claims.some(x => x.to !== insuredRole)) throw new AccordError('forbidden', 'возмещение — только застрахованному');
        if (!claims.every(x => independentRelease(x.release, offer.roles, me, qt.insured))) throw new AccordError('forbidden', 'возмещение — только по факту независимой стороны (решению арбитра)');
        // решает арбитр, которому мы доверяем (spec 06 §Страховщик): и выплату, и её сумму
        const deciders = new Set(claims.map(x => (x.release as { by: string }).by));
        if ([...deciders].some(r => !trusted.has(offer.roles[r]!))) throw new AccordError('forbidden', 'арбитр не из нашего списка доверенных');
        const sources = claims.flatMap(x => x.amount_from === undefined ? [] : Array.isArray(x.amount_from) ? x.amount_from : [x.amount_from]);
        if (sources.some(s => !deciders.has(s.by))) throw new AccordError('forbidden', 'сумму возмещения назначает только доверенный арбитр');
        // взнос нам — всегда, когда платим возмещение: без отмены и с освобождением не уже, чем у возмещения
        if (premium.cancel !== undefined || !claims.every(x => implies(x.release, premium.release))) throw new AccordError('forbidden', 'взнос должен выплачиваться всегда, когда выплачивается возмещение');
        // плата арбитру — из залогов сторон, не из нашего: без неё решения может не быть (spec 06 §Спор, §Решение)
        for (const r of deciders) if (!p.plan.payouts.some(x => x.to === r && (x.from_deposits || (x.from_deposit !== undefined && x.from_deposit !== INSURER_ROLE))))
          throw new AccordError('forbidden', 'в плане нет платы арбитру из залогов сторон');
        if (p.keys?.[INSURER_ROLE] !== qt.deal_key || JSON.stringify(p.pay_to?.[INSURER_ROLE]) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключ или адрес страховщика — не из нашей котировки');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      // покрытие — залог в строку возмещения застрахованному: вносим, как только застрахованный внёс взнос и
      // плата арбитру обеспечена (события «открыто» и «залог» по подписке на сеть)
      escrow: async (e: DealEvent) => {
        if (e.kind === 'opened' || e.kind === 'deposit') {
          const run = self.coverQueue.then(() => self.cover(e.escrow as HashId, opts.log));
          self.coverQueue = run.catch(() => {});
          await run;
        }
        if (extra.escrow) return extra.escrow(e);
      },
    };
  }
}
