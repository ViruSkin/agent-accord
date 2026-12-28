// Customs at the buyer's agent (ADR 0048): collect and verify the shop's invoice, calculate the duty itself by the public
// tariff, pay it into escrow to the customs of the destination country, receive the release and show it to the shop.
import { request, createEnvelope, HttpChannel, unseal, isSealed, verifyCredentialBundle, documentDigest, type Did, type Json, type HashId, type HeldDocument } from 'accord-core';
import { factBy } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, CUSTOMS_CLAIM, INVOICE_FIELDS, RELEASE_FIELDS, dutyOf, customsPlan, type InvoiceFields, type CustomsQuoteTerms } from '../customs/profile.ts';

export interface Place { did: Did; url: string }
export interface ChainRef { did: Did; url: string; chain: string }
const ask = async (agent: Agent, to: Place, type: string, body: Json) => (await request(new HttpChannel(to.url), agent.keys, createEnvelope(agent.keys, { to: to.did, type, body }), type)).body as Record<string, unknown>;

/** The invoice for an order: from the shop, to us, for this order. */
export async function fetchInvoice(agent: Agent, shop: Place, id: HashId): Promise<HeldDocument> {
  const s = (await ask(agent, shop, 'commerce.invoice', { agreement: id })).sealed;
  if (!isSealed(s)) throw new Error('the invoice must be sealed to us');
  const h = await unseal(s, agent.keys) as unknown as HeldDocument;
  if (h.document.holder !== agent.did || h.document.sigs[0]?.by !== shop.did) throw new Error('the invoice is not from this shop or not issued to us');
  if (!agent.documents.add([h]) && !agent.documents.get(h.document.id)) throw new Error('the fields are not from this invoice');
  if (agent.documents.present(h.document.id, ['order']).disclosures.find(d => d.name === 'order')?.value !== id) throw new Error('the invoice is for another order');
  return h;
}

/**
 * Clear customs: the declaration is the whole invoice; the duty follows the customs tariff and is recalculated by us; below the threshold the release
 * is immediate, otherwise the duty goes into escrow and the release comes on a network event. Returns the release document.
 */
export async function clearCustoms(agent: Agent, customs: Place, invoice: HeldDocument, o: { country: string; chain: ChainRef }): Promise<{ release: HeldDocument; duty: number }> {
  const presentation = agent.documents.present(invoice.document.id, [...INVOICE_FIELDS]);
  const quote = await agent.deals.requestQuote(customs.did, customs.url, { invoice: presentation as unknown as Json });
  const t = quote.terms as unknown as CustomsQuoteTerms;
  const cv = verifyCredentialBundle(t.credential, customs.did, (await agent.trust()).view);
  if (!cv.ok || cv.claims[CUSTOMS_CLAIM] !== o.country) throw new Error('this is not the customs of the destination country');
  const fields = Object.fromEntries(presentation.disclosures.map(d => [d.name, d.value])) as unknown as InvoiceFields;
  const duty = dutyOf(t.tariff, fields);
  if (duty !== t.duty.amount || t.invoice !== documentDigest(invoice.document)) throw new Error(`the duty does not follow the tariff: ${t.duty.amount}, should be ${duty}`);
  const take = async (): Promise<HeldDocument> => {
    await agent.fetchDocuments(customs.did, customs.url);
    const r = agent.documents.list('customs.release').find(h => h.document.sigs[0]?.by === customs.did && agent.documents.present(h.document.id, ['invoice']).disclosures[0]?.value === t.invoice);
    if (!r) throw new Error('there is no release');
    return r;
  };
  if (duty === 0) {
    if (!isSealed(t.release)) throw new Error('below the threshold customs must release at once');
    const h = await unseal(t.release, agent.keys) as unknown as HeldDocument;
    agent.documents.add([h]);
    return { release: h, duty };
  }
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `customs:${quote.id}`, me = agent.dealKey(ref);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { importer: agent.did, customs: customs.did }, quotes: [quote], urls: { [customs.did]: customs.url },
    terms: { invoice: presentation as unknown as Json, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.duty.currency, plan: customsPlan(t.term_ms),
      keys: { importer: me, customs: t.deal_key }, pay_to: { importer: agent.payTo(), customs: t.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`customs did not accept the declaration: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const cleared = new Promise<void>(r => { const off = agent.party!.on(e => { if (e.escrow === res.id && factBy(e, 'cleared', 'customs')) { off(); r(); } }); });
  const f = await agent.deals.fund(res.id, [{ cap: duty, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the duty was not locked: ${f.error}`);
  await cleared;
  return { release: await take(), duty };
}

/** Show the release to the shop, which then ships the goods. */
export async function showRelease(agent: Agent, shop: Place, id: HashId, release: HeldDocument) {
  return ask(agent, shop, 'commerce.release', { agreement: id, presentation: agent.documents.present(release.document.id, [...RELEASE_FIELDS]) as unknown as Json });
}
