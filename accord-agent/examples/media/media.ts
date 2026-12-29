// Subscriptions and purchases at a person's agent (profile media/v0, ADR 0017): a subscription with consent "renew until cancelled, at no
// more than X" — the agent renews it itself at the end of the period (a one-shot trigger at the contract deadline, not polling), a price rise is
// a question for the person; cancellation; buying forever and renting; watching with a holder proof; private channel posts.
import { factBy } from '../../../accord-chain/src/index.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unseal, request, createEnvelope, fetchLog, holderProofFromQr, decryptWithKey, isKeyed, type Did, type Json, type HashId, type HeldDocument, type Quote, writeJson } from 'accord-core';
import type { OnBehalf } from '../../src/device.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, ACCESS_TYPE, MT_PLAY, MT_KEY, mediaPlan, type MediaQuoteTerms, type AccessFields, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Service { did: Did; url: string }
interface Sub { service: Service; plan: string; max: number; active: boolean; until: string; chain: ChainRef }

const subsFile = (a: Agent) => join(a.dir, 'media-subscriptions.json');
const subs = (a: Agent): Record<string, Sub> => existsSync(subsFile(a)) ? JSON.parse(readFileSync(subsFile(a), 'utf8')) as Record<string, Sub> : {};
const saveSubs = (a: Agent, s: Record<string, Sub>) => writeJson(subsFile(a), s);
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** What to do when it cannot be renewed automatically (the price rose, the service refused): ask the person. */
const listeners = new Set<(e: { service: Did; plan: string; reason: string; price?: Money }) => void>();
export const onRenewalProblem = (fn: (e: { service: Did; plan: string; reason: string; price?: Money }) => void) => { listeners.add(fn); return () => listeners.delete(fn); };

/** Buy access: a subscription (plan) or an item; after — renew back to back with the previous period. Returns the deal and the access document. */
export async function purchase(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { chain: ChainRef; after?: string; maxPrice?: number }): Promise<{ id: HashId; access: HeldDocument; price: Money }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const holder = agent.holderKey(`media:${crypto.randomUUID()}`);
  const { id, price } = await buy(agent, svc, what, { ...o, holder });
  await agent.fetchDocuments(svc.did, svc.url);
  const access = agent.documents.list(ACCESS_TYPE).find(h => h.document.holder === holder);
  if (!access) throw new Error('the service did not issue access');
  return { id, access, price };
}

/**
 * Buy by power of attorney (spec 04 §Deal by power of attorney): the representative pays and runs the deal, access is issued to
 * the holder key given by the principal (holder); the principal collects the document from the service themselves.
 */
/** allowance — pay from the principal's allowance (ADR 0097) instead of own money. */
export async function purchaseFor(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { chain: ChainRef; principal: Did; holder: Did; maxPrice?: number; allowance?: string; quoted?: { quote: Quote; price: Money } }): Promise<{ id: HashId; price: Money }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  return buy(agent, svc, what, { ...o, principals: agent.actingFor(o.principal, PROFILE, 'buyer'), ...(o.allowance ? { from: { principal: o.principal, allowance: o.allowance } } : {}) });
}

/** The price of access for this holder key; the quote is good for the purchase until it expires. */
export async function quoteMedia(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { holder: Did; after?: string }): Promise<{ quote: Quote; price: Money }> {
  const quote = await agent.deals.requestQuote(svc.did, svc.url, { ...what, holder: o.holder, ...(o.after ? { after: o.after } : {}) });
  const t = quote.terms as unknown as MediaQuoteTerms;
  if (t.holder !== o.holder) throw new Error('the holder key in the quote is not ours');
  return { quote, price: (await unseal(t.price as never, agent.keys) as unknown as { price: Money }).price };
}

async function buy(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { chain: ChainRef; holder: Did; after?: string; maxPrice?: number; principals?: Parameters<Agent['deals']['propose']>[0]['principals']; from?: OnBehalf; quoted?: { quote: Quote; price: Money } }): Promise<{ id: HashId; price: Money }> {
  const { quote, price } = o.quoted ?? await quoteMedia(agent, svc, what, o), t = quote.terms as unknown as MediaQuoteTerms;
  if (o.maxPrice !== undefined && price.amount > o.maxPrice) throw Object.assign(new Error(`price ${price.amount / 100} is above the approved ${o.maxPrice / 100}`), { price });
  const ref = `media:${quote.id}`, payer = agent.payer(o.from);
  const terms = { what: t.what as unknown as Json, service_url: svc.url, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: price.currency, plan: mediaPlan({ issue_ms: 10 * 60_000 }),
    keys: { buyer: agent.dealKey(ref), provider: t.deal_key }, pay_to: { buyer: payer.pay_to, provider: t.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, provider: svc.did }, terms, quotes: [quote], urls: { [svc.did]: svc.url }, ...(o.principals ? { principals: o.principals } : {}) });
  if (!res.ok) throw new Error(`the service did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const issued = new Promise<void>(r => { const off = agent.party!.on(e => { if (e.escrow === res.id && factBy(e, 'issued', 'provider')) { off(); r(); } }); });
  const f = await payer.fund(res.id, [{ cap: price.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  await issued;
  return { id: res.id, price };
}

/**
 * Subscribe: the first period now, after that the agent renews by itself, exactly at the end of the period, if the price is not above maxPrice.
 * This is the person's consent; to cancel it, use cancelSubscription.
 */
export async function subscribe(agent: Agent, svc: Service, plan: string, o: { chain: ChainRef; maxPrice: number }) {
  const r = await purchase(agent, svc, { plan }, { chain: o.chain, maxPrice: o.maxPrice });
  const all = subs(agent);
  all[svc.did] = { service: svc, plan, max: o.maxPrice, active: true, until: fieldsOf(r.access).until, chain: o.chain };
  saveSubs(agent, all);
  arm(agent, svc.did);
  return r;
}
/** Cancel a subscription: there will be no next period; the paid period remains valid until its end. */
export function cancelSubscription(agent: Agent, service: Did) {
  const all = subs(agent); if (all[service]) { all[service]!.active = false; saveSubs(agent, all); }
  const t = timers.get(agent.did + service); if (t) { clearTimeout(t); timers.delete(agent.did + service); }
}
/** Set one-shot renewal triggers for all active subscriptions (after the agent starts). */
export function resumeSubscriptions(agent: Agent) { for (const [d, s] of Object.entries(subs(agent))) if (s.active) arm(agent, d as Did); }
export function stopRenewals(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); } }

/** Maximum setTimeout delay (~24.8 days): with a longer one the timer fires at once, so a long period is set in parts. */
const MAX_DELAY = 2 ** 31 - 1;
/** Renew no earlier than a minute before the end of the period: a safeguard against any trigger failure. */
const RENEW_EARLY_MS = 60_000;

function arm(agent: Agent, service: Did) {
  const s = subs(agent)[service];
  if (!s?.active) return;
  const k = agent.did + service;
  const old = timers.get(k); if (old) clearTimeout(old);
  // a deadline from the contract: exactly at the end of the period, once (a long period in parts, each part also a one-shot trigger)
  const left = Date.parse(s.until) - Date.now();
  timers.set(k, setTimeout(() => { timers.delete(k); if (left > MAX_DELAY) arm(agent, service); else void renew(agent, service); }, Math.max(0, Math.min(left, MAX_DELAY))));
}
async function renew(agent: Agent, service: Did) {
  const s = subs(agent)[service];
  if (!s?.active) return;
  if (Date.parse(s.until) - Date.now() > RENEW_EARLY_MS) { arm(agent, service); return; }   // too early — the period is still running
  try {
    const r = await purchase(agent, { ...s.service, url: await agent.at(s.service.did, s.service.url) }, { plan: s.plan }, { chain: s.chain, after: s.until, maxPrice: s.max });
    const all = subs(agent); all[service]!.until = fieldsOf(r.access).until; saveSubs(agent, all);
    arm(agent, service);
  } catch (e) {
    const all = subs(agent); all[service]!.active = false; saveSubs(agent, all);
    for (const fn of listeners) fn({ service, plan: s.plan, reason: (e as Error).message, ...((e as { price?: Money }).price ? { price: (e as { price: Money }).price } : {}) });
  }
}
export const subscription = (agent: Agent, service: Did): Sub | null => subs(agent)[service] ?? null;
export const fieldsOf = (h: HeldDocument) => Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as AccessFields;

/** The person's access documents for the service that are valid now. */
const accessNow = (agent: Agent, name?: string) => agent.documents.list(ACCESS_TYPE).filter(h => { const f = fieldsOf(h); return (!name || f.service === name) && Date.parse(f.from) <= Date.now() && Date.now() < Date.parse(f.until); });

/** Watch or listen: go through own access documents and show the service a holder proof. */
export async function play(agent: Agent, svc: Service, item: string): Promise<{ title: string; content: string }> {
  let last = 'no valid access';
  for (const h of accessNow(agent)) {
    try {
      const res = await request(agent.reach(svc.did, svc.url), agent.keys, createEnvelope(agent.keys, { to: svc.did, type: MT_PLAY, body: { item, proof: holderProofFromQr(agent.holderCode(h.document.id, agent.did)) as unknown as Json } }), MT_PLAY);
      return res.body as { title: string; content: string };
    } catch (e) { last = (e as Error).message; }
  }
  throw new Error(last);
}

/** Channel posts: the channel's journal is open, posts are encrypted with the period key; we get the keys through our subscription and keep them. */
export async function readPosts(agent: Agent, svc: Service): Promise<{ at: string; text: string | null }[]> {
  const kf = join(agent.dir, 'media-keys.json');
  const keys = existsSync(kf) ? JSON.parse(readFileSync(kf, 'utf8')) as Record<string, string> : {};
  const { records } = await fetchLog(agent.reach(svc.did, svc.url), agent.keys, svc.did);
  const out: { at: string; text: string | null }[] = [];
  for (const r of records.filter(x => x.type === 'media.post')) {
    const b = r.body as { epoch: number; at: string; body: unknown };
    const kid = `${svc.did}#${b.epoch}`;
    if (!keys[kid]) for (const h of agent.documents.list(ACCESS_TYPE).filter(x => fieldsOf(x).kind === 'subscription')) {
      try {
        const res = await request(agent.reach(svc.did, svc.url), agent.keys, createEnvelope(agent.keys, { to: svc.did, type: MT_KEY, body: { epoch: b.epoch, proof: holderProofFromQr(agent.holderCode(h.document.id, agent.did)) as unknown as Json } }), MT_KEY);
        keys[kid] = ((await agent.unsealForHolder((res.body as { key: unknown }).key, h.document.holder)) as { key: string }).key;
        writeJson(kf, keys);
        break;
      } catch { /* this subscription does not cover the period */ }
    }
    out.push({ at: b.at, text: keys[kid] && isKeyed(b.body) ? ((await decryptWithKey(b.body, keys[kid]!)) as { text: string }).text : null });
  }
  return out;
}
