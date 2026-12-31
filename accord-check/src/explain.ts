// One object from a file: what it is, and why it does not pass. Shows the bytes under the signature: most mistakes are in them.
import { envelopeSigningBytes, offerSigningBytes, quoteSigningBytes, recordSigningBytes, recordId, verifyAgreement, verifyEnvelope, verifyInfo, verifyOffer, verifyQuote, verifyRecord } from 'accord-core';

export interface Explained { kind: string; ok: boolean; errors: string[]; signed?: string; id?: string }
export function explain(raw: unknown): Explained {
  const x = raw as Record<string, unknown>, text = (b: Uint8Array) => new TextDecoder().decode(b);
  const errors = (v: { ok: boolean; errors?: string[] }) => v.ok ? [] : v.errors ?? [];
  const signed = (f: () => Uint8Array) => { try { return { signed: text(f()) }; } catch { return {}; } };
  if (!x || typeof x !== 'object') return { kind: 'unknown', ok: false, errors: ['expected a JSON object'] };
  if ('offer' in x && 'acceptances' in x) { const v = verifyAgreement(x); return { kind: 'agreement (04)', ok: v.ok, errors: errors(v as never) }; }
  if ('endpoints' in x) { try { verifyInfo(x); return { kind: 'participant card (10)', ok: true, errors: [] }; } catch (e) { return { kind: 'participant card (10)', ok: false, errors: [(e as Error).message] }; } }
  if ('from' in x && 'to' in x) { const v = verifyEnvelope(x); return { kind: 'envelope (10)', ok: v.ok, errors: errors(v), ...signed(() => envelopeSigningBytes(x as never)) }; }
  if ('issuer' in x && 'terms' in x) { const v = verifyQuote(x); return { kind: 'quote (04)', ok: v.ok, errors: errors(v), ...signed(() => quoteSigningBytes(x as never)) }; }
  if ('roles' in x) { const v = verifyOffer(x); return { kind: 'offer (04)', ok: v.ok, errors: errors(v), ...signed(() => offerSigningBytes(x as never)), ...(v.ok ? { id: v.id } : {}) }; }
  if ('author' in x && 'seq' in x) { const v = verifyRecord(x); return { kind: 'record (02)', ok: v.ok, errors: errors(v), ...signed(() => recordSigningBytes(x as never)), ...(v.ok ? { id: recordId(x as never) } : {}) }; }
  return { kind: 'unknown', ok: false, errors: ['not an envelope, record, quote, offer, agreement or card'] };
}
