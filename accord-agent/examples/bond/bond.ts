// An author's bond to a venue (bond/v0) at a person's agent: put it up, get it back, complain about someone else's record, explain to the arbiter.
import { gatherLot } from '../../../accord-chain/src/index.ts';
import { seatParts, withSeat, createEnvelope, request, HttpChannel, MT_ARBITER_EVIDENCE, MT_ARBITER_CASE, type Did, type Json, type HashId, type Quote, type ArbiterCase } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { BOND_PROFILE, BOND_PAYOUT, MT_BOND_COMPLAINT, MT_BOND_COMPLAINT_OK, bondPlan, type BondQuoteTerms, type Complaint, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }
export interface Bond { id: HashId; deposit: Money; term_ms: number; until: string; arbiters: Did[]; arbiter_fee: number }

/** What the venue wants for the bond (the venue's quote). what — what the bond is for (a listing, an eyewitness). */
export async function bondTerms(agent: Agent, host: Peer, what: Json): Promise<{ quote: Quote; terms: BondQuoteTerms }> {
  const quote = await agent.deals.requestQuote(host.did, host.url, { what });
  return { quote, terms: quote.terms as unknown as BondQuoteTerms };
}

/**
 * Put up a bond: the lot is among the common arbiters (the venue has its list, the person has arbiters accredited by their
 * accreditors) whose fee is within both parties' caps. The deal is author ↔ venue, the bond is in network escrow.
 */
export async function postBond(agent: Agent, host: Peer, what: Json, o: { chain: ChainRef; maxDeposit?: number; arbiters?: { did: Did; url: string }[] }): Promise<Bond> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const { quote, terms: t } = await bondTerms(agent, host, what);
  if (o.maxDeposit !== undefined && t.deposit.amount > o.maxDeposit) throw new Error(`the bond of ${t.deposit.amount / 100} is above the approved ${o.maxDeposit / 100}`);
  const mine = o.arbiters ?? (await agent.trust()).arbiters().map(a => ({ did: a.did, url: a.url }));
  const { seat, terms: lot } = await gatherLot(agent.deals, BOND_PROFILE, t.deposit, { trusted: mine, fee_cap: t.arbiter_fee_cap }, [t], t.arbiter_fee_cap);
  if (!seat) throw new Error('no arbiter in common with the venue has a suitable fee: we do not put up a bond without an arbiter');
  const parts = seatParts(seat);
  const ref = `bond:${quote.id}`;
  const terms = { what: { bond: t.what }, ...lot,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.deposit.currency, plan: withSeat(bondPlan(t.term_ms), seat),
      keys: { author: agent.dealKey(ref), host: t.deal_key, ...parts.keys }, pay_to: { author: agent.payTo(), host: t.pay_to, ...parts.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: BOND_PROFILE, roles: { author: agent.did, host: host.did }, terms, quotes: [quote], urls: { [host.did]: host.url } });
  if (!res.ok) throw new Error(`the bond was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: t.deposit.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the bond was not locked: ${f.error}`);
  return { id: res.id, deposit: t.deposit, term_ms: t.term_ms, until: new Date(Date.now() + t.term_ms).toISOString(), arbiters: seat.candidates.map(c => c.did), arbiter_fee: seat.fee.amount };
}

/** Get the bond back early (if there is no dispute). */
export async function withdrawBond(agent: Agent, id: HashId): Promise<void> {
  const r = await agent.deals.fact(id, 'withdrawn', {}, 'author');
  if (!r.ok && !/closed/.test(r.error ?? '')) throw new Error(`the bond was not returned: ${r.error}`);
}

/** Complain to the venue about a record. The venue opens the dispute, putting up its own deposit for the arbiter. */
export async function complain(agent: Agent, host: Peer, c: { about: string; text: string; evidence: string[] }): Promise<Complaint> {
  const res = await request(new HttpChannel(host.url), agent.keys, createEnvelope(agent.keys, { to: host.did, type: MT_BOND_COMPLAINT, body: c as unknown as Json }), MT_BOND_COMPLAINT_OK);
  return res.body as unknown as Complaint;
}

/** The author's explanations to the arbiter in a dispute over their bond. */
export async function bondEvidence(agent: Agent, arbiter: Peer, id: HashId, text: string, data: Json = null): Promise<ArbiterCase> {
  const res = await request(new HttpChannel(arbiter.url), agent.keys, createEnvelope(agent.keys, { to: arbiter.did, type: MT_ARBITER_EVIDENCE, body: { agreement: id, text, data } }), MT_ARBITER_CASE);
  return res.body as unknown as ArbiterCase;
}
export { BOND_PAYOUT };
