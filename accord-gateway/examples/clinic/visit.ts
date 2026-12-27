import { recordId } from 'accord-core';
// Пример: приём в клинике и медкарта для ИИ-агентов через шлюз (clinic/v0, ADR 0014, 0015). ИИ ищет услугу
// (accord_search по схеме clinic), записывает человека (со страховкой, если есть полис), отменяет, подтверждает приём.
// Платит и показывает код на ресепшене только человек. Медкарту ИИ не читает: он видит только список документов
// (вид, кто выдал, сроки), а содержимое — человек на своей странице.
import { z } from 'zod';
import type { Did, Json, HashId } from 'accord-core';
import { quoteVisit, bookVisit, cancelVisit, confirmVisit, disputeVisit, type ChainRef, type ArbiterChoice } from '../../../accord-agent/examples/clinic/visit.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface ClinicOptions {
  chain: ChainRef; arbiters: ArbiterChoice;
  /** Страховые человека: did → адрес (полисы забираются оттуда). */
  insurers: Record<Did, string>;
}
export const POLICY_TYPE = 'insurance.health.policy';
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Раздел личной страницы человека: его медкарта и полисы целиком (ИИ этого не видит). */
export function documentsSection(gw: Gateway): string {
  const docs = gw.agent.documents.list().filter(h => h.document.type !== 'event.ticket');   // билеты — в своём разделе
  if (!docs.length) return '';
  return `<h2>Медкарта и документы</h2><ul>${docs.map(h => `<li><b>${esc(h.document.type)}</b> · выдан ${h.document.issued_at.slice(0, 10)}, до ${h.document.expires_at.slice(0, 10)}<pre style="white-space:pre-wrap">${esc(JSON.stringify(gw.agent.documents.fields(h.document.id), null, 1))}</pre></li>`).join('')}</ul>`;
}

/** Документы: список без содержимого и получение новых у клиник и страховых. Общие для сфер (аптека тоже ими пользуется). */
export function documentTools(o: { insurers: Record<Did, string> }) {
  return (gw: Gateway): Tool[] => [{
    name: 'docs_list', title: 'Документы человека',
    description: 'Документы человека (например, записи о приёме, рецепты, полисы): номер, вид, кто выдал, сроки, сколько раз ещё можно использовать. Содержимого нет — его видит только человек. Номер документа передают в сделку, которая его требует.',
    input: z.object({ type: z.string().optional() }),
    async run(x) {
      return { documents: gw.agent.documents.list(x.type ? String(x.type) : undefined).map(h => ({ id: h.document.id, type: h.document.type, issuer: h.document.sigs.at(-1)?.by ?? null,
        issued_at: h.document.issued_at, expires_at: h.document.expires_at, uses: h.document.uses })) } as unknown as Json;
    },
  }, {
    name: 'docs_fetch', title: 'Забрать новые документы',
    description: 'Забрать новые документы человека у тех, кто их выдаёт (по его сделкам и у его страховых). Документы зашифрованы для человека; ты получишь только число новых.',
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
    name: 'clinic_prepare', title: 'Записать к врачу',
    description: 'По находке из accord_search (схема clinic, тип clinic.service): котировка клиники на время — врач, цена и правила клиники (плата за неявку, неустойка, до какого времени отмена бесплатна). Если у человека есть полис и use_insurance не false — гарантия страховой: сколько платит она, сколько доплачивает человек (лимит, исключения вроде стоматологии решает страховая). Затем — подтверждение человека.',
    input: z.object({ hit: z.string(), at: z.string().describe('время приёма, ISO'), doctor: z.string().optional(), use_insurance: z.boolean().optional() }),
    async run(x) {
      const hit = book.get(String(x.hit));
      const policy = x.use_insurance === false ? null : gw.agent.documents.list(POLICY_TYPE).filter(h => Date.parse(h.document.expires_at) > Date.now() && o.insurers[h.document.sigs[0]!.by]).at(-1) ?? null;
      const insurance = policy ? { insurer: policy.document.sigs[0]!.by, url: o.insurers[policy.document.sigs[0]!.by]!, policy: policy.document.id } : null;
      let v;
      let note: string | null = null;
      try { v = await quoteVisit(gw.agent, hit, { at: new Date(String(x.at)), arbiters: o.arbiters, insurance, ...(x.doctor ? { doctor: String(x.doctor) } : {}) }); }
      catch (e) {
        if (!insurance) throw e;
        // страховая отказала (не покрывает, лимит исчерпан) — человеку можно записаться за свой счёт
        note = `страховая: ${(e as Error).message}; запись — за свой счёт`;
        v = await quoteVisit(gw.agent, hit, { at: new Date(String(x.at)), arbiters: o.arbiters, ...(x.doctor ? { doctor: String(x.doctor) } : {}) });
      }
      const m = (x: { amount: number; currency: string }) => `${x.amount / 100} ${x.currency}`;
      const details = { service: v.terms.service.title, doctor: v.terms.doctor.name, at: v.terms.at, price: v.price.price,
        insurer_pays: v.insurance?.share.insured ?? null, you_pay: v.pay.share, no_show_fee: v.price.no_show_fee, clinic_penalty_if_cancelled_by_clinic: v.price.penalty,
        free_cancel_until: new Date(Date.parse(v.terms.at) - v.terms.rules.free_cancel_before_ms).toISOString(), insurance_note: note } as unknown as Json;
      return askHuman(gw, `Записаться: ${v.terms.service.title}, ${v.terms.doctor.name}, ${v.terms.at}; вы платите ${m(v.pay.share)}${v.insurance ? ` (страховая — ${m(v.insurance.share.insured)})` : ''}, при неявке — ${m(v.price.no_show_fee)}`, details, async () => {
        const id = await bookVisit(gw.agent, v, { chain: o.chain });
        return { agreement: id, next: 'Записан. На ресепшене человек покажет код со своей страницы. После приёма — docs_fetch (запись о приёме, рецепты) и clinic_report received.' } as unknown as Json;
      }, { payee: payeeOf(hit), amount: v.pay.share, items: [{ id: recordId(hit.record), title: `${v.terms.service.title}, ${v.terms.at}`, quantity: 1 }] });
    },
  }, {
    name: 'clinic_report', title: 'Отмена, приём был, спор',
    description: 'cancel — отменить запись (до срока бесплатной отмены — всё вернётся, позже — клиника получит плату за неявку); received — приём был (выплата клинике сразу); disputed — спор о фактах (не приняли, не в срок).',
    input: z.object({ agreement: z.string(), event: z.enum(['cancel', 'received', 'disputed']), reason: z.string().optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, ev = String(x.event);
      if (!gw.agent.deals.agreement(id)) throw new Error('нет такой записи');
      const title = ev === 'cancel' ? 'Отменить запись к врачу' : ev === 'received' ? 'Подтвердить: приём был' : 'Открыть спор по приёму';
      return askHuman(gw, title, { agreement: id, event: ev, reason: x.reason ?? null } as unknown as Json, async () => {
        if (ev === 'disputed') { const c = await disputeVisit(gw.agent, id, String(x.reason ?? 'спор по приёму')); return { case: c.status } as unknown as Json; }
        const r = ev === 'cancel' ? await cancelVisit(gw.agent, id) : await confirmVisit(gw.agent, id);
        if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
        return { ok: true } as unknown as Json;
      });
    },
  }];
}

export const documentsSphere = (o: { insurers: Record<Did, string> }): Sphere => ({
  name: 'documents', title: 'Документы человека', always: true, tools: documentTools(o),
  about: 'Документы, выданные человеку: список и получение новых.',
});
export const clinicSphere = (o: ClinicOptions): Sphere => ({
  name: 'clinic', title: 'Приём в клинике', schemas: ['clinic'], tools: clinicTools(o),
  about: 'Запись к врачу со страховой или без, отмена, приём был, спор.',
});
