// Код актива в сети (spec 12 §Деньги эмитентов, §Ценные бумаги, ADR 0091): деньги — код валюты ISO 4217, ценная
// бумага — ISIN (ISO 6166: страна, 9 знаков, контрольная цифра). Код один на актив у всех, кто его выпускает.

/** Код валюты ISO 4217. */
export const isCurrencyCode = (c: unknown): c is string => typeof c === 'string' && /^[A-Z]{3}$/.test(c);

/** ISIN с верной контрольной цифрой (Луна по цифрам, где буква A = 10 … Z = 35). */
export function isIsin(c: unknown): c is string {
  if (typeof c !== 'string' || !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(c)) return false;
  const digits = [...c.slice(0, 11)].map(ch => /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)).join('');
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return (10 - (sum % 10)) % 10 === Number(c[11]);
}

/** Код актива: валюта или ценная бумага. */
export const isAssetCode = (c: unknown): c is string => isCurrencyCode(c) || isIsin(c);

/** Чья роль выпускать актив: деньги — эмитент (банк с резервом), бумаги — депозитарий (реестр владельцев). */
export const issuerRoleOf = (c: string): 'issuer' | 'depository' => isIsin(c) ? 'depository' : 'issuer';
