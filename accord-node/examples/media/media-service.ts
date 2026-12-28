// Example: a digital service with subscriptions and purchases (profile media/v0, ADR 0017). One framework — three data
// examples: online cinema (subscription and film rental for a time), music (subscription and buying a track forever), an author's
// channel (subscription, private posts). Access is a holder document bound to a person, for a one-time key; the service gives out a video, a track or a channel
// period key only for a fresh holder proof. How the service shares the money with rights holders is its own business.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, seal, unseal, draftDocument, signDocument, selectDisclosures, replyTo, documentDigest, holderProofErrors, newGroupKey, encryptWithKey,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type TrustView, type Did, type Json, type HashId, type HeldDocument, type MessageHandler, type PresentationBody, type HolderProof, writeJson } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, ACCESS_TYPE, MT_PLAY, MT_KEY, mediaPlan, samePlan, type What, type MediaQuoteTerms, type MediaPayment, type AccessFields, type Money } from './profile.ts';

export interface MediaFile {
  organization_claims: Record<string, Json>; disclose: string[];
  card: { name: string; kind: 'video' | 'music' | 'channel' | 'news'; description?: string };
  /** Subscriptions: period and price; what is included — all titles with in_subscription or a list of codes. */
  plans: { id: string; title: string; period_days: number; price: Money; includes: 'all' | string[] }[];
  /** Titles: film, track, article. price — buy forever (rental_hours: null) or rent for hours. content — the content itself (text in the example). */
  items: { code: string; title: string; kind: 'film' | 'track' | 'article'; price?: Money; rental_hours?: number | null; in_subscription: boolean; content: string }[];
  /** Channel: the post key changes every this many days; readable by those whose subscription covers the time of the post. */
  key_epoch_days?: number;
}
/** trust — the service's trust view: with it the service accepts purchases by power of attorney (for a child, for a parent). */
export interface MediaOptions { chains: Did[]; /** Length of a day (seconds in tests). */ day_ms?: number; log?: (s: string) => void; trust?: () => TrustView }
/** principal — for whom it was bought by power of attorney: they can collect the access document too. */
interface Issued { [deal: string]: { buyer: Did; principal?: Did; docs: HeldDocument[] } }
const FOREVER_MS = 100 * 365 * 86_400_000;

export class MediaService {
  constructor(readonly node: Node, readonly data: MediaFile, readonly opts: MediaOptions) {}
  get did(): Did { return this.node.did; }
  private get day() { return this.opts.day_ms ?? 86_400_000; }
  private get epochMs() { return (this.data.key_epoch_days ?? 30) * this.day; }
  private f(n: string) { return join(this.node.dir, n); }
  private read<T>(n: string, d: T): T { return existsSync(this.f(n)) ? JSON.parse(readFileSync(this.f(n), 'utf8')) as T : d; }
  private issued(): Issued { return this.read<Issued>('access-issued.json', {}); }
  /** Change a subscription's price (for example, a price rise): agents with a lower cap do not renew by themselves but ask the person. */
  setPrice(plan: string, price: Money) { this.data.plans.find(p => p.id === plan)!.price = price; }

  /** The service's profile, subscriptions and titles — to the indexer's catalog (schema media). */
  async publish(indexer: Did) {
    await this.node.publish(indexer, 'media', 'media.service', { name: this.data.card.name, kind: this.data.card.kind, description: this.data.card.description ?? '',
      plans: this.data.plans.map(p => ({ id: p.id, title: p.title, period_days: p.period_days, price: p.price })) } as unknown as Json);
    for (const i of this.data.items) await this.node.publish(indexer, 'media', 'media.item', { code: i.code, title: i.title, kind: i.kind, service: this.data.card.name,
      in_subscription: i.in_subscription, ...(i.price ? { price: i.price, rental_hours: i.rental_hours ?? null } : {}) } as unknown as Json);
  }

  behavior(): DealBehavior {
    return {
      ...(this.opts.trust ? { powers: this.node.powerCheck(this.opts.trust) } : {}),
      quote: async req => {
        const b = (req.body ?? {}) as { plan?: unknown; item?: unknown; holder?: unknown; after?: unknown };
        if (typeof b.holder !== 'string') throw new AccordError('bad_request', '{ plan | item, holder: key of the access holder, after?: renew from this time }');
        let what: What, price: Money, from = Date.now(), until: number;
        const after = typeof b.after === 'string' ? Date.parse(b.after) : NaN;
        if (b.plan) {
          const p = this.data.plans.find(x => x.id === b.plan);
          if (!p) throw new AccordError('not_found', 'no such subscription');
          // renewal — right after the previous period (if less than a period late; if early — also from the end of the previous one)
          if (Number.isFinite(after) && after > from - p.period_days * this.day) from = after;
          what = { plan: p.id, title: p.title, period_ms: p.period_days * this.day }; price = p.price; until = from + p.period_days * this.day;
        } else {
          const i = this.data.items.find(x => x.code === b.item);
          if (!i?.price) throw new AccordError('not_found', 'this title is not sold separately');
          what = { item: i.code, title: i.title, hours: i.rental_hours ?? null }; price = i.price;
          until = from + (i.rental_hours ? i.rental_hours * 3_600_000 * this.day / 86_400_000 : FOREVER_MS);
        }
        const terms: MediaQuoteTerms = { what, price: await seal({ price } as unknown as Json, [req.from, this.did]) as unknown as Json,
          access: { from: new Date(from).toISOString(), until: new Date(until).toISOString() }, holder: b.holder as Did, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('provider') || Object.keys(offer.roles).sort().join(',') !== 'buyer,provider') throw new AccordError('forbidden', 'roles must be buyer and provider, with our quote');
        const p = (offer.terms as Record<string, Json>).payment as unknown as MediaPayment | undefined;
        const { price } = await unseal((q.terms as unknown as MediaQuoteTerms).price as never, this.node.keys) as unknown as { price: Money };
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain) || !samePlan(p.plan, mediaPlan({ issue_ms: 10 * 60_000 }))) throw new AccordError('forbidden', `the payment does not follow profile ${PROFILE}`);
        if (p.currency !== price.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        if (p.keys?.provider !== (q.terms as unknown as MediaQuoteTerms).deal_key) throw new AccordError('forbidden', 'the service key must be from our quote');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (e.kind !== 'line' || e.line?.payout !== 0 || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!d || !q) return;
        const qt = q.terms as unknown as MediaQuoteTerms;
        const { price } = await unseal(qt.price as never, this.node.keys) as unknown as { price: Money };
        if (e.line.opening.cap !== price.amount) { this.opts.log?.(`the payment for ${e.escrow} is wrong`); return; }
        await this.issue(e.escrow as HashId, d.agreement.offer.roles.buyer!, qt, d.agreement.offer.principals?.buyer?.principal);
      },
    };
  }

  /** Issue access: a document bound to a person, for the holder's key, with a term; then the fact "issued" — the payout to the service. */
  private async issue(id: HashId, buyer: Did, qt: MediaQuoteTerms, principal?: Did) {
    const all = this.issued();
    if (all[id]) { if (!this.node.hasFact(id, 'issued', 'provider')) await this.node.fact(id, 'issued', { kind: 'plan' in qt.what ? 'subscription' : qt.what.hours ? 'rental' : 'purchase' }); return; }
    const w = qt.what;
    const fields: AccessFields = { service: this.data.card.name, kind: 'plan' in w ? 'subscription' : w.hours ? 'rental' : 'purchase', ...('plan' in w ? { plan: w.plan } : { item: w.item }),
      title: w.title, from: qt.access.from, until: qt.access.until };
    const { document, disclosures } = draftDocument({ type: ACCESS_TYPE, holder: qt.holder, fields: fields as unknown as Record<string, Json>, ttlMs: Date.parse(qt.access.until) - Date.now() });
    const c = this.node.credentialState()!;
    const signer: PresentationBody = { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', 'organization']) };
    all[id] = { buyer, ...(principal ? { principal } : {}), docs: [{ document: signDocument(this.node.keys, document), disclosures, signers: [signer] }] };
    writeJson(this.f('access-issued.json'), all);
    const r = await this.node.fact(id, 'issued', { kind: fields.kind });
    this.opts.log?.(r.ok ? `access for ${id}: ${fields.title} until ${fields.until}` : `"issued" not accepted: ${r.error}`);
  }

  /** Find access by a holder proof: the document, its holder's signature, freshness. */
  /** requester — who presents the proof over the network: the proof must be made out to them (someone else's forwarded proof does not work). */
  private access(proof: unknown, requester: Did): { fields: AccessFields; holder: Did } | string {
    const p = proof as HolderProof;
    for (const it of Object.values(this.issued())) for (const h of it.docs) if (documentDigest(h.document) === p?.tag) {
      const errs = holderProofErrors(p, { tag: p.tag, holder: h.document.holder, requester });
      if (errs.length) return errs.join('; ');
      return { fields: Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as AccessFields, holder: h.document.holder };
    }
    return 'we did not issue such access';
  }
  private covers(a: AccessFields, item: string): boolean {
    if (a.item) return a.item === item;
    const plan = this.data.plans.find(p => p.id === a.plan), it = this.data.items.find(i => i.code === item);
    return !!plan && !!it && it.in_subscription && (plan.includes === 'all' || plan.includes.includes(item));
  }

  // ---------- channel: private posts ----------
  private epochKey(epoch: number): string {
    const keys = this.read<Record<string, string>>('epoch-keys.json', {});
    if (!keys[epoch]) { keys[epoch] = newGroupKey(); writeJson(this.f('epoch-keys.json'), keys); }
    return keys[epoch]!;
  }
  /** Channel post: in the open journal, encrypted with the key of the current period — readable by subscribers of this period. */
  async post(text: string, now = Date.now()) {
    const epoch = Math.floor(now / this.epochMs);
    return this.node.note('media.post', { epoch, at: new Date(now).toISOString(), body: await encryptWithKey({ text } as unknown as Json, this.epochKey(epoch)) as unknown as Json });
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: Object.values(this.issued()).filter(x => x.buyer === env.from || x.principal === env.from).flatMap(x => x.docs) as unknown as Json }, [env.from]) } as unknown as Json }),
      /** A post by the channel's author from their command line: only from the node's own key (a single service writes the journal). */
      'media.admin.post': async env => {
        if (env.from !== this.did) throw new AccordError('forbidden', 'only the channel itself can post');
        const r = await this.post(String((env.body as { text?: unknown } | null)?.text ?? ''));
        return replyTo(this.node.keys, env, { type: 'media.admin.post', body: { seq: r.seq } });
      },
      /** Watch or listen: { item, proof } — the access is valid now and covers the title. */
      [MT_PLAY]: async env => {
        const b = (env.body ?? {}) as { item?: string; proof?: unknown };
        const a = this.access(b.proof, env.from);
        if (typeof a === 'string') throw new AccordError('forbidden', a);
        const now = Date.now();
        if (now < Date.parse(a.fields.from) || now >= Date.parse(a.fields.until)) throw new AccordError('expired', 'the access is not valid now');
        if (!this.covers(a.fields, String(b.item))) throw new AccordError('forbidden', 'this is not included in your access');
        const it = this.data.items.find(i => i.code === b.item)!;
        return replyTo(this.node.keys, env, { type: MT_PLAY, body: { item: it.code, title: it.title, content: it.content } });
      },
      /** Channel period key: { epoch, proof } — a subscriber can open the whole archive up to the end of their subscription (not the new posts after it); the key is sealed for the access holder's key. */
      [MT_KEY]: async env => {
        const b = (env.body ?? {}) as { epoch?: number; proof?: unknown };
        const a = this.access(b.proof, env.from);
        if (typeof a === 'string') throw new AccordError('forbidden', a);
        const e = Number(b.epoch), start = e * this.epochMs;
        if (a.fields.kind !== 'subscription' || !(start < Date.parse(a.fields.until))) throw new AccordError('forbidden', 'the subscription does not cover this period');
        if (start > Date.now()) throw new AccordError('forbidden', 'this period has not started yet');
        return replyTo(this.node.keys, env, { type: MT_KEY, body: { epoch: e, key: await seal({ key: this.epochKey(e) } as unknown as Json, [a.holder]) as unknown as Json } });
      },
    };
  }
}

// bun examples/media/media-service.ts --data <folder> --port 7480 --file examples/media/video.json --chain <did>=<url> --chain-id <name> [--indexer <did>]
if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Node, startServer } = await import('../../src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, file: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' },
    accreditor: { type: 'string', multiple: true }, indexer: { type: 'string' }, 'day-ms': { type: 'string' } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.file) { console.error('required: --file <service data>, --chain <did>=<url>, --chain-id'); process.exit(2); }
  const node = await Node.open(o.data ?? 'data/media');
  const data = JSON.parse(readFileSync(o.file, 'utf8')) as MediaFile;
  const svc = new MediaService(node, data, { chains: [o.chain.slice(0, o.chain.indexOf('=')) as Did], ...(o['day-ms'] ? { day_ms: Number(o['day-ms']) } : {}), log: s => console.log(`${new Date().toISOString()}  ${s}`) });
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const s = startServer(node, Number(o.port ?? 7480), o.host ?? '127.0.0.1', { behavior: svc.behavior(), extra: svc.handlers() });
  if (o.indexer) await svc.publish(o.indexer as Did);
  console.log(`service ${node.did} ("${data.card.name}") accepts subscribers at http://${s.hostname}:${s.port}`);
}
