// Позиция каталога по схеме goods v0.3 (aox-indexer/examples/goods-indexer).
export interface Money { amount: number; currency: 'SGD' }
export interface Package { weight_g: number; length_mm: number; width_mm: number; height_mm: number; fragile?: boolean; storage?: 'ambient' | 'cold' | 'frozen' }
export interface Variant { sku: string; attributes: Record<string, string | number | boolean | string[]>; quantity?: number; price: Money; package: Package; stock: { location: string; quantity: number }[] }
export interface Listing {
  product_code: string; title: string; brand?: string; category: string; description?: string; gtin?: string;
  sale_unit: 'piece' | 'packed' | 'weight'; measure?: { unit: 'g' | 'ml' | 'mm' | 'piece'; tolerance_pct?: number };
  delivery_constraints?: { max_hours: number };
  specs?: Record<string, string | number | boolean | string[]>;
  variants: Variant[];
}
export const sgd = (amount: number): Money => ({ amount, currency: 'SGD' });
export const pkg = (weight_g: number, l: number, w: number, h: number, extra: Partial<Package> = {}): Package =>
  ({ weight_g, length_mm: l, width_mm: w, height_mm: h, ...extra });
/** Код из названия: латиница не нужна, хватает номера. */
export const code = (prefix: string, n: number) => `${prefix}-${String(n).padStart(3, '0')}`;
/** Штрихкод EAN-13 с правильной контрольной цифрой. */
export function ean13(digits12: string): string {
  const s = digits12.split('').reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
  return digits12 + ((10 - s % 10) % 10);
}
