// Deal client (spec 04): quotes, the agreement offer and collecting acceptances, payment and its facts in the network.
// Shared by a person's agent and an organization's node — whoever has keys, a folder and a connection to the network
// (the narrow DealParty interface).
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request, AccordError } from './http.ts';
import { createEnvelope, DEFAULT_SKEW_MS, type Channel } from './envelope.ts';
import { verifyQuote, MT_QUOTE_REQUEST, MT_QUOTE, type Quote } from './quote.ts';
import { offerId, createOffer, verifyAcceptance, verifyAgreement, partiesOf, rolesOf, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED, type Offer, type Acceptance, type Agreement } from './agreement.ts';
import { arbiterQuoteRequest, MT_ARBITER_WHERE, type ArbiterUrl, type DealTotal } from './arbitration.ts';
import { keySetOf, type KeyPair, type Did } from './identity.ts';
import { discover } from './discovery.ts';
import { verifyPower, type PowerCheck } from './power.ts';
import { HASH_ID_RE, type Json, type HashId } from './canonical.ts';
import { writeJson } from './store.ts';

/** The network connection the client needs: locking, deposit, fact, events (Party from accord-chain). */
export interface DealParty {
  lock(escrow: string, o: { plan: never; keys: Record<string, Did>; currency: string; lines: { cap: number; to: never }[]; cond?: { min: number; salt: string } }): Promise<unknown>;
  deposit(escrow: string, role: string, currency: string, lines: { payout: number; cap: number; to: never }[]): Promise<unknown>;
  /** Payment terms: the party recognizes only a deal opened on them and lines in this currency. */
  expectTerms?(escrow: string, payment: { plan: Json; keys: Record<string, Did>; currency?: string }): void;
  fact(escrow: string, role: string, event: string, data?: Record<string, Json>, amounts?: Record<string, { value: number; to: Did[] }>): Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(fn: (e: any) => void): () => unknown;
}
type R<P extends DealParty, K extends 'lock' | 'deposit' | 'fact'> = Awaited<ReturnType<P[K]>>;
type Addr<P extends DealParty> = Parameters<P['lock']>[1]['lines'][number]['to'];

/** Payment in the agreement terms: a private escrow of the Accord Network (amounts are in the lines, not in the plan). */
export interface ChainPaymentTerms<Plan = Json, Addr = Json> { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: Plan; keys: Record<string, Did>; pay_to: Record<string, Addr> }

type ChannelFactory = (url: string) => Channel;

export interface ProposeInput {
  profile: string;
  roles: Record<string, Did>;
  terms: Json;
  quotes: Quote[];
  /** Addresses of the parties' nodes (except ours). */
  urls: Record<Did, string>;
  ttlMs?: number;
  /** Our roles that we hold as a representative: role → principal and power of attorney (spec 04 §Deal by power of attorney). */
  principals?: Offer['principals'];
  /**
   * How to verify powers of attorney of parties accepting for someone else (their acceptance has a principal). Without
   * it such an acceptance is a refusal: we do not blindly conclude a deal in someone else's name.
   */
  powers?: PowerCheck;
  /** Party → on whose behalf it must accept (for example, as stated in its quote); otherwise — a refusal. */
  expectPrincipals?: Record<Did, Did>;
}

export type ProposeResult =
  | { ok: true; id: HashId; agreement: Agreement }
  | { ok: false; offer: Offer; refusals: { party: Did; reason: string }[] };

/** How long one address may keep us waiting when we look for a side of a deal. */
const LOCATE_MS = 10_000;

const fname = (id: string) => id.replace(':', '-');

export class DealClient<P extends DealParty = DealParty> {
  constructor(readonly dir: string, readonly keys: KeyPair, private readonly channel: ChannelFactory, private readonly party: P | null = null) { mkdirSync(this.aDir, { recursive: true }); }
  /** The address of an arbiter by the accreditors' journals: the one in a deal may be old. */
  arbiterUrl: ArbiterUrl = () => null;
  get aDir() { return join(this.dir, 'agreements'); }

  /** A quote directly from a node. The signature is checked: it is from this node and issued to us. */
  /**
   * An arbiter's quote: the deal amount is sealed for us and the arbiter (spec 06). The arbiter's keys for sealing come
   * from its card if we have not talked to it yet.
   */
  async requestArbiterQuote(arbiter: Did, url: string, profile: string, total: DealTotal): Promise<Quote> {
    if (!keySetOf(arbiter)) { const info = await discover(url); if (info.did !== arbiter) throw new Error('another participant is at the arbiter address'); }
    return this.requestQuote(arbiter, url, await arbiterQuoteRequest(profile, total, arbiter, this.keys.did));
  }

  async requestQuote(node: Did, url: string, body: Json): Promise<Quote> {
    const res = await request(this.channel(url), this.keys, createEnvelope(this.keys, { to: node, type: MT_QUOTE_REQUEST, body }), MT_QUOTE);
    const v = verifyQuote((res.body as { quote?: unknown } | null)?.quote, { issuer: node, to: this.keys.did, now: new Date() });
    if (!v.ok) throw new Error(`the quote failed verification: ${v.errors.join('; ')}`);
    return v.quote;
  }

  /**
   * Propose an agreement: send it to the parties, collect the acceptances, and once the set is complete
   * tell everyone it is concluded. If someone refused, there is no agreement.
   */
  async propose(input: ProposeInput): Promise<ProposeResult> {
    const offer = createOffer(this.keys, { profile: input.profile, roles: input.roles, terms: input.terms, quotes: input.quotes, ttlMs: input.ttlMs ?? 120_000, ...(input.principals ? { principals: input.principals } : {}) });
    const others = partiesOf(offer).filter(d => d !== this.keys.did);
    const acceptances: Acceptance[] = [];
    const refusals: { party: Did; reason: string }[] = [];
    await Promise.all(others.map(async party => {
      const url = input.urls[party];
      if (!url) { refusals.push({ party, reason: 'address unknown' }); return; }
      try {
        const res = await request(this.channel(url), this.keys, createEnvelope(this.keys, { to: party, type: MT_AGREEMENT_PROPOSE, body: { offer } as unknown as Json }), MT_AGREEMENT_ACCEPT);
        const a = (res.body as { acceptance?: Acceptance } | null)?.acceptance;
        const e = verifyAcceptance(a, offer);
        if (Date.now() > Date.parse(offer.expires_at) + DEFAULT_SKEW_MS) e.push('the acceptance came after the offer deadline');
        if (e.length || a!.party !== party) { refusals.push({ party, reason: e.join('; ') || 'acceptance is not from this party' }); return; }
        const want = input.expectPrincipals?.[party];
        if (want !== undefined && a!.principal?.principal !== want) { refusals.push({ party, reason: 'the party accepted on behalf of someone other than promised' }); return; }
        if (a!.principal) {
          if (!input.powers) { refusals.push({ party, reason: 'the party acts by power of attorney, and we did not undertake to verify those' }); return; }
          for (const [role, d] of Object.entries(offer.roles)) {
            if (d !== party) continue;
            const r = await verifyPower(a!.principal.power, { representative: party, principal: a!.principal.principal, profile: offer.profile, role, check: input.powers });
            if (!r.ok) { refusals.push({ party, reason: r.errors.join('; ') }); return; }
          }
        }
        acceptances.push(a!);
      } catch (err) { refusals.push({ party, reason: err instanceof AccordError ? err.message : (err as Error).message }); }
    }));
    if (refusals.length) return { ok: false, offer, refusals };
    const agreement: Agreement = { offer, acceptances };
    const v = verifyAgreement(agreement);
    if (!v.ok || !v.complete) return { ok: false, offer, refusals: [{ party: this.keys.did, reason: 'the agreement is incomplete' }] };
    this.save(v.id, agreement, input.urls);
    const pay = (offer.terms as { payment?: Partial<ChainPaymentTerms> } | null)?.payment;
    if (pay?.plan !== undefined && pay.keys) this.party?.expectTerms?.(v.id, { plan: pay.plan, keys: pay.keys, ...(typeof pay.currency === 'string' ? { currency: pay.currency } : {}) });
    await Promise.all(others.map(party => request(this.channel(input.urls[party]!), this.keys,
      createEnvelope(this.keys, { to: party, type: MT_AGREEMENT_COMPLETE, body: { agreement } as unknown as Json }), MT_AGREEMENT_STORED)));
    return { ok: true, id: v.id, agreement };
  }

  private payment(id: HashId): { a: Agreement; p: ChainPaymentTerms; party: P } {
    const a = this.agreement(id);
    if (!a) throw new Error('no such agreement');
    const p = (a.offer.terms as { payment?: ChainPaymentTerms } | null)?.payment;
    if (p?.mode !== 'chain-escrow') throw new Error('the agreement has no payment through the Accord Network');
    if (!this.party) throw new Error('no connection to the Accord Network');
    return { a, p, party: this.party };
  }

  /**
   * Lock the payment of the agreement (we are the payer): lines to the recipients. Only the buyer knows the line amounts
   * (and each recipient — its own), so they are passed by whoever composed the deal.
   */
  async fund(id: HashId, lines: { cap: number; to: Addr<P> }[], cond?: { min: number; salt: string }): Promise<R<P, 'lock'>> {
    const { p, party } = this.payment(id);
    return party.lock(id, { plan: p.plan as never, keys: p.keys, currency: p.currency, lines: lines as never, ...(cond ? { cond } : {}) }) as Promise<R<P, 'lock'>>;
  }

  /** A fulfillment fact (for example, "received" or "dispute"); amounts — hidden amounts and whom to open them to. */
  async fact(id: HashId, event: string, data: Record<string, Json> = {}, role?: string, amounts: Record<string, { value: number; to: Did[]; commit?: { cm: string; value: number; blind: string } }> = {}): Promise<R<P, 'fact'>> {
    const { a, party } = this.payment(id);
    const my = rolesOf(a.offer, this.keys.did);
    const r = role ?? (my.length === 1 ? my[0]! : undefined);
    if (!r || !my.includes(r)) throw new Error(`specify the role: ${my.join(', ')}`);
    return party.fact(id, r, event, data, amounts) as Promise<R<P, 'fact'>>;
  }

  /** Pay in a deposit (for example, the arbiter fee when opening a dispute): lines for the payouts we secure. */
  async deposit(id: HashId, lines: { payout: number; cap: number; to: Addr<P> }[], role = 'buyer'): Promise<R<P, 'deposit'>> {
    const { p, party } = this.payment(id);
    return party.deposit(id, role, p.currency, lines as never) as Promise<R<P, 'deposit'>>;
  }

  /** Events of our deals in the network — at the moment they happen. Returns an unsubscribe function. */
  watch(fn: Parameters<P['on']>[0]): () => unknown {
    if (!this.party) throw new Error('no connection to the Accord Network');
    return this.party.on(fn as never);
  }

  /** Keep a deal only we have signed — a claim (spec 06 §Claim). */
  keep(a: Agreement): void {
    const id = offerId(a.offer), pay = (a.offer.terms as { payment?: Partial<ChainPaymentTerms> } | null)?.payment;
    this.save(id, a);
    if (pay?.plan !== undefined && pay.keys) this.party?.expectTerms?.(id, { plan: pay.plan, keys: pay.keys, ...(typeof pay.currency === 'string' ? { currency: pay.currency } : {}) });
  }
  private save(id: HashId, a: Agreement, urls: Record<Did, string> = {}) {
    writeJson(join(this.aDir, `${fname(id)}.json`), { id, agreement: a, saved_at: new Date().toISOString(), urls });
  }
  /** Where a side of our deal was when we concluded it: for what comes after the deal — a return, a claim. */
  urlOf(id: HashId, party: Did): string | null {
    if (!this.agreement(id)) return null;
    return (JSON.parse(readFileSync(join(this.aDir, `${fname(id)}.json`), 'utf8')) as { urls?: Record<Did, string> }).urls?.[party] ?? null;
  }
  /**
   * Where a side of our deal is now: at the address we know, if it still answers there; otherwise the arbiters of the deal are asked — whoever moves tells them
   * (spec 06 §Claim, ADR 0144). An address counts only if the side itself answers at it with its signed card, and is remembered. Nobody knows — the old one.
   */
  async locate(id: HashId, side: Did): Promise<string | null> {
    const a = this.agreement(id), known = this.urlOf(id, side);
    if (!a || !partiesOf(a.offer).includes(side)) return null;
    const answers = async (url: string) => { if ((await discover(url, { signal: AbortSignal.timeout(LOCATE_MS) })).did !== side) throw new Error('another participant is at this address'); return url; };
    if (known && await answers(known).then(() => true, () => false)) return known;
    const t = a.offer.terms as { arbiter_quotes?: Quote[]; arbiter_urls?: Record<Did, string> } | null;
    const ask = async (q: Quote) => {
      const at = await this.arbiterUrl(q.issuer) ?? t?.arbiter_urls?.[q.issuer];
      if (!at || q.to !== this.keys.did) throw new Error('nobody to ask');
      const r = await request(this.channel(at), this.keys, createEnvelope(this.keys, { to: q.issuer, type: MT_ARBITER_WHERE, body: { quote: q.id, side } }), MT_ARBITER_WHERE);
      const url = (r.body as { url?: unknown } | null)?.url;
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('it does not know');
      return answers(url);
    };
    let off!: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, no) => { off = setTimeout(() => no(new Error('no answer')), 2 * LOCATE_MS); });
    const url = await Promise.race([Promise.any((t?.arbiter_quotes ?? []).map(ask)), late]).catch(() => null);
    clearTimeout(off);
    if (!url) return known;
    const p = join(this.aDir, `${fname(id)}.json`), saved = JSON.parse(readFileSync(p, 'utf8')) as { urls?: Record<Did, string> };
    writeJson(p, { ...saved, urls: { ...saved.urls, [side]: url } });
    return url;
  }
  agreement(id: HashId): Agreement | null {
    if (typeof id !== 'string' || !HASH_ID_RE.test(id)) return null;
    const p = join(this.aDir, `${fname(id)}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { agreement: Agreement }).agreement : null;
  }
  agreements(): { id: HashId; agreement: Agreement }[] {
    return readdirSync(this.aDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.aDir, f), 'utf8')));
  }
}
