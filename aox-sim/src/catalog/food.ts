// Продукты: молочное, выпечка, овощи и фрукты на развес, мясо, заморозка, бакалея.
// Значения пищевой ценности — правдоподобные, на 100 г (белки/жиры/углеводы в мг).
import type { Rand } from '../random.ts';
import { code, ean13, pkg, rub, type Listing } from './types.ts';

type Storage = 'ambient' | 'cold' | 'frozen';
interface FoodDef {
  title: string; cat: string; unit: 'packed' | 'piece' | 'weight'; measure?: 'g' | 'ml';
  sizes: { attr: 'net_weight_g' | 'volume'; v: number; pkg: [number, number, number, number]; price: [number, number] }[];
  storage: Storage; shelf: number; kcal: number; p: number; fa: number; c: number; allergens: string[]; comp: string;
  fragile?: boolean; hours: number; origin?: string[]; fat10?: number; tolerance?: number;
}
const F: FoodDef[] = [
  { title: 'Молоко 3,2%', cat: 'food.dairy', unit: 'packed', measure: 'ml', sizes: [{ attr: 'volume', v: 930, pkg: [990, 70, 70, 240], price: [89, 119] }, { attr: 'volume', v: 1450, pkg: [1530, 90, 90, 260], price: [129, 169] }],
    storage: 'cold', shelf: 10, kcal: 58, p: 2900, fa: 3200, c: 4700, allergens: ['milk'], comp: 'молоко нормализованное', hours: 12, fat10: 32 },
  { title: 'Кефир 2,5%', cat: 'food.dairy', unit: 'packed', measure: 'ml', sizes: [{ attr: 'volume', v: 930, pkg: [990, 70, 70, 240], price: [85, 115] }],
    storage: 'cold', shelf: 10, kcal: 53, p: 2900, fa: 2500, c: 4000, allergens: ['milk'], comp: 'молоко нормализованное, закваска', hours: 12, fat10: 25 },
  { title: 'Творог 5%', cat: 'food.dairy', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 200, pkg: [220, 110, 80, 50], price: [99, 139] }, { attr: 'net_weight_g', v: 400, pkg: [430, 150, 110, 55], price: [179, 239] }],
    storage: 'cold', shelf: 7, kcal: 121, p: 17200, fa: 5000, c: 1800, allergens: ['milk'], comp: 'молоко, закваска, фермент', hours: 12, fat10: 50 },
  { title: 'Сыр полутвёрдый', cat: 'food.dairy', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 200, pkg: [215, 140, 90, 25], price: [189, 289] }],
    storage: 'cold', shelf: 60, kcal: 350, p: 25000, fa: 27000, c: 0, allergens: ['milk'], comp: 'молоко, соль, закваска, фермент', hours: 24, fat10: 450 },
  { title: 'Йогурт клубничный', cat: 'food.dairy', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 270, pkg: [290, 70, 70, 110], price: [59, 89] }],
    storage: 'cold', shelf: 21, kcal: 85, p: 2800, fa: 2500, c: 12500, allergens: ['milk'], comp: 'молоко, сахар, клубника, закваска', hours: 12, fat10: 25 },
  { title: 'Хлеб ржаной', cat: 'food.bakery', unit: 'piece', sizes: [{ attr: 'net_weight_g', v: 400, pkg: [410, 200, 100, 90], price: [49, 79] }],
    storage: 'ambient', shelf: 4, kcal: 210, p: 6600, fa: 1200, c: 42000, allergens: ['gluten'], comp: 'мука ржаная, мука пшеничная, вода, соль, дрожжи', hours: 24 },
  { title: 'Батон нарезной', cat: 'food.bakery', unit: 'piece', sizes: [{ attr: 'net_weight_g', v: 350, pkg: [360, 280, 100, 80], price: [39, 69] }],
    storage: 'ambient', shelf: 3, kcal: 262, p: 7500, fa: 2900, c: 51000, allergens: ['gluten', 'milk'], comp: 'мука пшеничная, вода, сахар, масло, соль, дрожжи', hours: 24 },
  { title: 'Яйца куриные С1, 10 шт.', cat: 'food.eggs', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 550, pkg: [650, 250, 110, 70], price: [99, 139] }],
    storage: 'cold', shelf: 25, kcal: 157, p: 12700, fa: 11500, c: 700, allergens: ['eggs'], comp: 'яйца куриные', fragile: true, hours: 24 },
  { title: 'Яблоки', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 250, 200, 120], price: [99, 189] }],
    storage: 'ambient', shelf: 30, kcal: 47, p: 400, fa: 400, c: 9800, allergens: [], comp: 'яблоки', hours: 48, origin: ['Россия', 'Сербия', 'Молдова'] },
  { title: 'Бананы', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 250, 200, 120], price: [119, 169] }],
    storage: 'ambient', shelf: 7, kcal: 96, p: 1500, fa: 200, c: 21800, allergens: [], comp: 'бананы', hours: 48, origin: ['Эквадор', 'Колумбия'] },
  { title: 'Картофель', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 250, 200, 120], price: [39, 79] }],
    storage: 'ambient', shelf: 60, kcal: 77, p: 2000, fa: 400, c: 16300, allergens: [], comp: 'картофель', hours: 72, origin: ['Россия', 'Беларусь'] },
  { title: 'Огурцы', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 300, 200, 100], price: [129, 249] }],
    storage: 'ambient', shelf: 7, kcal: 15, p: 800, fa: 100, c: 2800, allergens: [], comp: 'огурцы', hours: 48, origin: ['Россия', 'Узбекистан'] },
  { title: 'Помидоры', cat: 'food.produce', unit: 'weight', measure: 'g', tolerance: 10, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1000, 300, 200, 100], price: [179, 349] }],
    storage: 'ambient', shelf: 7, kcal: 20, p: 1100, fa: 200, c: 3700, allergens: [], comp: 'помидоры', fragile: true, hours: 48, origin: ['Россия', 'Азербайджан', 'Турция'] },
  { title: 'Филе куриное охлаждённое', cat: 'food.meat', unit: 'weight', measure: 'g', tolerance: 5, sizes: [{ attr: 'net_weight_g', v: 1000, pkg: [1030, 250, 180, 50], price: [389, 489] }],
    storage: 'cold', shelf: 5, kcal: 110, p: 23100, fa: 1200, c: 0, allergens: [], comp: 'филе куриное', hours: 8 },
  { title: 'Фарш говяжий', cat: 'food.meat', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 400, pkg: [420, 180, 120, 40], price: [249, 349] }],
    storage: 'cold', shelf: 4, kcal: 254, p: 17200, fa: 20000, c: 0, allergens: [], comp: 'говядина', hours: 8 },
  { title: 'Пельмени классические', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 800, pkg: [830, 250, 180, 60], price: [259, 399] }],
    storage: 'frozen', shelf: 180, kcal: 275, p: 11900, fa: 12400, c: 29000, allergens: ['gluten', 'eggs'], comp: 'мука, говядина, свинина, лук, яйцо, соль', hours: 6 },
  { title: 'Мороженое пломбир', cat: 'food.frozen', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 450, pkg: [480, 160, 100, 90], price: [229, 329] }],
    storage: 'frozen', shelf: 120, kcal: 232, p: 3200, fa: 15000, c: 20800, allergens: ['milk'], comp: 'молоко, сливки, сахар, ваниль', hours: 6 },
  { title: 'Гречка ядрица', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 900, pkg: [910, 180, 120, 50], price: [79, 139] }],
    storage: 'ambient', shelf: 540, kcal: 313, p: 12600, fa: 3300, c: 62100, allergens: [], comp: 'крупа гречневая', hours: 72 },
  { title: 'Рис длиннозёрный', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 900, pkg: [910, 180, 120, 50], price: [99, 159] }],
    storage: 'ambient', shelf: 540, kcal: 344, p: 7000, fa: 1000, c: 76000, allergens: [], comp: 'рис', hours: 72 },
  { title: 'Макароны спагетти', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 450, pkg: [460, 270, 70, 30], price: [69, 129] }],
    storage: 'ambient', shelf: 720, kcal: 344, p: 11000, fa: 1300, c: 71000, allergens: ['gluten'], comp: 'мука из твёрдых сортов пшеницы, вода', hours: 72 },
  { title: 'Кофе молотый', cat: 'food.grocery', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 250, pkg: [265, 160, 90, 60], price: [349, 699] }],
    storage: 'ambient', shelf: 365, kcal: 200, p: 13900, fa: 14400, c: 4100, allergens: [], comp: 'кофе натуральный жареный молотый', hours: 72 },
  { title: 'Шоколад молочный с фундуком', cat: 'food.sweets', unit: 'piece', sizes: [{ attr: 'net_weight_g', v: 90, pkg: [95, 170, 80, 12], price: [99, 179] }],
    storage: 'ambient', shelf: 365, kcal: 545, p: 8000, fa: 33000, c: 52000, allergens: ['milk', 'nuts', 'soy'], comp: 'сахар, какао-масло, молоко сухое, фундук, лецитин соевый', hours: 72 },
  { title: 'Овсяное печенье', cat: 'food.sweets', unit: 'packed', measure: 'g', sizes: [{ attr: 'net_weight_g', v: 300, pkg: [320, 200, 70, 50], price: [89, 149] }],
    storage: 'ambient', shelf: 180, kcal: 437, p: 6500, fa: 14400, c: 71800, allergens: ['gluten', 'eggs', 'milk'], comp: 'мука, хлопья овсяные, сахар, масло, яйцо', hours: 72 },
];
export const FOOD_BRANDS = ['Луговое', 'Тихая заводь', 'Добрый край', 'Полевое', 'Северный берег', 'Утренняя роса', 'Зелёный холм', 'Сытный двор'];

/** Продуктовый каталог: n позиций из шаблонов, у каждого магазина — свои бренды и цены. */
export function foodListings(r: Rand, prefix: string, n: number, today: Date, kinds: string[] = []): Listing[] {
  const defs = r.picks(kinds.length ? F.filter(d => kinds.some(k => d.cat.startsWith(k))) : F, n, n);
  const day = (k: number) => new Date(today.getTime() + k * 86_400_000).toISOString().slice(0, 10);
  return defs.map((d, i) => {
    const pc = code(prefix, i + 1), brand = d.cat === 'food.produce' ? undefined : r.pick(FOOD_BRANDS);
    return {
      product_code: pc, title: d.title, ...(brand ? { brand } : {}), category: d.cat,
      gtin: ean13('46' + String(r.int(1e9, 9_999_999_999))),
      sale_unit: d.unit, ...(d.measure ? { measure: { unit: d.measure, ...(d.tolerance ? { tolerance_pct: d.tolerance } : {}) } } : {}),
      delivery_constraints: { max_hours: d.hours },
      specs: { composition: d.comp, allergens: d.allergens, storage: d.storage, shelf_life_days: d.shelf, energy_kcal: d.kcal, protein_mg: d.p, fat_mg: d.fa, carbs_mg: d.c,
        ...(d.origin ? { origin_country: r.pick(d.origin) } : {}), ...(d.fat10 !== undefined ? { fat_pct10: d.fat10 } : {}) },
      variants: d.sizes.map((s, j) => ({
        sku: `${pc}-${j + 1}`,
        attributes: { ...(d.unit === 'weight' ? {} : { [s.attr]: s.v }), best_before: day(Math.max(1, d.shelf - r.int(0, Math.ceil(d.shelf / 3)))) },
        ...(d.unit === 'packed' ? { quantity: s.v } : {}),
        price: rub(r.price(s.price[0], s.price[1])),
        package: pkg(s.pkg[0], s.pkg[1], s.pkg[2], s.pkg[3], { ...(d.storage !== 'ambient' ? { storage: d.storage } : {}), ...(d.fragile ? { fragile: true } : {}) }),
        stock: [],
      })),
    };
  });
}
