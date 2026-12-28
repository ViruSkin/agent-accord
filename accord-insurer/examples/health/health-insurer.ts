// Example: a health insurer (voluntary health insurance) in the sphere clinic/v0 (ADR 0015). The policy is a holder document (ADR 0014): what
// is covered, what is not (for example, dentistry), the annual limit, the patient's share. Before booking, the patient's agent asks for
// a guarantee for a specific visit: the insurer calculates its share given the rest of the limit and places it as a deposit in the deal —
// the clinic receives it under the same rules as the patient's share. The rest is for the patient to pay. The limit is kept by the insurer, off the network.
import { join } from 'node:path';
import { AccordError, readJson, writeJson, withFileLock, type ChainClosure, seal, unseal, withoutSeat, draftDocument, signDocument, verifyDocumentPresentation, verifyQuote, replyTo, selectDisclosures, hashId,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type Quote, type TrustView, type HeldDocument, type MessageHandler, type PresentationBody } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node, DealBehavior } from '../../../accord-node/src/index.ts';
import { PROFILE, clinicPlan, samePlan, payoutIndex, type ClinicQuoteTerms, type ClinicPayment, type PricePart, type SharePart, type Money } from '../../../accord-node/examples/clinic/profile.ts';

export const POLICY_TYPE = 'insurance.health.policy';
/** Policy terms: service categories, exclusions, annual limit, the patient's share (%). */
export interface PolicyTerms { plan: string; covers: string[]; excludes: string[]; annual_limit: Money; copay_pct: number }
/** Policy limits: paid and promised (for guarantee requests; until the guarantee expires or the deal ends). */
interface Ledger { [policy: string]: { spent: number; held: Record<string, { amount: number; until: number; /** Our share has gone to the clinic: written off when the deal closes. */ paid?: boolean }> } }

export class HealthInsurer {
  constructor(readonly node: Node, readonly opts: { view: TrustView; clinics: Did[]; chains: Did[]; log?: (s: string) => void }) {}
  get did(): Did { return this.node.did; }
  private file() { return join(this.node.dir, 'policies.json'); }
  private issuedFile() { return join(this.node.dir, 'issued-policies.json'); }
  private ledger(): Ledger { return readJson<Ledger>(this.file(), {}); }
  private saveLedger(l: Ledger) { writeJson(this.file(), l); }
  private issued(): HeldDocument[] { return readJson<HeldDocument[]>(this.issuedFile(), []); }

  /** Issue a policy to a person: a document signed by the insurer, with the insurer's passport attached. */
  issuePolicy(holder: Did, terms: PolicyTerms, ttlMs = 365 * 86_400_000): HeldDocument {
    if (!(terms.copay_pct >= 1 && terms.copay_pct <= 100)) throw new Error('copay_pct: 1..100');
    const { document, disclosures } = draftDocument({ type: POLICY_TYPE, holder, fields: terms as unknown as Record<string, Json>, ttlMs });
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('the insurer has no passport');
    const signer: PresentationBody = { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) };
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [signer] };
    // policies are issued from the command line while the service is running
    withFileLock(this.issuedFile(), () => writeJson(this.issuedFile(), [...this.issued(), held]));
    return held;
  }
  /** The rest of the policy limit (counting what is promised in valid guarantees). */
  remaining(policyId: string, limit: number) {
    const e = this.ledger()[hashId({ policy: policyId })];
    const now = Date.now();
    return limit - (e?.spent ?? 0) - Object.values(e?.held ?? {}).filter(h => h.until > now).reduce((s, h) => s + h.amount, 0);
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // the holder collects their policies: the response is sealed for them
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.issued().filter(h => h.document.holder === env.from) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }

  behavior(): DealBehavior {
    return {
      replay: true,   // deals opened, paid or closed while the service was off
      /** Guarantee for a visit: { policy (presentation of the policy), clinic_quote (the clinic's quote, with the price sealed for us too) }. */
      quote: async req => {
        const b = (req.body ?? {}) as { policy?: unknown; clinic_quote?: unknown };
        const pv = verifyDocumentPresentation(b.policy, req.from, this.opts.view);
        if (!pv.ok) throw new AccordError('forbidden', `policy: ${pv.errors.join('; ')}`);
        if (pv.document.type !== POLICY_TYPE || pv.document.sigs[0]?.by !== this.did) throw new AccordError('forbidden', 'this is not our policy');
        const terms = pv.fields as unknown as PolicyTerms;
        if (!Array.isArray(terms.covers) || !terms.annual_limit || typeof terms.copay_pct !== 'number') throw new AccordError('bad_request', 'show the policy fields: covers, excludes, annual_limit, copay_pct');
        const cq = b.clinic_quote as Quote;
        if (!cq || !verifyQuote(cq, { to: req.from }).ok || cq.profile !== PROFILE) throw new AccordError('bad_request', 'a valid clinic quote issued to you is required');
        if (!this.opts.clinics.includes(cq.issuer)) throw new AccordError('not_offered', 'this clinic is not in our network');
        const ct = cq.terms as unknown as ClinicQuoteTerms;
        if (ct.insurer !== this.did) throw new AccordError('bad_request', 'the clinic\'s quote must name us as the insurer');
        const cat = ct.service.category;
        if ((terms.excludes ?? []).includes(cat) || !terms.covers.includes(cat)) throw new AccordError('not_covered', `the policy does not cover: ${cat}`);
        const price = (await unseal(ct.price as never, this.node.keys) as unknown as PricePart).price;
        if (price.currency !== terms.annual_limit.currency) throw new AccordError('bad_request', 'the currency of the limit is different');
        const left = this.remaining(pv.document.id, terms.annual_limit.amount);
        const insured = Math.min(Math.floor(price.amount * (100 - terms.copay_pct) / 100), Math.max(0, left));
        if (insured <= 0) throw new AccordError('limit_exhausted', 'the annual policy limit is exhausted');
        const share: SharePart = { insured: { amount: insured, currency: price.currency }, patient: { amount: price.amount - insured, currency: price.currency } };
        // the promised amount is held until the deal ends (or until the guarantee expires if there is no deal)
        const l = this.ledger(), key = hashId({ policy: pv.document.id });
        (l[key] ??= { spent: 0, held: {} }).held[req.id] = { amount: insured, until: Date.now() + 10 * 60_000 };
        this.saveLedger(l);
        return { profile: PROFILE, ttlMs: 10 * 60_000, terms: { clinic_quote: cq.id, policy: key, hold: req.id, category: cat,
          share: await seal(share as unknown as Json, [req.from, cq.issuer, this.did]) as unknown as Json,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() as unknown as Json } };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('insurer') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'in a visit we act only as the insurer');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'the offer does not contain our guarantee');
        const cq = offer.quotes.find(x => x.id === (q.terms as Record<string, Json>).clinic_quote);
        if (!cq || offer.roles.clinic !== cq.issuer) throw new AccordError('forbidden', 'the clinic is not the one the guarantee is for');
        const p = (offer.terms as Record<string, Json>).payment as unknown as ClinicPayment;
        if (!p || !this.opts.chains.includes(p.chain) || !samePlan(withoutSeat(p.plan), clinicPlan({ ...(cq.terms as unknown as ClinicQuoteTerms).plan, insured: true }))) throw new AccordError('forbidden', `the plan does not follow the profile ${PROFILE}`);
        if (p.keys?.insurer !== (q.terms as Record<string, Json>).deal_key) throw new AccordError('forbidden', 'the insurer\'s key must be the one from the guarantee');
      },
      concluded: async a => {
        // the deal is concluded: the promised amount is held until it ends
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
        const line = this.node.party?.deal(e.escrow)?.lines.find(l => l?.funder === 'insurer');
        if (e.kind === 'opened' && !line && !this.deposited.has(e.escrow)) {
          // the patient has deposited their share — we deposit ours: the clinic receives it under the visit rules; on a no-show or cancellation it returns to us
          this.deposited.add(e.escrow);
          const r = await this.node.deposit(e.escrow as HashId, 'insurer', p.currency, [{ payout: ix.insured, cap: share.insured.amount, to: p.pay_to.clinic! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `guarantee for ${e.escrow}: ${share.insured.amount} deposited` : `guarantee was not deposited: ${(r as { error?: string }).error}`);
        }
        // our line went to the clinic (a payout under the visit rules or by an arbiter's ruling): remembered on disk until the deal closes
        if (e.kind === 'released' && e.line?.payout === ix.insured) {
          const l = this.ledger(), h = l[qt.policy as string]?.held[qt.hold as string];
          if (h && !h.paid) { h.paid = true; this.saveLedger(l); }
        }
        if (e.kind === 'closed') {
          // limit: if the clinic was paid, we write it off, otherwise the promised amount is released. The hold is removed at the same time,
          // so a repeated event changes nothing
          const l = this.ledger(), entry = l[qt.policy as string], h = entry?.held[qt.hold as string];
          if (!entry || !h) return;
          // the deal closed while we were off and its lines are gone or already claimed: the network's closure tells whether it was refunded
          const paid = h.paid || line?.state === 'released' || (line?.state !== 'refundable' && (e.change.closure as unknown as ChainClosure | undefined)?.refunded === false);
          delete entry.held[qt.hold as string];
          if (paid) entry.spent += share.insured.amount;
          this.saveLedger(l);
        }
      },
    };
  }
  private deposited = new Set<string>();
}

// bun examples/health/health-insurer.ts serve  --data <folder> --port 7910 --chain <did>=<url> --chain-id <name> --accreditor <did>=<url> --clinic <did> …
// bun examples/health/health-insurer.ts policy <did of the person> --data <folder> --covers therapy,diagnostics --excludes dentistry --limit 5000000 --copay 10
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../../accord-node/src/index.ts');
  const { TrustFeed } = await import('accord-core');
  const { values: o, positionals: [cmd, holder] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    accreditor: { type: 'string', multiple: true }, clinic: { type: 'string', multiple: true }, covers: { type: 'string' }, excludes: { type: 'string' }, limit: { type: 'string' }, copay: { type: 'string' }, currency: { type: 'string' } } });
  const node = await Node.open(o.data ?? 'data/health-insurer');
  if (cmd === 'policy') {
    const hi = new HealthInsurer(node, { view: new TrustFeed(node.keys, {}).view, clinics: [], chains: [] });
    const h = hi.issuePolicy(holder as Did, { plan: 'Health insurance', covers: (o.covers ?? 'therapy').split(','), excludes: o.excludes ? o.excludes.split(',') : [], annual_limit: { amount: Number(o.limit ?? 5_000_000), currency: o.currency ?? 'RUB' }, copay_pct: Number(o.copay ?? 10) });
    console.log(`policy issued: ${h.document.id}; the person will collect it themselves`);
    process.exit(0);
  }
  if (cmd !== 'serve' || !o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('commands: serve --chain <did>=<url> --chain-id <name> --accreditor <did>=<url> --clinic <did> | policy <did>'); process.exit(2); }
  const feed = new TrustFeed(node.keys, Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>, { verifiers: true });
  await feed.start();
  const hi = new HealthInsurer(node, { view: feed.view, clinics: (o.clinic ?? []) as Did[], chains: [o.chain.slice(0, o.chain.indexOf('=')) as Did], log: s => console.log(`${new Date().toISOString()}  ${s}`) });
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const s = startServer(node, Number(o.port ?? 7910), o.host ?? '127.0.0.1', { behavior: hi.behavior(), extra: hi.handlers() });
  console.log(`insurer ${node.did} is accepting guarantee requests on http://${s.hostname}:${s.port}`);
}
