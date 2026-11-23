// Продукты (Сингапур): молочное, выпечка, овощи и фрукты на развес, мясо и рыба, заморозка, бакалея.
// Цены — в долларах SGD; пищевая ценность — на 100 г (белки/жиры/углеводы в мг).
import type { Rand } from '../random.ts';
import { code, ean13, pkg, sgd, type Listing } from './types.ts';

type Storage = 'ambient' | 'cold' | 'frozen';
interface FoodDef {
  title: string; cat: string; unit: 'packed' | 'piece' | 'weight'; measure?: 'g' | 'ml';
  sizes: { attr: 'net_weight_g' | 'volume'; v: number; pkg: [number, number, number, number]; price: [number, number] }[];
  storage: Storage; shelf: number; kcal: number; p: number; fa: number; c: number; allergens: string[]; comp: string;
  fragile?: boolean; hours: number; origin?: string[]; fat10?: number; tolerance?: number;
}
const F: FoodDef[] = [
  { title: 'Fresh Milk 3.2%', cat: 'food.dairy', unit: 'packed', measure: 'ml', sizes: [{ attr: 'volume', v: 1000, pkg: [1060, 75, 75, 245], price: [2.95, 3.95] }, { attr: 'volume', v: 2000, pkg: [2080, 105, 105, 270], price: [5.2, 6.8] }],
    storage: 'cold', shelf: 10, kcal: 62, p: 3200, fa: 3200, c: 4800, allergens: ['milk'], comp: 'fresh cow milk', hours: 12, fat10: 32, origin: ['Australia', 'New Zealand', 'Malaysia'] },
  { title: 'Greek Yogurt Plain', cat: 'food.dairy', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 500, pkg: [540, 110, 110, 90], price: [4.5, 7.95] }],
    storage: 'cold', shelf: 21, kcal: 97, p: 9000, fa: 5000, c: 3900, allergens: ['milk'], comp: 'milk, live cultures', hours: 12, fat10: 50 },
  { title: 'Cheddar Cheese Block', cat: 'food.dairy', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 250, pkg: [265, 140, 90, 30], price: [5.95, 9.5] }],
    storage: 'cold', shelf: 90, kcal: 402, p: 25000, fa: 33000, c: 1300, allergens: ['milk'], comp: 'milk, salt, cultures, enzyme', hours: 24, fat10: 330, origin: ['New Zealand', 'Australia'] },
  { title: 'Soy Milk Unsweetened', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [{ attr: 'volume', v: 1000, pkg: [1050, 75, 75, 245], price: [2.2, 3.4] }],
    storage: 'cold', shelf: 14, kcal: 33, p: 3300, fa: 1800, c: 600, allergens: ['soy'], comp: 'water, soybeans', hours: 24 },
  { title: 'Silken Tofu', cat: 'food.soy', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 300, pkg: [320, 120, 90, 45], price: [1.2, 2.1] }],
    storage: 'cold', shelf: 10, kcal: 55, p: 4800, fa: 2700, c: 2000, allergens: ['soy'], comp: 'water, soybeans, coagulant', hours: 12 },
  { title: 'Wholemeal Bread Loaf', cat: 'food.bakery', unit: 'piece', sizes: [{ attr: 'net_weight_g', v: 400, pkg: [410, 250, 120, 110], price: [2.5, 3.9] }],
    storage: 'ambient', shelf: 5, kcal: 247, p: 13000, fa: 3400, c: 41000, allergens: ['gluten', 'soy'], comp: 'wholemeal flour, water, yeast, salt, soy flour', hours: 24 },
  { title: 'Kaya Spread', cat: 'food.spreads', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 250, pkg: [380, 80, 80, 90], price: [3.2, 5.5] }],
    storage: 'ambient', shelf: 180, kcal: 300, p: 3000, fa: 9000, c: 52000, allergens: ['eggs'], comp: 'coconut milk, eggs, sugar, pandan', fragile: true, hours: 72 },
  { title: 'Fresh Eggs (10 pcs)', cat: 'food.eggs', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 600, pkg: [680, 250, 110, 70], price: [2.95, 4.5] }],
    storage: 'cold', shelf: 21, kcal: 143, p: 12600, fa: 9500, c: 700, allergens: ['eggs'], comp: 'chicken eggs', fragile: true, hours: 24, origin: ['Malaysia', 'Singapore'] },
  { title: 'Fuji Apples', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 250, 200, 120], price: [4.95, 7.9] }],
    storage: 'ambient', shelf: 21, kcal: 52, p: 300, fa: 200, c: 13800, allergens: [], comp: 'apples', hours: 48, origin: ['Japan', 'China', 'USA'] },
  { title: 'Bananas', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 250, 200, 120], price: [2.5, 3.95] }],
    storage: 'ambient', shelf: 6, kcal: 89, p: 1100, fa: 300, c: 22800, allergens: [], comp: 'bananas', hours: 48, origin: ['Philippines', 'Malaysia'] },
  { title: 'Bok Choy', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 300, 200, 100], price: [3.5, 5.9] }],
    storage: 'cold', shelf: 5, kcal: 13, p: 1500, fa: 200, c: 2200, allergens: [], comp: 'bok choy', hours: 24, origin: ['Malaysia', 'Singapore'] },
  { title: 'Tomatoes', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 300, 200, 100], price: [3.2, 5.5] }],
    storage: 'ambient', shelf: 7, kcal: 18, p: 900, fa: 200, c: 3900, allergens: [], comp: 'tomatoes', fragile: true, hours: 48, origin: ['Malaysia', 'Australia'] },
  { title: 'Chicken Breast Fillet', cat: 'food.meat', unit: 'weight', measure: 'g', tolerance: 5, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1030, 250, 180, 50], price: [10.9, 15.9] }],
    storage: 'cold', shelf: 4, kcal: 120, p: 22500, fa: 2600, c: 0, allergens: [], comp: 'chicken breast', hours: 8, origin: ['Brazil', 'Malaysia'] },
  { title: 'Salmon Fillet', cat: 'food.seafood', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 250, pkg: [270, 200, 120, 30], price: [9.9, 14.9] }],
    storage: 'cold', shelf: 3, kcal: 208, p: 20000, fa: 13000, c: 0, allergens: ['fish'], comp: 'Atlantic salmon', hours: 8, origin: ['Norway'] },
  { title: 'Fish Balls', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 500, pkg: [530, 220, 150, 50], price: [3.5, 5.95] }],
    storage: 'frozen', shelf: 180, kcal: 110, p: 10000, fa: 2000, c: 12000, allergens: ['fish', 'gluten'], comp: 'fish meat, starch, salt, sugar', hours: 6 },
  { title: 'Pork & Chive Dumplings', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 600, pkg: [630, 250, 180, 60], price: [6.5, 9.9] }],
    storage: 'frozen', shelf: 180, kcal: 220, p: 9000, fa: 9000, c: 26000, allergens: ['gluten', 'soy'], comp: 'wheat flour, pork, chives, soy sauce', hours: 6 },
  { title: 'Vanilla Ice Cream', cat: 'food.frozen', unit: 'packed', measure: 'ml', sizes: [{ attr: 'volume', v: 1500, pkg: [900, 180, 120, 110], price: [6.9, 11.9] }],
    storage: 'frozen', shelf: 270, kcal: 207, p: 3500, fa: 11000, c: 24000, allergens: ['milk'], comp: 'milk, cream, sugar, vanilla', hours: 6 },
  { title: 'Thai Jasmine Rice', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 5000, pkg: [5050, 380, 250, 90], price: [10.9, 16.9] }, { attr: 'net_weight_g', v: 10000, pkg: [10080, 480, 320, 110], price: [19.9, 29.9] }],
    storage: 'ambient', shelf: 540, kcal: 356, p: 7000, fa: 600, c: 80000, allergens: [], comp: 'jasmine rice', hours: 72, origin: ['Thailand'] },
  { title: 'Curry Instant Noodles (5 pack)', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 450, pkg: [470, 280, 200, 60], price: [3.2, 4.9] }],
    storage: 'ambient', shelf: 365, kcal: 450, p: 9000, fa: 18000, c: 62000, allergens: ['gluten', 'soy', 'celery'], comp: 'wheat noodles, palm oil, curry seasoning', hours: 72 },
  { title: 'Ground Coffee Medium Roast', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 250, pkg: [265, 160, 90, 60], price: [7.9, 14.9] }],
    storage: 'ambient', shelf: 365, kcal: 200, p: 13900, fa: 14400, c: 4100, allergens: [], comp: 'roasted ground coffee', hours: 72, origin: ['Vietnam', 'Brazil', 'Indonesia'] },
  { title: 'Milk Chocolate with Hazelnuts', cat: 'food.sweets', unit: 'piece', sizes: [{ attr: 'net_weight_g', v: 100, pkg: [105, 170, 80, 12], price: [2.95, 5.5] }],
    storage: 'ambient', shelf: 365, kcal: 545, p: 8000, fa: 33000, c: 52000, allergens: ['milk', 'nuts', 'soy'], comp: 'sugar, cocoa butter, milk powder, hazelnuts, soy lecithin', hours: 72 },
  { title: 'Butter Cookies Tin', cat: 'food.sweets', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 400, pkg: [560, 200, 200, 80], price: [5.9, 9.9] }],
    storage: 'ambient', shelf: 365, kcal: 500, p: 6000, fa: 25000, c: 63000, allergens: ['gluten', 'milk', 'eggs'], comp: 'wheat flour, butter, sugar, eggs', hours: 72 },
];
export const FOOD_BRANDS = ['Green Valley', 'Sunrise Dairy', 'Golden Grain', 'Harbour Kitchen', 'Lion City Foods', 'Pandan Leaf', 'Kampong Fresh', 'Ocean Bay'];

/** Продуктовый каталог: n позиций из шаблонов, у каждого магазина — свои бренды и цены. */
export function foodListings(r: Rand, prefix: string, n: number, today: Date, kinds: string[] = []): Listing[] {
  const defs = r.picks(kinds.length ? F.filter(d => kinds.some(k => d.cat.startsWith(k))) : F, n, n);
  const day = (k: number) => new Date(today.getTime() + k * 86_400_000).toISOString().slice(0, 10);
  return defs.map((d, i) => {
    const pc = code(prefix, i + 1), brand = d.cat === 'food.produce' ? undefined : r.pick(FOOD_BRANDS);
    return {
      product_code: pc, title: d.title, ...(brand ? { brand } : {}), category: d.cat,
      gtin: ean13('888' + String(r.int(100_000_000, 999_999_999))),
      sale_unit: d.unit, ...(d.measure ? { measure: { unit: d.measure, ...(d.tolerance ? { tolerance_pct: d.tolerance } : {}) } } : {}),
      delivery_constraints: { max_hours: d.hours },
      specs: { composition: d.comp, allergens: d.allergens, storage: d.storage, shelf_life_days: d.shelf, energy_kcal: d.kcal, protein_mg: d.p, fat_mg: d.fa, carbs_mg: d.c,
        ...(d.origin ? { origin_country: r.pick(d.origin) } : {}), ...(d.fat10 !== undefined ? { fat_pct10: d.fat10 } : {}) },
      variants: d.sizes.map((s, j) => ({
        sku: `${pc}-${j + 1}`,
        attributes: { ...(d.unit === 'weight' ? {} : { [s.attr]: s.v }), best_before: day(Math.max(1, d.shelf - r.int(0, Math.ceil(d.shelf / 3)))) },
        ...(d.unit === 'packed' ? { quantity: s.v } : {}),
        price: sgd(r.price(s.price[0], s.price[1])),
        package: pkg(s.pkg[0], s.pkg[1], s.pkg[2], s.pkg[3], { ...(d.storage !== 'ambient' ? { storage: d.storage } : {}), ...(d.fragile ? { fragile: true } : {}) }),
        stock: [],
      })),
    };
  });
}
