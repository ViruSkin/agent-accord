// Storage contract at the owner's agent (storage/v0, ADR 0058): hire a storage for a file with proof deadlines,
// lock the payment for all deadlines, upload the file with deadlines counted from the locking and accept the proofs by event:
// the held_k fact and the proof itself have arrived — check it against the network beacon and the root from the receipt; if valid, accept it (the payout for
// the period), if not, tell the person (a dispute goes to the arbiter). Not proven in time — the network itself returns the money for the period.
import { commonArbiters, pickArbiter, putBlob, subscribePossession, possessionErrors, blobId, type Did, type Json, type HashId, type Quote, type PossessionProof, type StorageReceipt } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { beaconAt } from '../../../accord-chain/src/index.ts';
import { STORAGE_PROFILE, ev, proofHash, storagePlan, type Money, type StorageQuoteTerms, type StorageTimes } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }
export interface StorageContract { id: HashId; receipt: StorageReceipt; terms: StorageQuoteTerms; stop(): void }

export async function hireStorage(agent: Agent, st: Peer, bytes: Uint8Array, o: StorageTimes & {
  chain: ChainRef; validators: Did[]; maxPerCheck: number; arbiters?: Peer[];
  onAccepted?: (k: number) => void; onViolation?: (k: number, why: string) => void;
}): Promise<StorageContract> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const blob = blobId(bytes), times: StorageTimes = { checks_ms: o.checks_ms, window_ms: o.window_ms, review_ms: o.review_ms };
  const quote = await agent.deals.requestQuote(st.did, st.url, { blob, size: bytes.length, ...times });
  const t = quote.terms as unknown as StorageQuoteTerms;
  if (t.blob !== blob || JSON.stringify(t.checks_ms) !== JSON.stringify(o.checks_ms)) throw new Error('the quote is not for our file or not for our deadlines');
  if (t.price_per_check.amount > o.maxPerCheck) throw new Error(`price ${t.price_per_check.amount / 100} per period is above the approved ${o.maxPerCheck / 100}`);
  const total = { amount: t.price_per_check.amount * t.checks_ms.length, currency: t.price_per_check.currency };
  // the arbiter is drawn by lot from those common with the storage whose fee is within the storage's cap
  const mine = o.arbiters ?? (await agent.trust()).arbiters().map(a => ({ did: a.did, url: a.url }));
  const quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine.map(a => a.did))) {
    try { quotes.push(await agent.deals.requestArbiterQuote(d, mine.find(a => a.did === d)!.url, STORAGE_PROFILE, total)); } catch { /* unavailable */ }
  }
  const fee = (q: Quote) => ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pick = pickArbiter(quotes.filter(q => fee(q) <= t.arbiter_fee_max).map(q => q.issuer), `storage|${quote.id}`);
  if (!pick) throw new Error('there is no arbiter in common with the storage');
  const aq = quotes.find(q => q.issuer === pick)!, at = aq.terms as unknown as { deal_key: Did; pay_to: StorageQuoteTerms['pay_to'] };
  const ref = `storage:${quote.id}`;
  const terms = { storage: { blob, size: bytes.length }, arbiter_quotes: quotes as unknown as Json,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: total.currency, plan: storagePlan(times),
      keys: { owner: agent.dealKey(ref), storage: t.deal_key, arbiter: at.deal_key }, pay_to: { owner: agent.payTo(), storage: t.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: STORAGE_PROFILE, roles: { owner: agent.did, storage: st.did, arbiter: pick }, terms, quotes: [quote, aq],
    urls: { [st.did]: st.url, [pick]: mine.find(a => a.did === pick)!.url } });
  if (!res.ok) throw new Error(`the storage did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  const party = agent.party!;
  party.bind(ref, res.id);
  const opened = new Promise<number>(r => { const off = party.on(e => { const d = party.deal(res.id); if (e.escrow === res.id && d?.funded_at !== undefined) { off(); r(d.funded_at); } }); });
  const f = await agent.deals.fund(res.id, t.checks_ms.map(() => ({ cap: t.price_per_check.amount, to: t.pay_to })));
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  const funded = party.deal(res.id)?.funded_at ?? await opened;
  const checks = t.checks_ms.map(ms => new Date(funded + ms));
  const receipt = await putBlob(st.url, agent.keys, st.did, bytes, new Date(checks.at(-1)!.getTime() + o.window_ms + 86_400_000), { checks });

  // the proof and the held_k fact each arrive as their own event: we check once both are here
  const proofs = new Map<string, PossessionProof>(), done = new Set<number>();
  const check = async (k: number) => {
    if (done.has(k)) return;
    const fact = party.deal(res.id)?.facts.find(x => x.event === ev('held', k) && x.role === 'storage');
    const h = (fact?.data as { proof?: string } | undefined)?.proof;
    const p = h ? proofs.get(h) : undefined;
    if (!p) return;
    done.add(k);
    const beacon = await beaconAt(o.chain.url, Date.parse(p.check), { chain: o.chain.chain, validators: o.validators });
    const errs = beacon ? possessionErrors(p, { storage: st.did, owner: agent.did, blob: blob as HashId, root: receipt.root!, size: bytes.length, check: checks[k]!.toISOString(), beacon }) : ['there is no beacon for the deadline'];
    if (errs.length) { o.onViolation?.(k, errs.join('; ')); return; }
    const r = await agent.deals.fact(res.id, ev('accepted', k), {}, 'owner');
    if (r.ok) o.onAccepted?.(k); else o.onViolation?.(k, `not accepted by the network: ${r.error}`);
  };
  const recheck = () => { for (let k = 0; k < checks.length; k++) void check(k); };
  const sub = subscribePossession(st.url, agent.keys, st.did, blob as HashId, ps => { for (const p of ps) proofs.set(proofHash(p), p); recheck(); }, { keep: true });
  const off = party.on(e => { if (e.escrow === res.id && e.kind === 'fact') recheck(); });
  return { id: res.id, receipt, terms: t, stop: () => { sub.close(); off(); } };
}
