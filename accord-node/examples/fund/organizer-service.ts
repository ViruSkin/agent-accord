// Пример: организатор сбора средств (профиль fund/v0, ADR 0089). Сборы — в каталоге индексатора; на каждый — группа
// сети по сумме. Участник блокирует взнос в свою сделку со скрытым условием «не меньше суммы взноса в валюте сбора»;
// организатор, увидев строку (сумма как в условиях), допускает сделку в группу. Когда допущенные взносы набирают цель,
// он доказывает сети «сумма не меньше цели» (схема groupsum), не открывая сумм; отозвали взнос из доказательства —
// доказывает заново из оставшихся. В момент решения: доказательство в силе — деньги организатору, нет — всем назад.
// Подряд после сбора: когда набралось, организатор называет исполнителя фактом award в каждой сделке взноса — участники
// скрыто переносят взносы прямо в общий договор с исполнителем (ADR 0094, 0095); работу принимает организатор, деньги ему не приходят.
import { AccordError, type Did, type Json, type HashId } from 'accord-core';
import { isFieldHex, GROUP_N, hex, randomField, moveCommit, encryptFor, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, pledgePlan, samePlan, contractId, contractKeys, contractTerms, type AwardData, type AwardSecret, type Executor, type Campaign, type Money, type FundQuoteTerms, type FundPayment, type Pledge } from './profile.ts';

/** withdraw_before_ms — за сколько до решения кончается отзыв (окно, чтобы доказать цель заново). */
/** award — подряд после сбора: сколько после решения на выбор исполнителя и сколько на работу. */
export interface CampaignSpec { code: string; title: string; target: Money; min_pledge: number; decide_in_ms: number; withdraw_before_ms: number; max_backers?: number;
  award?: { within_ms: number; finish_in_ms: number; move_ms?: number } }
/** batch — взносов в одной пачке доказательства суммы (по умолчанию и не больше GROUP_N). */
export interface OrganizerOptions { chains: Did[]; batch?: number; quote_ttl_ms?: number; log?: (s: string) => void }
/** joined — допущенные взносы (сумма и соль); proof — сделки доказательства, принятого сетью. */
interface CampaignState { campaign: Campaign; group: string; joined: Map<string, Pledge>; proof: string[] | null; proving: boolean; again: boolean; outcome: 'reached' | 'failed' | null;
  /** общий договор с исполнителем */
  contract: string | null }

export class Organizer {
  readonly campaigns = new Map<string, CampaignState>();
  private joining = new Set<string>();
  constructor(readonly node: Node, readonly opts: OrganizerOptions) {}
  get did(): Did { return this.node.did; }

  /** Новый сбор: группа сети по сумме с моментом решения; в каталог — если указан индексатор. */
  async addCampaign(s: CampaignSpec, indexer?: Did): Promise<Campaign> {
    const decide_at = Date.now() + s.decide_in_ms;
    const c: Campaign = { code: s.code, title: s.title, target: s.target, min_pledge: s.min_pledge, withdraw_until: decide_at - s.withdraw_before_ms, decide_at,
      ...(s.award ? { award: { until: decide_at + s.award.within_ms, finish_by: decide_at + s.award.within_ms + s.award.finish_in_ms, move_ms: s.award.move_ms ?? 600_000 } } : {}) };
    if (!(Date.now() < c.withdraw_until && c.withdraw_until < c.decide_at)) throw new Error('срок отзыва — между сейчас и решением');
    const r = await this.node.party!.openGroup(`fund:${s.code}`, { min: 1, max: s.max_backers ?? 10_000, decide_at: c.decide_at, target: s.target.amount, currency: s.target.currency });
    if (!r.ok) throw new Error(`группа не открыта: ${r.error}`);
    this.campaigns.set(s.code, { campaign: c, group: r.group, joined: new Map(), proof: null, proving: false, again: false, outcome: null, contract: null });
    if (indexer) await this.node.publish(indexer, 'fund', 'fund.campaign', { code: c.code, title: c.title, target: c.target,
      min_pledge: { amount: c.min_pledge, currency: c.target.currency }, withdraw_until: new Date(c.withdraw_until).toISOString(), decide_at: new Date(c.decide_at).toISOString(),
      ...(c.award ? { award_until: new Date(c.award.until).toISOString(), finish_by: new Date(c.award.finish_by).toISOString() } : {}) } as unknown as Json);
    return c;
  }
  /** Карточка организатора — в каталог индексатора (схема fund). */
  publishCard(indexer: Did, card: { name: string; description?: string }) { return this.node.publish(indexer, 'fund', 'fund.organizer', card as unknown as Json); }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const code = String((req.body as { campaign?: unknown } | null)?.campaign ?? '');
        const st = this.campaigns.get(code);
        if (!st) throw new AccordError('not_found', 'такого сбора нет');
        if (st.outcome !== null || st.campaign.decide_at <= Date.now()) throw new AccordError('conflict', 'сбор закрыт');
        const terms: FundQuoteTerms = { campaign: st.campaign, group: st.group, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('organizer')) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'backer,organizer') throw new AccordError('forbidden', 'в сборе роли backer и organizer');
        const t = q.terms as unknown as FundQuoteTerms, ot = offer.terms as Record<string, Json>;
        const p = ot.payment as unknown as FundPayment | undefined, pl = ot.pledge as unknown as Pledge | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть');
        if (p.currency !== t.campaign.target.currency) throw new AccordError('forbidden', 'взнос — в валюте сбора');
        if (!pl || !Number.isSafeInteger(pl.amount) || pl.amount < t.campaign.min_pledge || !isFieldHex(pl.salt)) throw new AccordError('forbidden', `взнос — не меньше ${t.campaign.min_pledge}, с солью`);
        if (!samePlan(p.plan, pledgePlan(t.group, t.campaign.withdraw_until, t.campaign.award))) throw new AccordError('forbidden', `план оплаты не по профилю ${PROFILE}`);
        if (p.keys?.organizer !== t.deal_key) throw new AccordError('forbidden', 'ключ организатора — из нашей котировки');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!d || !q) return;
        const qt = q.terms as unknown as FundQuoteTerms, st = this.campaigns.get(qt.campaign.code);
        if (!st) return;
        const pl0 = (d.agreement.offer.terms as Record<string, Json>).pledge as unknown as Pledge;
        if (e.kind === 'joined') { st.joined.set(e.escrow, pl0); return this.prove(st); }
        if (e.kind === 'group') { if (st.outcome === null) st.outcome = e.change.outcome as 'reached' | 'failed'; return; }
        if (e.kind === 'closed') {
          // возвращён — из собранного вон; был в доказательстве — доказываем заново из оставшихся
          if (!(e.change.closure as { refunded?: boolean } | null)?.refunded) return;
          if (st.joined.delete(e.escrow) && st.proof?.includes(e.escrow)) { st.proof = null; return this.prove(st); }
          return;
        }
        if (e.kind !== 'line' || e.line?.payout !== 0 || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const op = e.line.opening, pl = (d.agreement.offer.terms as Record<string, Json>).pledge as unknown as Pledge;
        if (st.joined.has(e.escrow) || this.joining.has(e.escrow)) return;
        if (op.currency !== qt.campaign.target.currency || op.cap !== pl.amount) { this.opts.log?.(`взнос по ${e.escrow} не тот — в сбор не допускаем`); return; }
        this.joining.add(e.escrow);
        try {
          const r = await this.node.party!.joinGroup(st.group, e.escrow);
          if (r.ok || /уже в группе/.test(r.error ?? '')) { st.joined.set(e.escrow, pl); await this.prove(st); }
          this.opts.log?.(r.ok ? `${qt.campaign.code}: взнос ${pl.amount}` : `${e.escrow} не допущена: ${r.error}`);
        } finally { this.joining.delete(e.escrow); }
      },
      replay: true,
    };
  }

  /**
   * Подряд после сбора: набралось — назвать исполнителя в каждой сделке взноса (award). Сети — только хеш назначения
   * (одна соль на сбор); договор, его условия и исполнителя — участнику, зашифрованными его ключом сделки взноса.
   * Участники переносят взносы туда сами, скрыто; первый перенос договор открывает. Возвращает договор — его
   * исполнитель берёт под наблюдение.
   */
  async award(code: string, executor: Executor): Promise<string> {
    const st = this.campaigns.get(code), a = st?.campaign.award;
    if (!st || !a) throw new Error('у сбора нет подряда');
    if (st.outcome !== 'reached') throw new Error('сбор ещё не набрал цель');
    if (Date.now() >= a.until) throw new Error('срок выбора исполнителя прошёл');
    const dest = contractId(st.group), organizer_key = this.node.dealKey(`award:${code}`);
    this.node.party!.bind(`award:${code}`, dest);
    const secret: AwardSecret = { executor, organizer_key, escrow: dest, terms: contractTerms(a.finish_by, contractKeys(organizer_key, executor.key)), salt: hex(randomField()) };
    const commit = hex(moveCommit(dest, secret.terms, BigInt(secret.salt)));
    for (const pledge of st.joined.keys()) {
      const backer = this.node.party!.deal(pledge)?.keys.backer;
      if (!backer) { this.opts.log?.(`${code}: award ${pledge}: сделки не видно`); continue; }
      const data: AwardData = { moves: [{ commit }], sealed: await encryptFor(secret, backer) };
      const r = await this.node.fact(pledge as HashId, 'award', data as unknown as Record<string, Json>, 'organizer');
      if (!r.ok) this.opts.log?.(`${code}: award ${pledge}: ${r.error}`);
    }
    st.contract = dest;
    return dest;
  }
  /** Работа принята: исполнителю — все взносы общего договора. */
  async acceptWork(code: string) {
    const st = this.campaigns.get(code);
    if (!st?.contract) throw new Error('исполнитель не назван');
    return this.node.party!.fact(st.contract, 'organizer', 'accepted');
  }

  /** Собрано (допущенные взносы) — знает только организатор. */
  raised(code: string): number { return [...(this.campaigns.get(code)?.joined.values() ?? [])].reduce((s, p) => s + p.amount, 0); }

  /**
   * Доказать сети «не меньше цели»: если доказательств в силе нет, а допущенные взносы набирают цель — крупные вперёд,
   * пока не наберётся, пачками по batch (не больше GROUP_N). Порог пачки — её доля цели, пропорционально её сумме:
   * сеть узнаёт только, как цель поделена между пачками. Вызывается по событиям допуска и отзыва, не по таймеру.
   */
  private async prove(st: CampaignState) {
    if (st.proof || st.outcome !== null) return;
    if (st.proving) { st.again = true; return; }
    st.proving = true;
    const size = Math.min(this.opts.batch ?? GROUP_N, GROUP_N), target = st.campaign.target.amount;
    try {
      do {
        st.again = false;
        const pick: { escrow: string; min: number; salt: string }[] = [];
        let sum = 0;
        for (const [escrow, p] of [...st.joined].sort((a, b) => b[1].amount - a[1].amount)) {
          if (sum >= target) break;
          pick.push({ escrow, min: p.amount, salt: p.salt }); sum += p.amount;
        }
        if (sum < target) return;
        const batches: (typeof pick)[] = [];
        for (let i = 0; i < pick.length; i += size) batches.push(pick.slice(i, i + size));
        let ok = true;
        for (const [k, b] of batches.entries()) {
          const s = b.reduce((x, i) => x + i.min, 0), floor = Math.min(s, Math.ceil(target * s / sum));
          const r = await this.node.party!.proveGroupSum(st.group, b, st.campaign.target.currency, floor, k);
          if (!r.ok) { ok = false; this.opts.log?.(`${st.campaign.code}: пачка ${k} не принята: ${r.error}`); break; }
        }
        if (ok) { st.proof = pick.map(p => p.escrow); this.opts.log?.(`${st.campaign.code}: цель доказана (${batches.length} пачек)`); }
        // взнос из выбранных отозвали, пока строили — строим заново
        if (st.proof && st.proof.some(x => !st.joined.has(x))) { st.proof = null; st.again = true; }
      } while (st.again);
    } finally { st.proving = false; }
  }
}
