// Provider deals: quotes, offers, agreements — for any participant that offers something
// (an organization's node, the gateway of a person who sells). spec: 04
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signQuote, MT_QUOTE_REQUEST, MT_QUOTE, type Quote } from './quote.ts';
import { verifyOffer, acceptOffer, verifyAgreement, concludedLate, offerId, rolesOf, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED, type Offer, type Agreement, type UnsignedAcceptance } from './agreement.ts';
import { replyTo, type Envelope } from './envelope.ts';
import { AccordError, type MessageHandler } from './http.ts';
import { HASH_ID_RE, type Json, type HashId } from './canonical.ts';
import { writeFileAtomic, writeJson } from './store.ts';
import type { KeyPair, Did } from './identity.ts';
import { verifyPower, type PowerCheck, type PowerFields } from './power.ts';

/** What is needed from the party in the network: bind the deal key issued in the quote to the concluded deal. */
export interface DealKeys {
  bindKey(key: Did, escrow: string): boolean;
  /** Payment terms from the agreement: a deal opened in the network with another plan or keys is not recognized by the party (spec 05 §Network). */
  expectTerms?(escrow: string, payment: { plan: Json; keys: Record<string, Did>; currency?: string }): void;
}

/** Behavior of a specific provider (a shop, a person who sells…). To refuse, throw an AccordError. */
/** E — a deal event in the network as seen by the party (each network has its own). */
export interface DealBehavior<E = unknown> {
  /** Compose terms for a quote request. */
  quote?(req: Envelope): Promise<{ profile: string; terms: Json; ttlMs: number }>;
  /** Check an offer before accepting: the node's roles, its quotes in the offer, the terms. */
  accept?(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[]; principals?: Record<string, PowerFields> }): Promise<void>;
  /**
   * Deals by power of attorney (spec 04 §Deal by power of attorney): how to verify powers of attorney. Without it an
   * offer where the author acts for someone else is not accepted.
   */
  powers?: PowerCheck;
  /**
   * We accept as a representative (spec 04 §Deal by power of attorney): on whose behalf and the power of attorney — it
   * goes into our acceptance, the author verifies it before the agreement is concluded. null — for ourselves. Called
   * after accept.
   */
  actingFor?(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }): Promise<UnsignedAcceptance['principal'] | null> | UnsignedAcceptance['principal'] | null;
  /** The agreement is concluded: all parties have signed. */
  concluded?(agreement: Agreement): Promise<void>;
  /** A deal event in the network (locking, our line, another party's fact, a payout) — at the moment of the event. */
  escrow?(event: E): void | Promise<void>;
  /**
   * escrow tolerates a repeated event: after connecting to the network (a restart) it gets a snapshot of open deals —
   * what happened while the provider was away.
   */
  replay?: boolean;
}

export type DealStatus = 'accepted' | 'concluded';
/** drawn — we are not a party to the agreement: the network has drawn us for this role (spec 06 §Dispute). */
export interface StoredDeal { id: HashId; status: DealStatus; agreement: Agreement; updated_at: string; drawn?: { role: string; key: Did } }
/** Our roles in a stored deal: from the agreement or the one we were drawn for. */
export const dealRoles = (d: StoredDeal, me: Did): string[] => { const r = rolesOf(d.agreement.offer, me); return r.length || !d.drawn ? r : [d.drawn.role]; };

const fname = (id: string) => id.replace(':', '-');

export class ProviderDeals {
  /** party — the party in the network (may appear later, after the node connects to the network). */
  constructor(readonly dir: string, readonly keys: KeyPair, readonly behavior: DealBehavior<any>, private readonly partyOf: () => DealKeys | null = () => null) {
    for (const d of [this.qDir, this.aDir]) mkdirSync(d, { recursive: true });
  }
  get qDir() { return join(this.dir, 'quotes'); }
  get aDir() { return join(this.dir, 'agreements'); }

  quote(id: string): Quote | null {
    const p = join(this.qDir, `${id}.json`);
    return /^[A-Za-z0-9_-]{22}$/.test(id) && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Quote : null;
  }
  /** id comes from messages: only a hash becomes a file name. */
  deal(id: HashId): StoredDeal | null {
    if (typeof id !== 'string' || !HASH_ID_RE.test(id)) return null;
    const p = join(this.aDir, `${fname(id)}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as StoredDeal : null;
  }
  deals(): StoredDeal[] {
    return readdirSync(this.aDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.aDir, f), 'utf8')) as StoredDeal);
  }
  /**
   * Deals accepted while there was no party in the network (the node was offline): bind the keys of our roles and
   * expect their terms. Call on connecting to the network, before the snapshot of deals (Party.open prepare); a repeat
   * is harmless.
   */
  bindAll(p: DealKeys | null = this.partyOf(), deals = this.deals()) {
    if (!p) return;
    for (const d of deals) {
      const pay = (d.agreement.offer.terms as { payment?: { plan?: Json; keys?: Record<string, Did>; currency?: string } } | null)?.payment;
      if (!pay?.keys) continue;
      for (const r of rolesOf(d.agreement.offer, this.keys.did)) if (pay.keys[r]) p.bindKey(pay.keys[r]!, d.id);
      if (d.drawn) p.bindKey(d.drawn.key, d.id);
      if (pay.plan !== undefined) p.expectTerms?.(d.id, { plan: pay.plan, keys: pay.keys, ...(typeof pay.currency === 'string' ? { currency: pay.currency } : {}) });
    }
  }
  /** The agreement a quote is already part of, or null. */
  private usedBy(quoteId: string): string | null { const p = join(this.qDir, `${quoteId}.used`); return existsSync(p) ? readFileSync(p, 'utf8').trim() : null; }
  /**
   * The network has drawn us for a role of a deal we did not sign (spec 06 §Dispute): keep the concluded agreement, bind the key from our
   * quote and expect the deal's terms. One quote — one deal here too.
   */
  adopt(agreement: Agreement, quote: Quote, drawn: { role: string; key: Did }): StoredDeal {
    const v = verifyAgreement(agreement);
    if (!v.ok || !v.complete) throw new AccordError('bad_request', v.ok ? 'not all parties have signed' : v.errors.join('; '));
    const have = this.deal(v.id);
    if (have) return have;
    const stored = this.quote(quote.id), used = this.usedBy(quote.id);
    if (!stored || stored.sig !== quote.sig) throw new AccordError('forbidden', `quote ${quote.id} was not issued by us`);
    if (used && used !== v.id) throw new AccordError('conflict', `quote ${quote.id} is already part of another agreement`);
    writeFileAtomic(join(this.qDir, `${quote.id}.used`), v.id + '\n');
    const d: StoredDeal = { id: v.id, status: 'concluded', agreement, updated_at: new Date().toISOString(), drawn };
    this.save(d);
    this.bindAll(this.partyOf(), [d]);
    return d;
  }
  /** Keep a deal we did not sign but take part in — a claim after a closed deal (spec 06 §Claim). The caller has checked it. */
  keep(agreement: Agreement, drawn?: { role: string; key: Did }): StoredDeal {
    const id = offerId(agreement.offer), have = this.deal(id);
    if (have) return have;
    const d: StoredDeal = { id, status: 'concluded', agreement, updated_at: new Date().toISOString(), ...(drawn ? { drawn } : {}) };
    this.save(d);
    this.bindAll(this.partyOf(), [d]);
    return d;
  }
  /** Quotes being accepted right now (there is a wait between the check and the write). */
  private claiming = new Map<string, string>();
  private save(d: StoredDeal) { writeJson(join(this.aDir, `${fname(d.id)}.json`), d); }

  /**
   * The deal was opened in the network on the terms we accepted: it is concluded even if the author has not said so (it may have
   * lost the connection right after paying). Without this we would see the payment and refuse to act. Harmless to repeat.
   */
  /** at — when the network opened it: after the offer deadline (and the grace) the deal is not concluded — the terms were held for too long. */
  async concludeByNetwork(id: HashId, at: number): Promise<StoredDeal | null> {
    const d = this.deal(id);
    if (!d || d.status === 'concluded' || concludedLate(d.agreement.offer, at)) return d;
    return this.conclude(id, d.agreement);
  }
  private async conclude(id: HashId, agreement: Agreement): Promise<StoredDeal> {
    const d: StoredDeal = { id, status: 'concluded', agreement, updated_at: new Date().toISOString() };
    this.save(d);
    if (this.behavior.concluded) await this.behavior.concluded(agreement);
    return d;
  }

  handlers(): Record<string, MessageHandler> {
    const h: Record<string, MessageHandler> = {
      [MT_AGREEMENT_PROPOSE]: async env => {
        const v = verifyOffer((env.body as { offer?: unknown } | null)?.offer);
        if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
        const offer = v.offer;
        if (env.from !== offer.author) throw new AccordError('forbidden', 'an offer must be sent by its author');
        const roles = rolesOf(offer, this.keys.did);
        if (!roles.length) throw new AccordError('forbidden', 'we are not a party to this offer');
        // the same offer once more (broken connection) — the previous acceptance; a concluded deal is not reset (spec
        // 04 §Message exchange)
        const have = this.deal(v.id);
        if (have) {
          const acc = have.agreement.acceptances.find(a => a.party === this.keys.did);
          if (acc) return replyTo(this.keys, env, { type: MT_AGREEMENT_ACCEPT, body: { acceptance: acc } as unknown as Json });
        }
        const now = Date.now();
        const myQuotes = offer.quotes.filter(q => q.issuer === this.keys.did);
        for (const q of myQuotes) {
          const stored = this.quote(q.id);
          if (!stored || stored.sig !== q.sig) throw new AccordError('forbidden', `quote ${q.id} was not issued by us`);
          if (Date.parse(q.expires_at) <= now) throw new AccordError('expired', `quote ${q.id} has expired`);
          // a quote is part of one agreement: there is no second deal for the same reserve (spec 04 §Quote)
          const used = this.usedBy(q.id);
          if ((used && used !== v.id) || (this.claiming.has(q.id) && this.claiming.get(q.id) !== v.id)) throw new AccordError('conflict', `quote ${q.id} is already part of another agreement`);
        }
        // the quotes are taken before the first wait: a second offer with the same quote arriving meanwhile is refused
        const principals: Record<string, PowerFields> = {};
        for (const q of myQuotes) this.claiming.set(q.id, v.id);
        try {
        // the author acts for someone else: the power of attorney is verified before everything else, revocation — by
        // the network at this moment
        for (const [role, p] of Object.entries(offer.principals ?? {})) {
          if (!this.behavior.powers) throw new AccordError('forbidden', 'deals by power of attorney are not accepted');
          const r = await verifyPower(p.power, { representative: offer.author, principal: p.principal, profile: offer.profile, role, check: this.behavior.powers });
          if (!r.ok) throw new AccordError('forbidden', r.errors.join('; '));
          principals[role] = r.fields;
        }
          if (this.behavior.accept) await this.behavior.accept(offer, { roles, myQuotes, principals });
          for (const q of myQuotes) writeFileAtomic(join(this.qDir, `${q.id}.used`), v.id + '\n');
        } finally { for (const q of myQuotes) if (this.claiming.get(q.id) === v.id) this.claiming.delete(q.id); }
        // the deal key from our quote is now the key of this deal in the network
        const keys = ((offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
        for (const r of roles) if (keys[r]) this.partyOf()?.bindKey(keys[r]!, v.id);
        const pay = (offer.terms as { payment?: { plan?: Json; keys?: Record<string, Did>; currency?: string } } | null)?.payment;
        if (pay?.plan !== undefined && pay.keys) this.partyOf()?.expectTerms?.(v.id, { plan: pay.plan, keys: pay.keys, ...(typeof pay.currency === 'string' ? { currency: pay.currency } : {}) });
        const acting = this.behavior.actingFor ? await this.behavior.actingFor(offer, { roles, myQuotes }) : null;
        const acceptance = acceptOffer(this.keys, offer, new Date(), acting ?? undefined);
        this.save({ id: v.id, status: 'accepted', agreement: { offer, acceptances: [acceptance] }, updated_at: new Date().toISOString() });
        return replyTo(this.keys, env, { type: MT_AGREEMENT_ACCEPT, body: { acceptance } as unknown as Json });
      },
      [MT_AGREEMENT_COMPLETE]: async env => {
        const a = (env.body as { agreement?: Agreement } | null)?.agreement;
        const v = verifyAgreement(a);
        if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
        if (!v.complete) throw new AccordError('bad_request', 'not all parties have signed');
        if (env.from !== v.offer.author) throw new AccordError('forbidden', 'the conclusion is reported by the offer author');
        const mine = this.deal(v.id);
        if (!mine) throw new AccordError('not_found', 'we did not accept this offer');
        if (mine.status !== 'concluded' && concludedLate(v.offer, Date.now())) throw new AccordError('expired', 'the offer deadline has passed: the agreement came too late');
        if (mine.status !== 'concluded') await this.conclude(v.id, a!);
        // the network may have been first: the full set of signatures is kept anyway
        else if (mine.agreement.acceptances.length < a!.acceptances.length) this.save({ ...mine, agreement: a! });
        return replyTo(this.keys, env, { type: MT_AGREEMENT_STORED, body: { id: v.id } });
      },
    };
    if (this.behavior.quote) h[MT_QUOTE_REQUEST] = async env => {
      const r = await this.behavior.quote!(env);
      const q = signQuote(this.keys, { to: env.from, profile: r.profile, request: env.body, terms: r.terms, ttlMs: r.ttlMs });
      writeJson(join(this.qDir, `${q.id}.json`), q);
      return replyTo(this.keys, env, { type: MT_QUOTE, body: { quote: q } as unknown as Json });
    };
    return h;
  }
}
