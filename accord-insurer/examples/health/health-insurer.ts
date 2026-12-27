// Пример: медицинская страховая (ДМС) в сфере clinic/v0 (ADR 0015). Полис — документ у владельца (ADR 0014): что
// покрывается, что нет (например, стоматология), годовой лимит, доля пациента. Перед записью агент пациента просит
// гарантию на конкретный приём: страховая считает свою долю с учётом остатка лимита и вносит её залогом в сделку —
// клиника получает её по тем же правилам, что и долю пациента. Остаток — пациенту. Лимит — у страховой, вне сети.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, seal, unseal, draftDocument, signDocument, verifyDocumentPresentation, verifyQuote, replyTo, selectDisclosures, hashId,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type Quote, type TrustView, type HeldDocument, type MessageHandler, type PresentationBody } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node, DealBehavior } from '../../../accord-node/src/index.ts';
import { PROFILE, clinicPlan, samePlan, payoutIndex, type ClinicQuoteTerms, type ClinicPayment, type PricePart, type SharePart, type Money } from '../../../accord-node/examples/clinic/profile.ts';

export const POLICY_TYPE = 'insurance.health.policy';
/** Условия полиса: категории услуг, исключения, годовой лимит, доля пациента (%). */
export interface PolicyTerms { plan: string; covers: string[]; excludes: string[]; annual_limit: Money; copay_pct: number }
/** Лимиты полисов: выплачено и обещанное (по запросам гарантий; до срока гарантии или до конца сделки). */
interface Ledger { [policy: string]: { spent: number; held: Record<string, { amount: number; until: number }> } }

export class HealthInsurer {
  constructor(readonly node: Node, readonly opts: { view: TrustView; clinics: Did[]; chains: Did[]; log?: (s: string) => void }) {}
  get did(): Did { return this.node.did; }
  private file() { return join(this.node.dir, 'policies.json'); }
  private issuedFile() { return join(this.node.dir, 'issued-policies.json'); }
  private ledger(): Ledger { return existsSync(this.file()) ? JSON.parse(readFileSync(this.file(), 'utf8')) as Ledger : {}; }
  private saveLedger(l: Ledger) { writeFileSync(this.file(), JSON.stringify(l, null, 2) + '\n'); }
  private issued(): HeldDocument[] { return existsSync(this.issuedFile()) ? JSON.parse(readFileSync(this.issuedFile(), 'utf8')) as HeldDocument[] : []; }

  /** Выдать полис человеку: документ, подписанный страховой; паспорт страховой — приложен. */
  issuePolicy(holder: Did, terms: PolicyTerms, ttlMs = 365 * 86_400_000): HeldDocument {
    if (!(terms.copay_pct >= 1 && terms.copay_pct <= 100)) throw new Error('copay_pct: 1..100');
    const { document, disclosures } = draftDocument({ type: POLICY_TYPE, holder, fields: terms as unknown as Record<string, Json>, ttlMs });
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('у страховой нет паспорта');
    const signer: PresentationBody = { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) };
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [signer] };
    writeFileSync(this.issuedFile(), JSON.stringify([...this.issued(), held]));
    return held;
  }
  /** Остаток лимита по полису (с учётом обещанного в действующих гарантиях). */
  remaining(policyId: string, limit: number) {
    const e = this.ledger()[hashId({ policy: policyId })];
    const now = Date.now();
    return limit - (e?.spent ?? 0) - Object.values(e?.held ?? {}).filter(h => h.until > now).reduce((s, h) => s + h.amount, 0);
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // владелец забирает свои полисы: ответ запечатан для него
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.issued().filter(h => h.document.holder === env.from) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }

  behavior(): DealBehavior {
    return {
      /** Гарантия на приём: { policy (предъявление полиса), clinic_quote (котировка клиники, цена запечатана и для нас) }. */
      quote: async req => {
        const b = (req.body ?? {}) as { policy?: unknown; clinic_quote?: unknown };
        const pv = verifyDocumentPresentation(b.policy, req.from, this.opts.view);
        if (!pv.ok) throw new AccordError('forbidden', `полис: ${pv.errors.join('; ')}`);
        if (pv.document.type !== POLICY_TYPE || pv.document.sigs[0]?.by !== this.did) throw new AccordError('forbidden', 'это не наш полис');
        const terms = pv.fields as unknown as PolicyTerms;
        if (!Array.isArray(terms.covers) || !terms.annual_limit || typeof terms.copay_pct !== 'number') throw new AccordError('bad_request', 'покажите поля полиса: covers, excludes, annual_limit, copay_pct');
        const cq = b.clinic_quote as Quote;
        if (!cq || !verifyQuote(cq, { to: req.from }).ok || cq.profile !== PROFILE) throw new AccordError('bad_request', 'нужна действующая котировка клиники на вас');
        if (!this.opts.clinics.includes(cq.issuer)) throw new AccordError('not_offered', 'эта клиника не в нашей сети');
        const ct = cq.terms as unknown as ClinicQuoteTerms;
        if (ct.insurer !== this.did) throw new AccordError('bad_request', 'котировка клиники должна называть нас страховой');
        const cat = ct.service.category;
        if ((terms.excludes ?? []).includes(cat) || !terms.covers.includes(cat)) throw new AccordError('not_covered', `полис не покрывает: ${cat}`);
        const price = (await unseal(ct.price as never, this.node.keys) as unknown as PricePart).price;
        if (price.currency !== terms.annual_limit.currency) throw new AccordError('bad_request', 'валюта лимита другая');
        const left = this.remaining(pv.document.id, terms.annual_limit.amount);
        const insured = Math.min(Math.floor(price.amount * (100 - terms.copay_pct) / 100), Math.max(0, left));
        if (insured <= 0) throw new AccordError('limit_exhausted', 'годовой лимит полиса исчерпан');
        const share: SharePart = { insured: { amount: insured, currency: price.currency }, patient: { amount: price.amount - insured, currency: price.currency } };
        // обещанное держим до конца сделки (или до срока гарантии, если сделки не будет)
        const l = this.ledger(), key = hashId({ policy: pv.document.id });
        (l[key] ??= { spent: 0, held: {} }).held[req.id] = { amount: insured, until: Date.now() + 10 * 60_000 };
        this.saveLedger(l);
        return { profile: PROFILE, ttlMs: 10 * 60_000, terms: { clinic_quote: cq.id, policy: key, hold: req.id, category: cat,
          share: await seal(share as unknown as Json, [req.from, cq.issuer, this.did]) as unknown as Json,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() as unknown as Json } };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('insurer') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в приёме только страховая');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей гарантии');
        const cq = offer.quotes.find(x => x.id === (q.terms as Record<string, Json>).clinic_quote);
        if (!cq || offer.roles.clinic !== cq.issuer) throw new AccordError('forbidden', 'клиника не та, на которую гарантия');
        const p = (offer.terms as Record<string, Json>).payment as unknown as ClinicPayment;
        if (!p || !this.opts.chains.includes(p.chain) || !samePlan(p.plan, clinicPlan({ ...(cq.terms as unknown as ClinicQuoteTerms).plan, insured: true }))) throw new AccordError('forbidden', `план не по профилю ${PROFILE}`);
        if (p.keys?.insurer !== (q.terms as Record<string, Json>).deal_key) throw new AccordError('forbidden', 'ключ страховой — из гарантии');
      },
      concluded: async a => {
        // сделка заключена: обещанное держим до её конца
        const qt = a.offer.quotes.find(x => x.issuer === this.did)!.terms as Record<string, Json>;
        const l = this.ledger(), h = l[qt.policy as string]?.held[qt.hold as string];
        if (h) { h.until = Number.MAX_SAFE_INTEGER; this.saveLedger(l); }
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, p = (offer.terms as Record<string, Json>).payment as unknown as ClinicPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as Record<string, Json>;
        const ix = payoutIndex(true);
        const share = await unseal(qt.share as never, this.node.keys) as unknown as SharePart;
        if (e.kind === 'opened' && !this.deposited.has(e.escrow)) {
          // пациент внёс свою долю — вносим нашу: её получит клиника по правилам приёма, при неявке или срыве — вернётся нам
          this.deposited.add(e.escrow);
          const r = await this.node.deposit(e.escrow as HashId, 'insurer', p.currency, [{ payout: ix.insured, cap: share.insured.amount, to: p.pay_to.clinic! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `гарантия по ${e.escrow}: внесено ${share.insured.amount}` : `гарантия не внесена: ${(r as { error?: string }).error}`);
        }
        // наша строка ушла клинике (выплата по правилам приёма или решению арбитра)
        if (e.kind === 'released' && e.line?.payout === ix.insured) this.paid.add(e.escrow);
        if (e.kind === 'closed') {
          // лимит: выплачено клинике — списываем, иначе обещанное освобождается
          const paid = this.paid.has(e.escrow);
          const l = this.ledger(), entry = l[qt.policy as string];
          if (entry) {
            delete entry.held[qt.hold as string];
            if (paid) entry.spent += share.insured.amount;
            this.saveLedger(l);
          }
        }
      },
    };
  }
  private deposited = new Set<string>();
  private paid = new Set<string>();
}

// bun examples/health/health-insurer.ts serve  --data <папка> --port 7910 --chain <did>=<url> --chain-id <имя> --accreditor <did>=<url> --clinic <did> …
// bun examples/health/health-insurer.ts policy <did человека> --data <папка> --covers therapy,diagnostics --excludes dentistry --limit 5000000 --copay 10
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../../accord-node/src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { values: o, positionals: [cmd, holder] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    accreditor: { type: 'string', multiple: true }, clinic: { type: 'string', multiple: true }, covers: { type: 'string' }, excludes: { type: 'string' }, limit: { type: 'string' }, copay: { type: 'string' }, currency: { type: 'string' } } });
  const node = await Node.open(o.data ?? 'data/health-insurer');
  if (cmd === 'policy') {
    const hi = new HealthInsurer(node, { view: new TrustFeed(node.keys, {}).view, clinics: [], chains: [] });
    const h = hi.issuePolicy(holder as Did, { plan: 'ДМС', covers: (o.covers ?? 'therapy').split(','), excludes: o.excludes ? o.excludes.split(',') : [], annual_limit: { amount: Number(o.limit ?? 5_000_000), currency: o.currency ?? 'RUB' }, copay_pct: Number(o.copay ?? 10) });
    console.log(`полис выдан: ${h.document.id}; человек заберёт его сам`);
    process.exit(0);
  }
  if (cmd !== 'serve' || !o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('команды: serve --chain <did>=<url> --chain-id <имя> --accreditor <did>=<url> --clinic <did> | policy <did>'); process.exit(2); }
  const feed = new TrustFeed(node.keys, Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>, { verifiers: true });
  await feed.start();
  const hi = new HealthInsurer(node, { view: feed.view, clinics: (o.clinic ?? []) as Did[], chains: [o.chain.slice(0, o.chain.indexOf('=')) as Did], log: s => console.log(`${new Date().toISOString()}  ${s}`) });
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const s = startServer(node, Number(o.port ?? 7910), o.host ?? '127.0.0.1', { behavior: hi.behavior(), extra: hi.handlers() });
  console.log(`страховая ${node.did} принимает запросы гарантий на http://${s.hostname}:${s.port}`);
}
