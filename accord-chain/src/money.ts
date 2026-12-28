// Writing amounts in Accord currencies: the sign ¤ before the currency's symbol or code. ADR 0009
const SYMBOLS: Record<string, string> = { THB: '฿', USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: '¥', RUB: '₽', INR: '₹', KRW: '₩', VND: '₫' };
const MINOR: Record<string, number> = { JPY: 0, KRW: 0, VND: 0 };

/** ¤฿1 250.50 — the amount is in minimal units (satang, cents). */
export function formatAccord(amount: number, currency: string, opts: { code?: boolean } = {}): string {
  const d = MINOR[currency] ?? 2;
  const neg = amount < 0; const a = Math.abs(amount);
  const whole = Math.floor(a / 10 ** d), frac = a % 10 ** d;
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const num = d && frac ? `${w}.${frac.toString().padStart(d, '0')}` : w;
  const sym = SYMBOLS[currency];
  const s = opts.code || !sym ? `¤${currency} ${num}` : `¤${sym}${num}`;
  return neg ? '−' + s : s;
}
