// Example: selling abroad (ADR 0048). The shop issues the buyer an invoice — a document with lines, HS codes and
// values; the buyer clears it through customs in the destination country and shows the shop the customs release. Without a release
// the shop does not send goods across the border (the duty is paid in advance — the parcel is not held at the border).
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

/** Invoice for a deal: lines with HS codes and values (from the shop's own records), the holder is the buyer. */
export function issueInvoice(node: Node, id: HashId, o: { origin: string; items: InvoiceLine[]; currency: string }): HeldDocument {
  const d = node.deals().deal(id);
  if (!d) throw new Error('no such deal');
  const c = node.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('the shop has no passport');
  const fields: InvoiceFields = { seller: String(c.disclosures.find(x => x.name === 'legal_name')?.value ?? ''), origin: o.origin, order: id, items: o.items,
    total: { amount: o.items.reduce((s, l) => s + l.value, 0), currency: o.currency } };
  const draft = draftDocument({ type: INVOICE, holder: d.agreement.offer.roles.buyer!, fields: fields as unknown as Record<string, Json>, ttlMs: 365 * 86_400_000 });
  const held: HeldDocument = { document: signDocument(node.keys, draft.document), disclosures: draft.disclosures, signers: [{ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) }] };
  const f = load(node); f.invoices[id] = held; save(node, f);
  return held;
}

/** Whether there is a customs release for this deal. */
export const releasedFor = (node: Node, id: HashId) => !!load(node).releases[id];

/** Send abroad: only with a customs release, then like a usual handover to the carrier. */
export async function shipAbroad(node: Node, id: HashId) {
  if (!releasedFor(node, id)) return { id: '' as HashId, ok: false, error: 'no customs release from the destination country', height: 0 };
  return node.fact(id, 'handed_over');
}

export function exportHandlers(node: Node, o: ExportOptions): Record<string, MessageHandler> {
  const buyerOf = (id: HashId, from: Did) => { const d = node.deals().deal(id); if (!d || d.agreement.offer.roles.buyer !== from) throw new AccordError('forbidden', 'this is not your order'); return d; };
  return {
    // the buyer of this deal collects the invoice
    'commerce.invoice': async env => {
      const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
      buyerOf(id, env.from);
      const inv = load(node).invoices[id];
      if (!inv) throw new AccordError('not_found', 'the invoice has not been issued yet');
      return replyTo(node.keys, env, { type: 'commerce.invoice', body: { sealed: await seal(inv as unknown as Json, [env.from]) } as unknown as Json });
    },
    // release: signed by the customs of the country we ship to; for this invoice and this deal; the holder is the buyer
    'commerce.release': async env => {
      const b = (env.body ?? {}) as { agreement?: unknown; presentation?: unknown };
      const id = String(b.agreement ?? '') as HashId;
      buyerOf(id, env.from);
      const inv = load(node).invoices[id];
      if (!inv) throw new AccordError('not_found', 'no invoice issued');
      const v = verifyDocumentPresentation(b.presentation, env.from, o.view());
      if (!v.ok) throw new AccordError('forbidden', `release: ${v.errors.join('; ')}`);
      const country = v.signers.find(s => s.kind === 'organization' && typeof s.claims[CUSTOMS_CLAIM] === 'string')?.claims[CUSTOMS_CLAIM] as string | undefined;
      if (v.document.type !== RELEASE || !country) throw new AccordError('forbidden', 'the release must be signed by customs');
      if (!o.ship_to.includes(country) || v.fields.country !== country) throw new AccordError('forbidden', `we do not ship to ${country}`);
      if (v.fields.order !== id || v.fields.invoice !== documentDigest(inv.document)) throw new AccordError('forbidden', 'the release is for another invoice');
      const f = load(node); f.releases[id] = v.document.id; save(node, f);
      o.log?.(`order ${id}: customs release ${country} received — shipping`);
      return replyTo(node.keys, env, { type: 'commerce.release', body: { ok: true } });
    },
  };
}
