// Deals a representative has paid for with the principal's money (spec 04 §What the principal is told, ADR 0148). The representative tells the principal as soon as the
// money is spent; the principal checks the deal and can then return the goods or make a claim themselves. What nobody has told about is seen from the network.
import { join } from 'node:path';
import { AccordError, HttpChannel, createEnvelope, isSealed, keepTrying, keyPairFromHistory, fromB64u, openWithKey, principalsOf, readJson, replyTo, request, revealKey, roleKeySecret, seal, unseal, verifyAgreement, writeJson, MT_POWER_DEAL,
  type Agreement, type Channel, type Did, type HashId, type Json, type KeyPair, type MessageHandler, type PowerDeal, type Sealed } from 'accord-core';
import { checkClaim, isClaim, type ClaimTerms, type Party } from '../../accord-chain/src/index.ts';
import type { Agent } from './agent.ts';

/** A deal somebody has made for us with our money. claim — it is a claim they made about such a deal. */
export interface DealForUs extends PowerDeal { id: HashId; by: Did; at: string; claim?: true;
  /** Told by a member of this joint purse of ours: bought with its money (ADR 0150). */ purse?: string; /** The buyer's side, where we are not named ourselves. */ role?: string }
interface Saved { /** We are the representative: whom to tell. paid — the network has the money of the principal. */ telling: Record<string, { to: Did; paid?: true; told?: true }>;
  deals: Record<string, DealForUs>; /** Deals our allowances were spent into. */ spent: string[] }

/** The deal a claim is about, or the deal itself: there the principal is named. */
const firstOf = (a: Agreement): Agreement => isClaim(a.offer) ? (a.offer.terms as unknown as ClaimTerms).deal : a;
const sealedParts = (x: unknown, out: Sealed[] = []): Sealed[] => {
  if (isSealed(x)) out.push(x);
  else if (x && typeof x === 'object') for (const v of Object.values(x)) sealedParts(v, out);
  return out;
};

export class DealsOnBehalf {
  private s: Saved;
  private url: string | null = null;
  private party: Party | null = null;
  private readonly tries = new Map<string, () => void>();
  private readonly listeners = new Set<(d: DealForUs) => void>();
  constructor(private readonly agent: Agent, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) { this.s = readJson<Saved>(this.file, { telling: {}, deals: {}, spent: [] }); }
  private get file() { return join(this.agent.dir, 'on-behalf.json'); }
  private save() { writeJson(this.file, this.s); }

  /** Called by the agent when it has connected to the network. */
  attach(party: Party): void {
    this.party = party;
    const spent = (escrow: string, data: unknown) => {
      const moves = (data as { moves?: { escrow?: unknown }[] } | null)?.moves;
      if (!Array.isArray(moves) || !this.agent.allowancesOpened().some(a => a.escrow === escrow)) return;
      const fresh = moves.map(m => m?.escrow).filter((x): x is string => typeof x === 'string' && !this.s.spent.includes(x));
      if (fresh.length) { this.s.spent.push(...fresh); this.save(); }
    };
    party.on(e => { if (e.kind === 'fact') { const f = e.change.fact as unknown as { event?: string; data?: unknown } | null; if (f?.event === 'spend') spent(e.escrow, f.data); } });
    for (const a of this.agent.allowancesOpened()) for (const f of party.deal(a.escrow)?.facts ?? []) if (f.event === 'spend') spent(a.escrow, f.data);
    // stopped between the payment and telling about it
    for (const [id, t] of Object.entries(this.s.telling)) { if (!t.paid && (party.deal(id) || this.agent.closure(id))) { t.paid = true; this.save(); } this.send(id); }
  }
  /** Reachable at this address: it goes into the powers of attorney given from now on. */
  online(url: string) { this.url = url; }
  get address(): string | null { return this.url; }
  stop() { this.party = null; for (const off of this.tries.values()) off(); this.tries.clear(); }

  // ---------- the representative ----------
  /** Written down before the money is spent, so that a failure between the two does not leave the principal without a word. */
  prepare(id: HashId, principal: Did | null): void {
    const a = this.agent.deals.agreement(id), to = principal ?? (a ? Object.values(principalsOf(firstOf(a)))[0] : undefined);
    if (to && to !== this.agent.did && !this.s.telling[id]) { this.s.telling[id] = { to }; this.save(); }
  }
  paid(id: HashId, ok: boolean): void {
    const t = this.s.telling[id];
    if (!t || t.paid) return;
    if (ok) t.paid = true; else delete this.s.telling[id];
    this.save(); this.send(id);
  }
  /** The principal's address has become known (or changed). */
  known(principal: Did): void { for (const [id, t] of Object.entries(this.s.telling)) if (t.to === principal) { this.tries.get(id)?.(); this.tries.delete(id); this.send(id); } }
  private send(id: string): void {
    const t = this.s.telling[id];
    if (!t?.paid || t.told || this.tries.has(id) || !this.party || !this.agent.principalUrl(t.to)) return;
    const run = keepTrying(async () => {
      const sealed = await seal(await this.told(id as HashId) as unknown as Json, [t.to]);
      await request(this.channel(this.agent.principalUrl(t.to)!), this.agent.keys, createEnvelope(this.agent.keys, { to: t.to, type: MT_POWER_DEAL, body: { sealed } as unknown as Json }), MT_POWER_DEAL);
      t.told = true; this.save(); this.tries.delete(id);
    }, { hopeless: e => e instanceof AccordError && ['bad_request', 'forbidden'].includes(e.code), onError: e => { if (e instanceof AccordError) console.error(`telling the principal about ${id.slice(7, 15)}: ${e.message}`); } });
    this.tries.set(id, () => run.stop());
  }
  /** A deal of ours as we tell about it. */
  async told(id: HashId): Promise<PowerDeal> {
    const agreement = this.agent.deals.agreement(id), claim = isClaim(agreement?.offer), net = this.party;
    if (!agreement || !net) throw new Error('no such deal, or not connected');
    const opened: Record<string, string> = {}, urls: Record<Did, string> = {};
    for (const s of sealedParts(agreement.offer)) { const k = await revealKey(s, this.agent.keys).catch(() => null); if (k) opened[s.commit] = k; }
    for (const d of new Set(Object.values(agreement.offer.roles))) { const u = d === this.agent.did ? null : this.agent.deals.urlOf(id, d); if (u) urls[d] = u; }
    return { agreement, opened, urls, ...(claim ? {} : { key: roleKeySecret(net.keyFor(id)) }) };
  }

  // ---------- the principal ----------
  handlers(): Record<string, MessageHandler> {
    return { [MT_POWER_DEAL]: async env => {
      const sealed = (env.body as { sealed?: unknown } | null)?.sealed;
      if (!isSealed(sealed)) throw new AccordError('bad_request', 'a deal for a principal must be sealed');
      if (!this.party) throw new AccordError('unavailable', 'not connected to the Accord Network');
      const m = await unseal(sealed, this.agent.keys).catch(() => null) as unknown as PowerDeal | null, d = this.check(env.from, m);
      if (!this.s.deals[d.id]) {
        this.s.deals[d.id] = d; this.save();
        if (d.key) this.party.useKey(d.id, d.key);
        const closed = this.party.missedClosure(d.id); if (closed) this.agent.saveClosure(closed as never);
        for (const f of [...this.listeners]) f(d);
      }
      return replyTo(this.agent.keys, env, { type: MT_POWER_DEAL, body: { ok: true } });
    } };
  }
  /** The deal is signed by all, it is made in our name by whoever tells us, and its money comes back to us. */
  private check(from: Did, m: PowerDeal | null): DealForUs {
    const no = (t: string) => new AccordError('bad_request', t);
    if (!m?.agreement) throw no('{ agreement, opened, urls, key? }');
    const claim = isClaim(m.agreement.offer);
    let first = m.agreement, id: string;
    if (claim) { const c = checkClaim(m.agreement); if (c.claimant !== from) throw no('the claim is not by the sender'); first = c.terms.deal; id = c.id; }
    else { const v = verifyAgreement(m.agreement); if (!v.ok || !v.complete) throw no('the deal is not signed by all its sides'); id = v.id; }
    const role = Object.entries(principalsOf(first)).find(([r, d]) => d === this.agent.did && first.offer.roles[r] === from)?.[0];
    const pay = (first.offer.terms as { payment?: { keys?: Record<string, Did>; pay_to?: Record<string, { owner?: string }> } } | null)?.payment;
    if (!role || !this.agent.paysUs(pay?.pay_to?.[role]?.owner)) throw new AccordError('forbidden', 'this deal is not made for us with our money');
    // a stranger could name us in a deal of their own: either we have given this power of attorney, or our money is in the deal
    const power = (first.offer.principals?.[role]?.power as { document?: { id?: string } } | undefined)?.document?.id;
    if (!this.agent.powersGranted().some(p => p.document.id === power) && !this.party!.putIn(id)) throw new AccordError('unavailable', 'we do not see our money in this deal yet');
    if (m.key && this.keyOf(m.key)?.did !== pay?.keys?.[role]) throw no('the key is not the one of this role');
    return { ...this.saved(from, id, m, claim), role };
  }
  private saved(from: Did, id: string, m: PowerDeal, claim: boolean): DealForUs {
    const strings = (x: unknown) => Object.fromEntries(Object.entries((x ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
    return { id: id as HashId, by: from, at: new Date().toISOString(), agreement: m.agreement, opened: strings(m.opened), urls: strings(m.urls), ...(m.key ? { key: m.key } : {}), ...(claim ? { claim: true as const } : {}) };
  }
  /**
   * A member of our joint purse tells what was bought with its money (owner — of its address), or about their claim over such a purchase. Told twice: when the
   * money is spent and, with the key, when the deal is over.
   */
  fromMember(from: Did, purse: string, owner: string, m: PowerDeal): void {
    const no = (t: string) => new AccordError('bad_request', t), claim = isClaim(m?.agreement?.offer);
    let id: string, role: string | undefined;
    if (claim) {
      const c = checkClaim(m.agreement); id = c.id; role = 'claimant';
      if (c.claimant !== from || c.terms.payment.pay_to.claimant?.owner !== owner) throw no('the claim is not by this member about the money of the purse');
    } else {
      const v = verifyAgreement(m?.agreement);
      if (!v.ok || !v.complete) throw no('the deal is not signed by all its sides');
      const pay = (v.offer.terms as { payment?: { keys?: Record<string, Did>; pay_to?: Record<string, { owner?: string }> } } | null)?.payment;
      id = v.id; role = Object.entries(principalsOf(m.agreement)).find(([r, d]) => d === from && pay?.pay_to?.[r]?.owner === owner)?.[0];
      if (!role) throw no('the deal is not made for this member with the money of the purse');
      if (m.key && this.keyOf(m.key)?.did !== pay?.keys?.[role]) throw no('the key is not the one of this role');
    }
    const was = this.s.deals[id];
    if (was) { if (was.purse && !was.key && m.key) { was.key = m.key; this.save(); } return; }
    const d = this.s.deals[id] = { ...this.saved(from, id, m, claim), purse, role }; this.save();
    const closed = this.party?.missedClosure(d.id); if (closed) this.agent.saveClosure(closed as never);
    for (const f of [...this.listeners]) f(d);
  }
  private keyOf(s: NonNullable<PowerDeal['key']>): KeyPair | null {
    try { return keyPairFromHistory({ seed: fromB64u(s.seed), next: s.next, inception: s.inception, rotations: s.rotations, previous: [] }); } catch { return null; }
  }
  /** Every new deal somebody has made for us. */
  on(f: (d: DealForUs) => void): () => void { this.listeners.add(f); return () => { this.listeners.delete(f); }; }
  list(): DealForUs[] { return Object.values(this.s.deals); }
  get(id: string): DealForUs | null { return this.s.deals[id] ?? null; }
  /** A deal made in our own name with our money, and our role in it: we hold its key and act in it like the representative (ADR 0152). */
  mine(id: string): { agreement: Agreement; role: string } | null { const d = this.get(id); return d?.key && d.role && !d.purse && !d.claim ? { agreement: d.agreement, role: d.role } : null; }
  /** The key of our role in the deal: it signs that the goods are returned, for the tax (spec 12 §Tax back). */
  key(id: string): KeyPair | null { const k = this.get(id)?.key; return k ? this.keyOf(k) : null; }
  /** The terms with every sealed part the representative could open. */
  async terms(id: string): Promise<Json> {
    const d = this.get(id);
    if (!d) throw new Error('no such deal');
    const open = async (x: Json): Promise<Json> => isSealed(x) ? d.opened[x.commit] ? await openWithKey(x, d.opened[x.commit]!).catch(() => x as unknown as Json) : x as unknown as Json
      : Array.isArray(x) ? Promise.all(x.map(open)) : x && typeof x === 'object' ? Object.fromEntries(await Promise.all(Object.entries(x).map(async ([k, v]) => [k, await open(v)] as const))) : x;
    return open(d.agreement.offer.terms);
  }
  /** Our money spent from an allowance into deals nobody has told us about. */
  unexplained(): { agreement: string; amount: number; currency: string }[] {
    return this.s.spent.filter(id => !this.s.deals[id]).flatMap(id => { const m = this.party?.putIn(id); return m ? [{ agreement: id, ...m }] : []; });
  }
}
