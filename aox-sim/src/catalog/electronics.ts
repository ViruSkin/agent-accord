// Техника: ноутбуки, телефоны, телевизоры, аудио; крупная и мелкая бытовая техника.
// Крупное (холодильник, стиральная машина) — только грузовой доставкой: сторона больше 1,2 м или вес больше 30 кг.
import type { Rand } from '../random.ts';
import { code, pkg, rub, type Listing } from './types.ts';

export const TECH_BRANDS = ['Квант', 'Орбита', 'Северсталь-Электро', 'Плюс', 'Вектор', 'Модуль'];
const CPUS = ['8 ядер, 3,2 ГГц', '6 ядер, 4,0 ГГц', '10 ядер, 3,6 ГГц', '12 ядер, 4,4 ГГц'];
const COLORS = ['чёрный', 'серебристый', 'синий', 'белый', 'зелёный'];

function laptop(r: Rand, pc: string): Listing {
  const screen = r.pick([140, 156, 160]), ram = r.pick([8, 16, 32]), brand = r.pick(TECH_BRANDS), model = `${r.pick(['Про', 'Эйр', 'Бук', 'Ворк'])} ${screen / 10 | 0}`;
  const base = r.price(45_000, 90_000) + ram * 150_000;
  return { product_code: pc, title: `Ноутбук ${brand} ${model}, ${screen / 10}", ${ram} ГБ`, brand, category: 'electronics.laptops', sale_unit: 'piece',
    specs: { model, warranty_months: r.pick([12, 24]), screen_in10: screen, cpu: r.pick(CPUS), ram_gb: ram, power_w: 65 },
    variants: [256, 512, 1024].map((st, j) => ({ sku: `${pc}-${st}`, attributes: { storage_gb: st, color: 'серебристый' }, price: rub(base + j * 600_000),
      package: pkg(2700, 450, 330, 80, { fragile: true }), stock: [] })) };
}
function phone(r: Rand, pc: string): Listing {
  const brand = r.pick(TECH_BRANDS), model = `${r.pick(['Нова', 'Стар', 'Лайт', 'Макс'])} ${r.int(5, 14)}`, base = r.price(15_000, 60_000);
  const colors = r.picks(COLORS, 2, 3);
  return { product_code: pc, title: `Смартфон ${brand} ${model}`, brand, category: 'electronics.phones', sale_unit: 'piece',
    specs: { model, warranty_months: 12, screen_in10: r.int(61, 69) },
    variants: colors.flatMap((color, ci) => [128, 256, 512].map((st, j) => ({ sku: `${pc}-${ci + 1}-${st}`, attributes: { storage_gb: st, color },
      price: rub(base + j * 800_000), package: pkg(450, 190, 100, 60, { fragile: true }), stock: [] }))) };
}
function tv(r: Rand, pc: string): Listing {
  const inch = r.pick([43, 55, 65]), brand = r.pick(TECH_BRANDS);
  const box = ({ 43: [11_000, 1080, 660, 140], 55: [17_000, 1400, 850, 150], 65: [25_000, 1600, 980, 170] } as Record<number, [number, number, number, number]>)[inch]!;
  return { product_code: pc, title: `Телевизор ${brand} ${inch}"`, brand, category: 'electronics.tv', sale_unit: 'piece',
    specs: { model: `ТВ-${inch}${r.int(10, 99)}`, warranty_months: 24, power_w: inch * 2 },
    variants: [{ sku: `${pc}-1`, attributes: { color: 'чёрный' }, price: rub(r.price(inch * 500, inch * 1200)), package: pkg(box[0], box[1], box[2], box[3], { fragile: true }), stock: [] }] };
}
function audio(r: Rand, pc: string): Listing {
  const brand = r.pick(TECH_BRANDS), kind = r.pick(['Наушники беспроводные', 'Колонка портативная', 'Наушники накладные']);
  return { product_code: pc, title: `${kind} ${brand}`, brand, category: 'electronics.audio', sale_unit: 'piece',
    specs: { model: `А-${r.int(100, 999)}`, warranty_months: 12 },
    variants: r.picks(COLORS, 1, 3).map((color, j) => ({ sku: `${pc}-${j + 1}`, attributes: { color }, price: rub(r.price(1990, 14990)), package: pkg(400, 200, 150, 80), stock: [] })) };
}

/** Ноутбуки, телефоны, ТВ, аудио. */
export function gadgetListings(r: Rand, prefix: string, n: number): Listing[] {
  const makers = [laptop, phone, tv, audio];
  return Array.from({ length: n }, (_, i) => makers[i % makers.length]!(r, code(prefix, i + 1)));
}

interface Appl { title: string; cat: string; pkg: [number, number, number, number]; fragile?: boolean; price: [number, number]; power: [number, number]; volume?: [number, number]; energy?: boolean }
const APPLIANCES: Appl[] = [
  { title: 'Холодильник двухкамерный', cat: 'electronics.appliances', pkg: [68_000, 1850, 650, 700], price: [34_990, 89_990], power: [100, 200], volume: [280, 450], energy: true },
  { title: 'Стиральная машина', cat: 'electronics.appliances', pkg: [63_000, 850, 600, 600], price: [24_990, 59_990], power: [1800, 2300], volume: [6, 10], energy: true },
  { title: 'Посудомоечная машина', cat: 'electronics.appliances', pkg: [45_000, 850, 600, 600], price: [29_990, 54_990], power: [1800, 2100], energy: true },
  { title: 'Микроволновая печь', cat: 'electronics.kitchen', pkg: [12_000, 500, 400, 320], fragile: true, price: [5_990, 14_990], power: [700, 1000], volume: [20, 30] },
  { title: 'Чайник электрический', cat: 'electronics.kitchen', pkg: [1_400, 250, 200, 250], price: [1_490, 4_990], power: [1800, 2200], volume: [1, 2] },
  { title: 'Кофемашина', cat: 'electronics.kitchen', pkg: [9_500, 450, 300, 400], fragile: true, price: [19_990, 69_990], power: [1350, 1500] },
  { title: 'Пылесос', cat: 'electronics.cleaning', pkg: [6_800, 450, 350, 350], price: [6_990, 24_990], power: [1600, 2200] },
  { title: 'Утюг', cat: 'electronics.cleaning', pkg: [1_600, 300, 150, 150], price: [1_990, 6_990], power: [2000, 2600] },
];

/** Бытовая техника: крупная и мелкая. */
export function applianceListings(r: Rand, prefix: string, n: number): Listing[] {
  return Array.from({ length: n }, (_, i) => {
    const a = APPLIANCES[i % APPLIANCES.length]!, pc = code(prefix, i + 1), brand = r.pick(TECH_BRANDS);
    return { product_code: pc, title: `${a.title} ${brand}`, brand, category: a.cat, sale_unit: 'piece',
      specs: { model: `${brand.slice(0, 2).toUpperCase()}-${r.int(100, 9999)}`, warranty_months: r.pick([12, 24, 36]), power_w: r.int(a.power[0], a.power[1]),
        ...(a.energy ? { energy_class: r.pick(['a_plus_plus', 'a_plus', 'a']) } : {}), ...(a.volume ? { volume_l: r.int(a.volume[0], a.volume[1]) } : {}) },
      variants: r.picks(['белый', 'серебристый', 'чёрный'], 1, 2).map((color, j) => ({ sku: `${pc}-${j + 1}`, attributes: { color },
        price: rub(r.price(a.price[0], a.price[1])), package: pkg(a.pkg[0], a.pkg[1], a.pkg[2], a.pkg[3], a.fragile ? { fragile: true } : {}), stock: [] })) };
  });
}
