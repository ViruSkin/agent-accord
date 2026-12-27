// Госуслуги у агента заявителя (профиль gov/v0, ADR 0039): котировка услуги (паспорт ведомства, пошлина по закону),
// заявление — паспорт и нужные документы других ведомств, только требуемые поля; пошлина в эскроу; документ забирает
// агент сам, когда ведомство его выдало (событие сети). Плюс проверяющий: кому заявитель показывает документ (банк,
// площадка, работодатель) — проверка подписей и отзыва в момент предъявления и событие, если документ отзовут потом.
import { seal, selectDisclosures, verifyCredentialBundle, verifyDocumentPresentation, statusTag, documentDigest,
  type Did, type Json, type Quote, type HashId, type HeldDocument, type DocumentPresentation, type Document } from 'accord-core';
import { documentRevocation } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { request, createEnvelope, HttpChannel } from 'accord-core';
import { PROFILE, AGENCY_CLAIM, COURT, govPlan, type CourtQuoteTerms, type AgencyQuoteTerms, type Money, type Requirement } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedService { agency: Did; url: string; quote: Quote; terms: AgencyQuoteTerms;
  /** Суд для обжалования (ADR 0046): его котировка с правилами, паспорт проверен. */
  court?: { did: Did; url: string; quote: Quote; terms: CourtQuoteTerms } }

/** Котировка услуги: паспорт ведомства — нужного вида; пошлина — как в каталоге. */
export async function quoteService(agent: Agent, a: { author: Did; url?: string | null }, o: { service: string; agency: string; fee: Money }): Promise<CheckedService> {
  if (!a.url) throw new Error('у ведомства неизвестен адрес');
  const quote = await agent.deals.requestQuote(a.author, a.url, { service: o.service });
  const t = quote.terms as unknown as AgencyQuoteTerms;
  const v = verifyCredentialBundle(t.credential, a.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт ведомства: ${v.errors.join('; ')}`);
  if (v.claims[AGENCY_CLAIM] !== o.agency) throw new Error('это не то ведомство');
  if (t.service !== o.service || t.fee.amount !== o.fee.amount || t.fee.currency !== o.fee.currency) throw new Error('пошлина или услуга не как в каталоге');
  if (!t.court) return { agency: a.author, url: a.url, quote, terms: t };
  // суд — государственный орган из того же реестра, его правила обжалования — в его котировке
  const cq = await agent.deals.requestQuote(t.court.did, t.court.url, {});
  const ct = cq.terms as unknown as CourtQuoteTerms;
  const cv = verifyCredentialBundle(ct.credential, t.court.did, (await agent.trust()).view);
  if (!cv.ok || cv.claims[AGENCY_CLAIM] !== COURT) throw new Error('суд для обжалования — не суд');
  return { agency: a.author, url: a.url, quote, terms: t, court: { did: t.court.did, url: t.court.url, quote: cq, terms: ct } };
}

/** Документ под требование: свой, нужного вида, не просрочен — самый свежий. */
function pick(agent: Agent, r: Requirement): HeldDocument {
  const h = agent.documents.list(r.type).filter(x => Date.parse(x.document.expires_at) > Date.now()).sort((a, b) => b.document.issued_at.localeCompare(a.document.issued_at))[0];
  if (!h) throw new Error(`нет документа ${r.type}`);
  return h;
}

/** Подать заявление: паспорт (человек, якорь) и нужные документы — только требуемые поля, всё запечатано для ведомства. */
export async function apply(agent: Agent, s: CheckedService, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('у заявителя нет паспорта');
  const documents: DocumentPresentation[] = s.terms.requires.map(r => agent.documents.present(pick(agent, r).document.id, r.fields));
  const ref = `gov:${s.quote.id}`, me = agent.dealKey(ref);
  const terms = {
    service: s.terms.service,
    application: await seal({ credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) }, documents } as unknown as Json, [s.agency]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: s.terms.fee.currency, plan: govPlan(s.terms.term_ms, s.court?.terms.rules),
      keys: { applicant: me, agency: s.terms.deal_key, ...(s.court ? { court: s.court.terms.deal_key } : {}) }, pay_to: { applicant: agent.payTo(), agency: s.terms.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { applicant: agent.did, agency: s.agency, ...(s.court ? { court: s.court.did } : {}) }, terms,
    quotes: [s.quote, ...(s.court ? [s.court.quote] : [])], urls: { [s.agency]: s.url, ...(s.court ? { [s.court.did]: s.court.url } : {}) } });
  if (!res.ok) throw new Error(`ведомство не приняло заявление: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: s.terms.fee.amount, to: s.terms.pay_to }]);
  if (!f.ok) throw new Error(`пошлина не заблокирована: ${f.error}`);
  return res.id;
}

/** Выдан ли документ: отпечаток из факта issued (null — ещё нет). */
export const issuedDigest = (agent: Agent, id: HashId): string | null =>
  ((agent.party?.deal(id)?.facts ?? []).find(x => x.event === 'issued' && x.role === 'agency')?.data as { about?: string } | undefined)?.about ?? null;

/** Забрать выданный документ: он должен совпасть с отпечатком в сети. */
export async function collect(agent: Agent, s: CheckedService, id: HashId): Promise<HeldDocument> {
  const digest = issuedDigest(agent, id);
  if (!digest) throw new Error('документ ещё не выдан');
  await agent.fetchDocuments(s.agency, s.url);
  const h = agent.documents.list(s.terms.doc_type).find(x => documentDigest(x.document) === digest);
  if (!h) throw new Error('ведомство не отдало документ, отпечаток которого записан в сети');
  return h;
}

/**
 * Следить за отзывом документов: сеть присылает событие всем, по метке его узнаёт только тот, у кого документ.
 * Считается только отзыв подписавшего документ.
 */
export function onRevoked(agent: Agent, docs: () => Document[], fn: (d: Document, by: Did) => void): () => void {
  return agent.party!.client.on(e => {
    if (e.kind !== 'document' || e.state !== 'revoked') return;
    for (const d of docs()) if (statusTag(d) === e.tag && d.sigs.some(s => s.by === e.by)) fn(d, e.by as Did);
  }) as () => void;
}

/**
 * Проверяющий (банк, площадка, работодатель): документ показал владелец; подписан нужным ведомством, в срок и не
 * отозван — по сети в момент предъявления. Возвращает поля, которые владелец показал.
 */
export async function checkPresented(agent: Agent, p: DocumentPresentation, holder: Did, req: { type: string; agency: string; chainUrl: string }): Promise<{ fields: Record<string, Json>; document: Document }> {
  const v = verifyDocumentPresentation(p, holder, (await agent.trust()).view);
  if (!v.ok) throw new Error(`документ: ${v.errors.join('; ')}`);
  if (v.document.type !== req.type) throw new Error('не тот документ');
  if (!v.signers.some(s => s.kind === 'organization' && s.claims[AGENCY_CLAIM] === req.agency)) throw new Error(`документ подписан не ведомством ${req.agency}`);
  const r = await documentRevocation(req.chainUrl, v.document);
  if (r) throw new Error('документ отозван');
  return { fields: v.fields, document: v.document };
}

/**
 * Обжаловать отказ (ADR 0046): жалоба — факт в сети в срок жалобы (останавливает возврат пошлины), дело — суду.
 * Решение суда придёт событием сети: upheld — пошлина назад, annulled — ведомство выдаёт документ.
 */
export async function appealRefusal(agent: Agent, id: HashId, s: CheckedService, reason: string) {
  if (!s.court) throw new Error('у этой услуги нет суда для обжалования');
  const refused = (agent.party?.deal(id)?.facts ?? []).find(f => f.event === 'refused' && f.role === 'agency');
  if (!refused) throw new Error('отказа нет — обжаловать нечего');
  const f = await agent.deals.fact(id, 'appealed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла жалобу');
  const res = await request(new HttpChannel(s.court.url), agent.keys, createEnvelope(agent.keys, { to: s.court.did, type: 'gov.appeal', body: { agreement: id } }), 'gov.appeal');
  return res.body as { accepted: boolean; decide_within_ms: number };
}
