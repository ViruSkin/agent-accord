// Таможня у агента покупателя (ADR 0048): счёт магазина — забрать и проверить, пошлину посчитать самому по открытому
// тарифу, уплатить в эскроу таможне страны назначения, получить выпуск и показать его магазину.
import { request, createEnvelope, HttpChannel, unseal, isSealed, verifyCredentialBundle, documentDigest, type Did, type Json, type HashId, type HeldDocument } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, CUSTOMS_CLAIM, INVOICE_FIELDS, RELEASE_FIELDS, dutyOf, customsPlan, type InvoiceFields, type CustomsQuoteTerms } from '../customs/profile.ts';

export interface Place { did: Did; url: string }
export interface ChainRef { did: Did; url: string; chain: string }
const ask = async (agent: Agent, to: Place, type: string, body: Json) => (await request(new HttpChannel(to.url), agent.keys, createEnvelope(agent.keys, { to: to.did, type, body }), type)).body as Record<string, unknown>;

/** Счёт по заказу: от магазина, на нас, на этот заказ. */
export async function fetchInvoice(agent: Agent, shop: Place, id: HashId): Promise<HeldDocument> {
  const s = (await ask(agent, shop, 'commerce.invoice', { agreement: id })).sealed;
  if (!isSealed(s)) throw new Error('счёт должен быть запечатан для нас');
  const h = await unseal(s, agent.keys) as unknown as HeldDocument;
  if (h.document.holder !== agent.did || h.document.sigs[0]?.by !== shop.did) throw new Error('счёт не от этого магазина или не на нас');
  agent.documents.add([h]);
  if (agent.documents.present(h.document.id, ['order']).disclosures.find(d => d.name === 'order')?.value !== id) throw new Error('счёт по другому заказу');
  return h;
}

/**
 * Растаможить: декларация — счёт целиком; пошлина — по тарифу таможни, пересчитана нами; до порога — выпуск сразу,
 * иначе — пошлина в эскроу, выпуск по событию сети. Возвращает документ выпуска.
 */
export async function clearCustoms(agent: Agent, customs: Place, invoice: HeldDocument, o: { country: string; chain: ChainRef }): Promise<{ release: HeldDocument; duty: number }> {
  const presentation = agent.documents.present(invoice.document.id, [...INVOICE_FIELDS]);
  const quote = await agent.deals.requestQuote(customs.did, customs.url, { invoice: presentation as unknown as Json });
  const t = quote.terms as unknown as CustomsQuoteTerms;
  const cv = verifyCredentialBundle(t.credential, customs.did, (await agent.trust()).view);
  if (!cv.ok || cv.claims[CUSTOMS_CLAIM] !== o.country) throw new Error('это не таможня страны назначения');
  const fields = Object.fromEntries(presentation.disclosures.map(d => [d.name, d.value])) as unknown as InvoiceFields;
  const duty = dutyOf(t.tariff, fields);
  if (duty !== t.duty.amount || t.invoice !== documentDigest(invoice.document)) throw new Error(`пошлина не по тарифу: ${t.duty.amount}, должно быть ${duty}`);
  const take = async (): Promise<HeldDocument> => {
    await agent.fetchDocuments(customs.did, customs.url);
    const r = agent.documents.list('customs.release').find(h => h.document.sigs[0]?.by === customs.did && agent.documents.present(h.document.id, ['invoice']).disclosures[0]?.value === t.invoice);
    if (!r) throw new Error('выпуска нет');
    return r;
  };
  if (duty === 0) {
    if (!isSealed(t.release)) throw new Error('до порога таможня должна выпустить сразу');
    const h = await unseal(t.release, agent.keys) as unknown as HeldDocument;
    agent.documents.add([h]);
    return { release: h, duty };
  }
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `customs:${quote.id}`, me = agent.dealKey(ref);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { importer: agent.did, customs: customs.did }, quotes: [quote], urls: { [customs.did]: customs.url },
    terms: { invoice: presentation as unknown as Json, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.duty.currency, plan: customsPlan(t.term_ms),
      keys: { importer: me, customs: t.deal_key }, pay_to: { importer: agent.payTo(), customs: t.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`таможня не приняла декларацию: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const cleared = new Promise<void>(r => { const off = agent.party!.on(e => { if (e.escrow === res.id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'cleared') { off(); r(); } }); });
  const f = await agent.deals.fund(res.id, [{ cap: duty, to: t.pay_to }]);
  if (!f.ok) throw new Error(`пошлина не заблокирована: ${f.error}`);
  await cleared;
  return { release: await take(), duty };
}

/** Показать выпуск магазину — тот отправит товар. */
export async function showRelease(agent: Agent, shop: Place, id: HashId, release: HeldDocument) {
  return ask(agent, shop, 'commerce.release', { agreement: id, presentation: agent.documents.present(release.document.id, [...RELEASE_FIELDS]) as unknown as Json });
}
