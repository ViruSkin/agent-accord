// Groceries (Thailand, Phuket): drinks, snacks, dry goods, dairy, bakery, vegetables and fruit by weight,
// meat and seafood, frozen food. Real brands; prices are in baht, roughly as on the shelf.
// Nutrition facts are per 100 g (protein/fat/carbohydrates in mg).
import type { Rand } from '../random.ts';
import { code, ean13, pkg, shelfPrice, thb, type Listing } from './types.ts';

type Storage = 'ambient' | 'cold' | 'frozen';
interface Size { attr: 'net_weight_g' | 'volume'; v: number; pkg: [number, number, number, number]; price: number; title?: string }
interface FoodDef {
  key: string; title: string; brand?: string; cat: string; unit: 'packed' | 'piece' | 'weight'; measure?: 'g' | 'ml';
  sizes: Size[]; storage: Storage; shelf: number; kcal: number; p: number; fa: number; c: number; allergens: string[]; comp: string;
  fragile?: boolean; hours: number; origin?: string; fat10?: number; tolerance?: number;
}
const W = (v: number, l: number, w: number, h: number, price: number, title?: string): Size => ({ attr: 'net_weight_g', v, pkg: [Math.round(v * 1.04), l, w, h], price, title });
const V = (v: number, g: number, l: number, w: number, h: number, price: number, title?: string): Size => ({ attr: 'volume', v, pkg: [g, l, w, h], price, title });

export const FOOD: FoodDef[] = [
  { key: 'coke', title: 'Coca-Cola Original', brand: 'Coca-Cola', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(325, 345, 66, 66, 115, 17)],
    storage: 'ambient', shelf: 270, kcal: 42, p: 0, fa: 0, c: 10600, allergens: [], comp: 'carbonated water, sugar, caramel colour, phosphoric acid, natural flavourings, caffeine', hours: 72 },
  { key: 'coke24', title: 'Coca-Cola Original, 24 cans', brand: 'Coca-Cola', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(7800, 8600, 400, 270, 125, 340)],
    storage: 'ambient', shelf: 270, kcal: 42, p: 0, fa: 0, c: 10600, allergens: [], comp: 'carbonated water, sugar, caramel colour, phosphoric acid, natural flavourings, caffeine', hours: 72 },
  { key: 'water', title: 'Singha Drinking Water', brand: 'Singha', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(600, 620, 65, 65, 215, 7), V(1500, 1540, 90, 90, 310, 14)],
    storage: 'ambient', shelf: 720, kcal: 0, p: 0, fa: 0, c: 0, allergens: [], comp: 'purified drinking water', hours: 72, origin: 'Thailand' },
  { key: 'water12', title: 'Singha Drinking Water 600 ml, 12 bottles', brand: 'Singha', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(7200, 7700, 270, 200, 215, 69)],
    storage: 'ambient', shelf: 720, kcal: 0, p: 0, fa: 0, c: 0, allergens: [], comp: 'purified drinking water', hours: 72, origin: 'Thailand' },
  { key: 'm150', title: 'M-150 Energy Drink', brand: 'M-150', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(150, 290, 50, 50, 125, 12)],
    storage: 'ambient', shelf: 540, kcal: 60, p: 0, fa: 0, c: 15000, allergens: [], comp: 'water, sugar, taurine, caffeine, inositol, B vitamins', fragile: true, hours: 72, origin: 'Thailand' },
  { key: 'nescafe', title: 'Nescafé Espresso Roast Canned Coffee', brand: 'Nescafé', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(180, 210, 55, 55, 110, 17)],
    storage: 'ambient', shelf: 365, kcal: 55, p: 1000, fa: 1200, c: 9500, allergens: ['milk'], comp: 'water, coffee, milk, sugar', hours: 72 },
  { key: 'lactasoy', title: 'Lactasoy Soy Milk Original', brand: 'Lactasoy', cat: 'food.drinks', unit: 'packed', measure: 'ml', sizes: [V(300, 320, 60, 45, 120, 12), V(1800, 1950, 190, 130, 120, 60, 'Lactasoy Soy Milk Original 300 ml, 6 pack')],
    storage: 'ambient', shelf: 180, kcal: 50, p: 2200, fa: 1700, c: 6400, allergens: ['soy'], comp: 'water, soybeans, sugar, vegetable oil', hours: 72, origin: 'Thailand' },
  { key: 'meiji', title: 'Meiji Pasteurized Milk Plain', brand: 'Meiji', cat: 'food.dairy', unit: 'packed', measure: 'ml', sizes: [V(830, 880, 72, 72, 205, 52), V(2000, 2080, 105, 105, 270, 99)],
    storage: 'cold', shelf: 10, kcal: 63, p: 3200, fa: 3500, c: 4700, allergens: ['milk'], comp: 'pasteurized cow milk', hours: 12, fat10: 35, origin: 'Thailand' },
  { key: 'bulgaria', title: 'Meiji Bulgaria Yoghurt Plain', brand: 'Meiji', cat: 'food.dairy', unit: 'packed', measure: 'g', sizes: [W(135, 80, 80, 70, 18)],
    storage: 'cold', shelf: 21, kcal: 75, p: 4000, fa: 3000, c: 8000, allergens: ['milk'], comp: 'milk, sugar, live cultures', hours: 12, fat10: 30, origin: 'Thailand' },
  { key: 'lays', title: "Lay's Classic Potato Chips", brand: "Lay's", cat: 'food.snacks', unit: 'packed', measure: 'g', sizes: [W(46, 200, 140, 60, 20), W(150, 280, 200, 90, 55)],
    storage: 'ambient', shelf: 180, kcal: 540, p: 6000, fa: 34000, c: 52000, allergens: [], comp: 'potatoes, vegetable oil, salt', hours: 72 },
  { key: 'snickers', title: 'Snickers Bar', brand: 'Snickers', cat: 'food.sweets', unit: 'piece', sizes: [W(51, 140, 35, 15, 25)],
    storage: 'ambient', shelf: 300, kcal: 488, p: 8600, fa: 23000, c: 60000, allergens: ['milk', 'peanuts', 'eggs', 'soy'], comp: 'milk chocolate, peanuts, glucose syrup, sugar, egg white, soy lecithin', hours: 72 },
  { key: 'mama', title: 'Mama Instant Noodles Tom Yum Shrimp', brand: 'Mama', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [W(55, 150, 120, 30, 7), W(550, 300, 240, 120, 65, 'Mama Instant Noodles Tom Yum Shrimp, 10 pack'), W(1650, 450, 300, 240, 185, 'Mama Instant Noodles Tom Yum Shrimp, 30 pack')],
    storage: 'ambient', shelf: 270, kcal: 455, p: 9000, fa: 18000, c: 64000, allergens: ['gluten', 'shellfish', 'soy'], comp: 'wheat flour, palm oil, salt, shrimp powder, chilli, lemongrass', hours: 72, origin: 'Thailand' },
  { key: 'bread', title: 'Farmhouse Royal Sandwich Bread', brand: 'Farmhouse', cat: 'food.bakery', unit: 'piece', sizes: [W(480, 260, 120, 110, 49)],
    storage: 'ambient', shelf: 5, kcal: 265, p: 8500, fa: 4500, c: 48000, allergens: ['gluten', 'milk', 'soy'], comp: 'wheat flour, water, sugar, milk powder, yeast, soy flour, salt', hours: 24, origin: 'Thailand' },
  { key: 'cpbasil', title: 'CP Basil Chicken with Rice (frozen meal)', brand: 'CP', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [W(210, 180, 130, 45, 45)],
    storage: 'frozen', shelf: 270, kcal: 150, p: 7000, fa: 5000, c: 19000, allergens: ['soy', 'gluten'], comp: 'jasmine rice, chicken, holy basil, chilli, garlic, soy sauce', hours: 6, origin: 'Thailand' },
  { key: 'cpwonton', title: 'CP Shrimp Wonton Soup (frozen)', brand: 'CP', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [W(160, 160, 130, 45, 49)],
    storage: 'frozen', shelf: 270, kcal: 120, p: 6500, fa: 3000, c: 15000, allergens: ['shellfish', 'gluten', 'soy'], comp: 'wheat wrappers, shrimp, pork, broth, soy sauce', hours: 6, origin: 'Thailand' },
  { key: 'magnum', title: 'Magnum Classic Ice Cream', brand: "Wall's", cat: 'food.frozen', unit: 'piece', sizes: [W(80, 200, 70, 40, 45)],
    storage: 'frozen', shelf: 270, kcal: 300, p: 3500, fa: 19000, c: 28000, allergens: ['milk', 'soy'], comp: 'milk, sugar, cocoa butter, cocoa mass, soy lecithin, vanilla', hours: 6 },
  { key: 'eggs10', title: 'CP Fresh Chicken Eggs Size 2, 10 pcs', brand: 'CP', cat: 'food.eggs', unit: 'packed', measure: 'g', sizes: [W(630, 250, 110, 70, 59)],
    storage: 'ambient', shelf: 21, kcal: 143, p: 12600, fa: 9500, c: 700, allergens: ['eggs'], comp: 'chicken eggs', fragile: true, hours: 48, origin: 'Thailand' },
  { key: 'eggs30', title: 'Aro Chicken Eggs Size 2, tray of 30', brand: 'Aro', cat: 'food.eggs', unit: 'packed', measure: 'g', sizes: [W(1900, 300, 300, 60, 129)],
    storage: 'ambient', shelf: 21, kcal: 143, p: 12600, fa: 9500, c: 700, allergens: ['eggs'], comp: 'chicken eggs', fragile: true, hours: 48, origin: 'Thailand' },
  { key: 'rice5', title: 'Royal Umbrella Thai Hom Mali Rice', brand: 'Royal Umbrella', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [W(5000, 380, 250, 90, 235)],
    storage: 'ambient', shelf: 540, kcal: 356, p: 7000, fa: 600, c: 80000, allergens: [], comp: 'Thai hom mali (jasmine) rice', hours: 72, origin: 'Thailand' },
  { key: 'rice15', title: 'Aro Thai Hom Mali Rice', brand: 'Aro', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [W(15000, 600, 400, 140, 690)],
    storage: 'ambient', shelf: 540, kcal: 356, p: 7000, fa: 600, c: 80000, allergens: [], comp: 'Thai hom mali (jasmine) rice', hours: 72, origin: 'Thailand' },
  { key: 'fishsauce', title: 'Tiparos Fish Sauce', brand: 'Tiparos', cat: 'food.grocery', unit: 'packed', measure: 'ml', sizes: [V(700, 1100, 75, 75, 290, 30)],
    storage: 'ambient', shelf: 720, kcal: 35, p: 5000, fa: 0, c: 3600, allergens: ['fish'], comp: 'anchovy extract, salt, sugar', fragile: true, hours: 72, origin: 'Thailand' },
  { key: 'soyoil', title: 'Angoon Soybean Oil', brand: 'Angoon', cat: 'food.grocery', unit: 'packed', measure: 'ml', sizes: [V(1000, 960, 85, 85, 290, 59)],
    storage: 'ambient', shelf: 540, kcal: 884, p: 0, fa: 100000, c: 0, allergens: ['soy'], comp: 'refined soybean oil', hours: 72, origin: 'Thailand' },
  { key: 'palmoil', title: 'Aro Palm Olein Oil', brand: 'Aro', cat: 'food.grocery', unit: 'packed', measure: 'ml', sizes: [V(5000, 4700, 180, 120, 330, 245)],
    storage: 'ambient', shelf: 540, kcal: 884, p: 0, fa: 100000, c: 0, allergens: [], comp: 'refined palm olein', hours: 72, origin: 'Thailand' },
  { key: 'pineapple', title: 'Phuket Pineapple', cat: 'food.produce', unit: 'piece', sizes: [W(1200, 280, 140, 140, 40)],
    storage: 'ambient', shelf: 5, kcal: 50, p: 500, fa: 100, c: 13100, allergens: [], comp: 'pineapple', hours: 48, origin: 'Thailand' },
  { key: 'mango', title: 'Nam Dok Mai Mango', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [W(1000, 250, 200, 120, 89)],
    storage: 'ambient', shelf: 5, kcal: 60, p: 800, fa: 400, c: 15000, allergens: [], comp: 'mango', fragile: true, hours: 48, origin: 'Thailand' },
  { key: 'banana', title: 'Kluai Hom Bananas', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [W(1000, 250, 200, 120, 45)],
    storage: 'ambient', shelf: 5, kcal: 89, p: 1100, fa: 300, c: 22800, allergens: [], comp: 'bananas', hours: 48, origin: 'Thailand' },
  { key: 'limes', title: 'Limes', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [W(1000, 250, 200, 100, 80)],
    storage: 'ambient', shelf: 14, kcal: 30, p: 700, fa: 200, c: 10500, allergens: [], comp: 'limes', hours: 48, origin: 'Thailand' },
  { key: 'morningglory', title: 'Morning Glory (Pak Bung)', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [W(1000, 350, 200, 100, 60)],
    storage: 'cold', shelf: 3, kcal: 19, p: 2600, fa: 200, c: 3100, allergens: [], comp: 'water spinach', hours: 24, origin: 'Thailand' },
  { key: 'porkbelly', title: 'Pork Belly', cat: 'food.meat', unit: 'weight', measure: 'g', tolerance: 5, sizes: [W(1000, 250, 180, 50, 189)],
    storage: 'cold', shelf: 4, kcal: 518, p: 9300, fa: 53000, c: 0, allergens: [], comp: 'pork belly', hours: 8, origin: 'Thailand' },
  { key: 'chicken', title: 'Chicken Breast Fillet', cat: 'food.meat', unit: 'weight', measure: 'g', tolerance: 5, sizes: [W(1000, 250, 180, 50, 99)],
    storage: 'cold', shelf: 4, kcal: 120, p: 22500, fa: 2600, c: 0, allergens: [], comp: 'chicken breast', hours: 8, origin: 'Thailand' },
  { key: 'shrimp', title: 'Fresh White Shrimp', cat: 'food.seafood', unit: 'weight', measure: 'g', tolerance: 5, sizes: [W(1000, 250, 180, 60, 320)],
    storage: 'cold', shelf: 2, kcal: 85, p: 20000, fa: 500, c: 0, allergens: ['shellfish'], comp: 'white shrimp', hours: 8, origin: 'Thailand' },
  { key: 'salmon', title: 'Norwegian Salmon Fillet', cat: 'food.seafood', unit: 'packed', measure: 'g', sizes: [W(250, 200, 120, 30, 239)],
    storage: 'cold', shelf: 3, kcal: 208, p: 20000, fa: 13000, c: 0, allergens: ['fish'], comp: 'Atlantic salmon', hours: 8, origin: 'Norway' },
  { key: 'salmonkg', title: 'Norwegian Salmon Fillet, by weight', cat: 'food.seafood', unit: 'weight', measure: 'g', tolerance: 5, sizes: [W(1000, 350, 150, 40, 690)],
    storage: 'cold', shelf: 3, kcal: 208, p: 20000, fa: 13000, c: 0, allergens: ['fish'], comp: 'Atlantic salmon', hours: 8, origin: 'Norway' },
  { key: 'wings', title: 'Aro Frozen Chicken Wings', brand: 'Aro', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [W(2000, 350, 250, 80, 299)],
    storage: 'frozen', shelf: 365, kcal: 203, p: 18000, fa: 14000, c: 0, allergens: [], comp: 'chicken wings', hours: 6, origin: 'Thailand' },
];

/**
 * A shop's groceries: which items and which pack sizes (by size index); the price is a multiplier of the shelf price
 * (a convenience store is dearer, a wholesaler cheaper).
 */
export function foodListings(r: Rand, prefix: string, today: Date, pick: Record<string, number[]>, markup = 1, maxHours?: number): Listing[] {
  const day = (k: number) => new Date(today.getTime() + k * 86_400_000).toISOString().slice(0, 10);
  const L: Listing[] = [];
  for (const [key, sizes] of Object.entries(pick)) {
    const d = FOOD.find(f => f.key === key);
    if (!d) throw new Error('no product ' + key);
    for (const si of sizes) {
      const s = d.sizes[si]!, pc = code(prefix, L.length + 1);
      L.push({
        product_code: pc, title: s.title ?? d.title, ...(d.brand ? { brand: d.brand } : {}), category: d.cat,
        gtin: ean13('885' + String(r.int(100_000_000, 999_999_999))),
        sale_unit: d.unit, ...(d.measure ? { measure: { unit: d.measure, ...(d.tolerance ? { tolerance_pct: d.tolerance } : {}) } } : {}),
        delivery_constraints: { max_hours: maxHours ? Math.min(maxHours, d.hours) : d.hours },
        specs: { composition: d.comp, allergens: d.allergens, storage: d.storage, shelf_life_days: d.shelf, energy_kcal: d.kcal, protein_mg: d.p, fat_mg: d.fa, carbs_mg: d.c,
          ...(d.origin ? { origin_country: d.origin } : {}), ...(d.fat10 !== undefined ? { fat_pct10: d.fat10 } : {}) },
        variants: [{
          sku: pc + '-1',
          attributes: { ...(d.unit === 'weight' ? {} : { [s.attr]: s.v }), best_before: day(Math.max(1, d.shelf - r.int(0, Math.ceil(d.shelf / 3)))) },
          ...(d.unit === 'packed' ? { quantity: s.v } : {}),
          price: thb(shelfPrice(s.price * markup * (0.97 + r.int(0, 6) / 100))),
          package: pkg(s.pkg[0], s.pkg[1], s.pkg[2], s.pkg[3], { ...(d.storage !== 'ambient' ? { storage: d.storage } : {}), ...(d.fragile ? { fragile: true } : {}) }),
          stock: [],
        }],
      });
    }
  }
  return L;
}
