// Asset code in the network (spec 12 §Issuers' money, §Securities, ADR 0091): money — an ISO 4217 currency code, a
// security — an ISIN (ISO 6166: country, 9 characters, check digit). One code per asset for everyone who issues it.

/** ISO 4217 currency code. */
export const isCurrencyCode = (c: unknown): c is string => typeof c === 'string' && /^[A-Z]{3}$/.test(c);

/** ISIN with a correct check digit (Luhn over digits, where letter A = 10 … Z = 35). */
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

/** Asset code: a currency or a security. */
export const isAssetCode = (c: unknown): c is string => isCurrencyCode(c) || isIsin(c);

/** Whose role it is to issue the asset: money — an issuer (a bank with a reserve), securities — a depository (register of holders). */
export const issuerRoleOf = (c: string): 'issuer' | 'depository' => isIsin(c) ? 'depository' : 'issuer';
