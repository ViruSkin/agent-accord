// Доверенность (spec 04 §Сделка по доверенности, ADR 0096): документ у представителя — от чьего имени и в каких
// пределах он заключает сделки. Подписывает доверитель (по согласию) или орган, которому сторона доверяет назначать
// представителей (по закону: опека, родитель). Проверяет каждая сторона, которой предлагают сделку; отзыв — операцией
// сети document.revoke (spec 09 §Документы у владельца), все узнают в тот же момент.
import { draftDocument, signDocument, verifyDocumentPresentation, type Document, type DocumentPresentation, type HeldDocument } from './document.ts';
import { profileName } from './agreement.ts';
import type { TrustView, PresentationBody } from './credential.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';

/** Вид документа доверенности — общий для всех сфер: его знает ядро. */
export const POWER_TYPE = 'accord.power';
/** consent — доверитель подписал сам; law — назначил орган (опека, суд, родитель по свидетельству о рождении). */
export type PowerBasis = 'consent' | 'law';
/** Пределы: имена профилей сфер (без версии) и роли; '*' — любые. Срок — срок самого документа. */
export interface PowerScope { profiles: string[]; roles: string[] }
export interface PowerFields extends PowerScope { principal: Did; basis: PowerBasis }
export const POWER_FIELDS = ['principal', 'basis', 'profiles', 'roles'] as const;

/**
 * Выдать доверенность. signer — паспорт подписывающего (доверителя или органа) с раскрытыми утверждениями: его
 * проверит каждый, кому представитель её покажет. Для basis 'law' подписывает орган (keys — его ключи).
 */
export function issuePower(keys: KeyPair, input: { representative: Did; principal?: Did; basis?: PowerBasis; scope: PowerScope; ttlMs: number; signer: PresentationBody; now?: Date }): HeldDocument {
  const basis = input.basis ?? 'consent';
  const principal = input.principal ?? keys.did;
  if (basis === 'consent' && principal !== keys.did) throw new Error('доверенность по согласию подписывает сам доверитель');
  if (principal === input.representative) throw new Error('представитель — не сам доверитель');
  const scopeErr = scopeErrors(input.scope);
  if (scopeErr.length) throw new Error(scopeErr.join('; '));
  const fields: PowerFields = { principal, basis, profiles: input.scope.profiles, roles: input.scope.roles };
  const { document, disclosures } = draftDocument({ type: POWER_TYPE, holder: input.representative, fields: fields as unknown as Record<string, Json>, ttlMs: input.ttlMs, ...(input.now ? { now: input.now } : {}) });
  if (input.signer.credential.subject !== keys.did) throw new Error('паспорт подписывающего — не его');
  return { document: signDocument(keys, document), disclosures, signers: [input.signer] };
}

function scopeErrors(s: Partial<PowerScope> | undefined): string[] {
  const ok = (a: unknown) => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === 'string' && x.length > 0);
  return !s || !ok(s.profiles) || !ok(s.roles) ? ['пределы: profiles и roles — непустые списки строк'] : [];
}

/** Показать доверенность стороне сделки: все поля нужны проверяющему. */
export const presentPower = (h: HeldDocument): DocumentPresentation => ({ document: h.document, disclosures: h.disclosures.filter(d => (POWER_FIELDS as readonly string[]).includes(d.name)), signers: h.signers });

/** Покрывает ли доверенность сделку этого профиля в этой роли. */
export const powerCovers = (f: PowerScope, profile: string, role: string) =>
  (f.profiles.includes('*') || f.profiles.includes(profileName(profile))) && (f.roles.includes('*') || f.roles.includes(role));

export interface PowerCheck {
  /** Картина доверия проверяющего: по ней проверяются паспорта подписавших. */
  view(): TrustView;
  /** Отозвана ли доверенность (запрос к сети в момент проверки); без него отзыв не проверяется. */
  revoked?(doc: Document): Promise<boolean>;
  /** Кому проверяющий доверяет назначать представителей по закону (basis 'law'): по паспорту подписавшего. */
  authority?(signer: { did: Did; kind: string; issuer: Did; claims: Record<string, Json> }): boolean;
}

export type PowerResult = { ok: true; fields: PowerFields; document: Document } | { ok: false; errors: string[] };

/**
 * Проверить доверенность: предъявляет представитель (holder), от имени principal, на сделку profile в роли role.
 * По согласию — среди подписавших сам доверитель; по закону — подписавший, которому проверяющий доверяет это
 * (authority). Затем — отзыв в сети, если проверяющий его спрашивает.
 */
export async function verifyPower(raw: unknown, o: { representative: Did; principal: Did; profile: string; role: string; check: PowerCheck; now?: Date }): Promise<PowerResult> {
  const v = verifyDocumentPresentation(raw, o.representative, o.check.view(), o.now ? { now: o.now } : {});
  if (!v.ok) return { ok: false, errors: v.errors.map(e => 'доверенность: ' + e) };
  if (v.document.type !== POWER_TYPE) return { ok: false, errors: ['это не доверенность'] };
  const f = v.fields as unknown as Partial<PowerFields>;
  const e = scopeErrors(f as PowerScope);
  if (e.length) return { ok: false, errors: e };
  if (f.principal !== o.principal) return { ok: false, errors: ['доверенность от другого доверителя'] };
  if (f.basis === 'consent') { if (!v.signers.some(s => s.did === o.principal)) return { ok: false, errors: ['доверенность не подписана доверителем'] }; }
  else if (f.basis === 'law') { if (!o.check.authority || !v.signers.some(s => o.check.authority!(s))) return { ok: false, errors: ['представительство по закону: подписавшему мы назначать представителей не доверяем'] }; }
  else return { ok: false, errors: ['basis: consent | law'] };
  if (!powerCovers(f as PowerScope, o.profile, o.role)) return { ok: false, errors: [`доверенность не покрывает ${profileName(o.profile)} в роли ${o.role}`] };
  if (o.check.revoked && await o.check.revoked(v.document)) return { ok: false, errors: ['доверенность отозвана'] };
  return { ok: true, fields: f as PowerFields, document: v.document };
}
