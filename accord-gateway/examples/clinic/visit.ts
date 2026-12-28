import { recordId } from 'accord-core';
// Example: a clinic visit and a health card for AI agents through the gateway (clinic/v0, ADR 0014, 0015). The AI looks for a service
// (accord_search with the clinic schema), books the person in (with insurance, if there is a policy), cancels, confirms the visit.
// Only the person pays and confirms the meeting at reception. The AI does not read the health card: it sees only the list of documents
// (type, who issued it, dates), while the person sees the contents on their page.
import { z } from 'zod';
import type { Did, Json, HashId } from 'accord-core';
import { quoteVisit, bookVisit, cancelVisit, confirmVisit, disputeVisit, type ChainRef, type ArbiterChoice } from '../../../accord-agent/examples/clinic/visit.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface ClinicOptions {
  chain: ChainRef; arbiters: ArbiterChoice;
  /** The person's insurers: did → address (policies are collected from there). */
  insurers: Record<Did, string>;
}
export const POLICY_TYPE = 'insurance.health.policy';
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Section of the person's personal page: their health card and policies in full (the AI does not see this). */
export function documentsSection(gw: Gateway): string {
  const docs = gw.agent.documents.list().filter(h => h.document.type !== 'event.ticket');   // tickets have their own section
  if (!docs.length) return '';
  return `<h2>Health card and documents</h2><ul>${docs.map(h => `<li><b>${esc(h.document.type)}</b> · issued ${h.document.issued_at.slice(0, 10)}, until ${h.document.expires_at.slice(0, 10)}<pre style="white-space:pre-wrap">${esc(JSON.stringify(gw.agent.documents.fields(h.document.id), null, 1))}</pre></li>`).join('')}</ul>`;
}

/** Documents: a list without contents, and collecting new ones from clinics and insurers. Shared by spheres (the pharmacy uses them too). */
export function documentTools(o: { insurers: Record<Did, string> }) {
  return (gw: Gateway): Tool[] => [{
    name: 'docs_list', title: 'The person\'s documents',
    description: 'The person\'s documents (for example, visit records, prescriptions, insurance policies): number, type, who issued it, dates, how many more times it can be used. The contents are not included: only the person sees them. Pass a document\'s number to a deal that requires it.',
    input: z.object({ type: z.string().optional() }),
    async run(x) {
      return { documents: gw.agent.documents.list(x.type ? String(x.type) : undefined).map(h => ({ id: h.document.id, type: h.document.type, issuer: h.document.sigs.at(-1)?.by ?? null,
        issued_at: h.document.issued_at, expires_at: h.document.expires_at, uses: h.document.uses })) } as unknown as Json;
    },
  }, {
    name: 'docs_fetch', title: 'Collect new documents',
    description: 'Collect the person\'s new documents from those who issue them (for their deals and from their insurers). The documents are encrypted for the person; you get only the number of new ones.',
    input: z.object({}),
    async run() {
      const from = new Map<Did, string>(Object.entries(o.insurers) as [Did, string][]);
      for (const { agreement: a } of gw.agent.deals.agreements()) {
        const url = (a.offer.terms as { clinic_url?: string }).clinic_url;
        if (a.offer.profile === 'clinic/v0' && url && a.offer.roles.clinic) from.set(a.offer.roles.clinic, url);
        const ou = (a.offer.terms as { organizer_url?: string }).organizer_url;
        if (a.offer.profile === 'tickets/v0' && ou && a.offer.roles.organizer) from.set(a.offer.roles.organizer, ou);
      }
      let n = 0;
      const errors: string[] = [];
      for (const [d, u] of from) { try { n += await gw.agent.fetchDocuments(d, u); } catch (e) { errors.push(`${d.slice(0, 20)}…: ${(e as Error).message}`); } }
      return { new: n, errors } as unknown as Json;
    },
  }];
}

export function clinicTools(o: ClinicOptions) {
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'clinic_prepare', title: 'Book a doctor',
    description: 'For a find from accord_search (schema clinic, type clinic.service): the clinic\'s quote for a time — the doctor, the price and the clinic\'s rules (no-show fee, penalty, until when cancelling is free). If the person has a policy and use_insurance is not false — the insurer\'s guarantee: how much it pays and how much the person pays (the insurer decides on the limit and on exclusions such as dentistry). Then the person confirms.',
    input: z.object({ hit: z.string(), at: z.string().describe('time of the visit, ISO'), doctor: z.string().optional(), use_insurance: z.boolean().optional() }),
    async run(x) {
      const hit = book.get(String(x.hit));
      const policy = x.use_insurance === false ? null : gw.agent.documents.list(POLICY_TYPE).filter(h => Date.parse(h.document.expires_at) > Date.now() && o.insurers[h.document.sigs[0]!.by]).at(-1) ?? null;
      const insurance = policy ? { insurer: policy.document.sigs[0]!.by, url: o.insurers[policy.document.sigs[0]!.by]!, policy: policy.document.id } : null;
      let v;
      let note: string | null = null;
      try { v = await quoteVisit(gw.agent, hit, { at: new Date(String(x.at)), arbiters: o.arbiters, insurance, ...(x.doctor ? { doctor: String(x.doctor) } : {}) }); }
      catch (e) {
        if (!insurance) throw e;
        // the insurer refused (not covered, limit used up) — the person can still book at their own expense
        note = `insurer: ${(e as Error).message}; the booking is at the person's own expense`;
        v = await quoteVisit(gw.agent, hit, { at: new Date(String(x.at)), arbiters: o.arbiters, ...(x.doctor ? { doctor: String(x.doctor) } : {}) });
      }
      const m = (x: { amount: number; currency: string }) => `${x.amount / 100} ${x.currency}`;
      const details = { service: v.terms.service.title, doctor: v.terms.doctor.name, at: v.terms.at, price: v.price.price,
        insurer_pays: v.insurance?.share.insured ?? null, you_pay: v.pay.share, no_show_fee: v.price.no_show_fee, clinic_penalty_if_cancelled_by_clinic: v.price.penalty,
        free_cancel_until: new Date(Date.parse(v.terms.at) - v.terms.rules.free_cancel_before_ms).toISOString(), insurance_note: note } as unknown as Json;
      return askHuman(gw, `Book: ${v.terms.service.title}, ${v.terms.doctor.name}, ${v.terms.at}; you pay ${m(v.pay.share)}${v.insurance ? ` (the insurer — ${m(v.insurance.share.insured)})` : ''}, for a no-show — ${m(v.price.no_show_fee)}`, details, async () => {
        const id = await bookVisit(gw.agent, v, { chain: o.chain });
        return { agreement: id, next: 'Booked. At reception the desk calls the person\'s phone over the near channel, and the person confirms the meeting on their own page. After the visit — docs_fetch (visit record, prescriptions) and clinic_report received.' } as unknown as Json;
      }, { payee: payeeOf(hit), amount: v.pay.share, items: [{ id: recordId(hit.record), title: `${v.terms.service.title}, ${v.terms.at}`, quantity: 1 }] });
    },
  }, {
    name: 'clinic_report', title: 'Cancel, visit took place, dispute',
    description: 'cancel — cancel the booking (before the free cancellation deadline everything returns; later the clinic gets the no-show fee); received — the visit took place (the clinic is paid out immediately); disputed — a dispute about facts (not seen, not on time).',
    input: z.object({ agreement: z.string(), event: z.enum(['cancel', 'received', 'disputed']), reason: z.string().optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, ev = String(x.event);
      if (!gw.agent.deals.agreement(id)) throw new Error('no such booking');
      const title = ev === 'cancel' ? 'Cancel the doctor\'s appointment' : ev === 'received' ? 'Confirm: the visit took place' : 'Open a dispute about the visit';
      return askHuman(gw, title, { agreement: id, event: ev, reason: x.reason ?? null } as unknown as Json, async () => {
        if (ev === 'disputed') { const c = await disputeVisit(gw.agent, id, String(x.reason ?? 'dispute about the visit')); return { case: c.status } as unknown as Json; }
        const r = ev === 'cancel' ? await cancelVisit(gw.agent, id) : await confirmVisit(gw.agent, id);
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
        return { ok: true } as unknown as Json;
      });
    },
  }];
}

export const documentsSphere = (o: { insurers: Record<Did, string> }): Sphere => ({
  name: 'documents', title: 'The person\'s documents', always: true, tools: documentTools(o),
  about: 'Documents issued to the person: a list, and collecting new ones.',
});
export const clinicSphere = (o: ClinicOptions): Sphere => ({
  name: 'clinic', title: 'Clinic visit', schemas: ['clinic'], tools: clinicTools(o),
  about: 'Booking a doctor with or without insurance, cancelling, reporting that the visit took place, a dispute.',
});
