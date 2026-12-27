// Пример: продажа за границу (ADR 0048). Магазин выписывает покупателю счёт — документ со строками, кодами HS и
// стоимостью; покупатель сам растамаживает его в стране назначения и показывает магазину выпуск таможни. Без выпуска
// магазин товар через границу не отправляет (пошлина уплачена заранее — посылка идёт без задержки на границе).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { draftDocument, signDocument, selectDisclosures, seal, replyTo, AccordError, verifyDocumentPresentation, documentDigest,
  type Did, type Json, type HashId, type TrustView, type MessageHandler, type HeldDocument } from 'accord-core';
import type { Node } from '../../src/node.ts';
import { INVOICE, RELEASE, CUSTOMS_CLAIM, type InvoiceLine, type InvoiceFields } from '../customs/profile.ts';

export interface ExportOptions { origin: string; ship_to: string[]; view: () => TrustView; log?: (s: string) => void }
interface ExportFile { invoices: Record<string, HeldDocument>; releases: Record<string, string> }
const fileOf = (node: Node) => join(node.dir, 'export.json');
const load = (node: Node): ExportFile => existsSync(fileOf(node)) ? JSON.parse(readFileSync(fileOf(node), 'utf8')) : { invoices: {}, releases: {} };
const save = (node: Node, f: ExportFile) => writeFileSync(fileOf(node), JSON.stringify(f));

/** Счёт по сделке: строки с кодами HS и стоимостью (из своей учётной системы), владелец — покупатель. */
export function issueInvoice(node: Node, id: HashId, o: { origin: string; items: InvoiceLine[]; currency: string }): HeldDocument {
  const d = node.deals().deal(id);
  if (!d) throw new Error('нет такой сделки');
  const c = node.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('у магазина нет паспорта');
  const fields: InvoiceFields = { seller: String(c.disclosures.find(x => x.name === 'legal_name')?.value ?? ''), origin: o.origin, order: id, items: o.items,
    total: { amount: o.items.reduce((s, l) => s + l.value, 0), currency: o.currency } };
  const draft = draftDocument({ type: INVOICE, holder: d.agreement.offer.roles.buyer!, fields: fields as unknown as Record<string, Json>, ttlMs: 365 * 86_400_000 });
  const held: HeldDocument = { document: signDocument(node.keys, draft.document), disclosures: draft.disclosures, signers: [{ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) }] };
  const f = load(node); f.invoices[id] = held; save(node, f);
  return held;
}

/** Есть ли выпуск таможни по этой сделке. */
export const releasedFor = (node: Node, id: HashId) => !!load(node).releases[id];

/** Отправить за границу: только с выпуском таможни, дальше — как обычная передача перевозчику. */
export async function shipAbroad(node: Node, id: HashId) {
  if (!releasedFor(node, id)) return { id: '' as HashId, ok: false, error: 'нет выпуска таможни страны назначения', height: 0 };
  return node.fact(id, 'handed_over');
}

export function exportHandlers(node: Node, o: ExportOptions): Record<string, MessageHandler> {
  const buyerOf = (id: HashId, from: Did) => { const d = node.deals().deal(id); if (!d || d.agreement.offer.roles.buyer !== from) throw new AccordError('forbidden', 'это не ваш заказ'); return d; };
  return {
    // счёт забирает покупатель этой сделки
    'commerce.invoice': async env => {
      const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
      buyerOf(id, env.from);
      const inv = load(node).invoices[id];
      if (!inv) throw new AccordError('not_found', 'счёт ещё не выписан');
      return replyTo(node.keys, env, { type: 'commerce.invoice', body: { sealed: await seal(inv as unknown as Json, [env.from]) } as unknown as Json });
    },
    // выпуск: подписан таможней страны, куда мы отправляем; на этот счёт и эту сделку; владелец — покупатель
    'commerce.release': async env => {
      const b = (env.body ?? {}) as { agreement?: unknown; presentation?: unknown };
      const id = String(b.agreement ?? '') as HashId;
      buyerOf(id, env.from);
      const inv = load(node).invoices[id];
      if (!inv) throw new AccordError('not_found', 'счёт не выписан');
      const v = verifyDocumentPresentation(b.presentation, env.from, o.view());
      if (!v.ok) throw new AccordError('forbidden', `выпуск: ${v.errors.join('; ')}`);
      const country = v.signers.find(s => s.kind === 'organization' && typeof s.claims[CUSTOMS_CLAIM] === 'string')?.claims[CUSTOMS_CLAIM] as string | undefined;
      if (v.document.type !== RELEASE || !country) throw new AccordError('forbidden', 'выпуск должна подписать таможня');
      if (!o.ship_to.includes(country) || v.fields.country !== country) throw new AccordError('forbidden', `в ${country} мы не отправляем`);
      if (v.fields.order !== id || v.fields.invoice !== documentDigest(inv.document)) throw new AccordError('forbidden', 'выпуск — по другому счёту');
      const f = load(node); f.releases[id] = v.document.id; save(node, f);
      o.log?.(`заказ ${id}: выпуск таможни ${country} получен — отправляем`);
      return replyTo(node.keys, env, { type: 'commerce.release', body: { ok: true } });
    },
  };
}
