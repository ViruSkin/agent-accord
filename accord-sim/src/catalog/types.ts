// Позиция каталога по схеме goods v0.3 (accord-indexer/examples/goods-indexer). Деньги — в сатангах (1/100 бата).
export interface Money { amount: number; currency: string }
export interface Package { weight_g: number; length_mm: number; width_mm: number; height_mm: number; fragile?: boolean; storage?: 'ambient' | 'cold' | 'frozen' }
export interface Variant { sku: string; attributes: Record<string, string | number | boolean | string[]>; quantity?: number; price: Money; package: Package; stock: { location: string; quantity: number }[] }
export interface Listing {
  product_code: string; title: string; brand?: string; category: string; description?: string; gtin?: string;
  sale_unit: 'piece' | 'packed' | 'weight'; measure?: { unit: 'g' | 'ml' | 'mm' | 'piece'; tolerance_pct?: number };
  delivery_constraints?: { max_hours: number };
  specs?: Record<string, string | number | boolean | string[]>;
  variants: Variant[];
}
/** Цена в батах → деньги в сатангах. */
export const thb = (baht: number): Money => ({ amount: Math.round(baht * 100), currency: 'THB' });
/** Цена «как на ценнике»: до 100 ฿ — целые баты; до 1000 — на 5 или 9; дальше — …90 и …900. */
export function shelfPrice(baht: number): number {
  if (baht < 100) return Math.max(1, Math.round(baht));
  if (baht < 1000) { const t = Math.floor(baht / 10) * 10; return baht - t >= 7 ? t + 9 : t + 5; }
  if (baht < 10_000) return Math.floor(baht / 100) * 100 + 90;
  return Math.floor(baht / 1000) * 1000 + 900;
}
export const pkg = (weight_g: number, l: number, w: number, h: number, extra: Partial<Package> = {}): Package =>
  ({ weight_g, length_mm: l, width_mm: w, height_mm: h, ...extra });
export const code = (prefix: string, n: number) => `${prefix}-${String(n).padStart(3, '0')}`;
/** Штрихкод EAN-13 с правильной контрольной цифрой (885 — Таиланд). Номера вымышленные. */
export function ean13(digits12: string): string {
  const s = digits12.split('').reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
  return digits12 + ((10 - s % 10) % 10);
}
