// Техника: ноутбуки, телефоны, телевизоры, аудио; крупная и мелкая бытовая техника. Цены — SGD.
// Крупное (холодильник, стиральная машина) — только грузовой доставкой: сторона больше 1,2 м или вес больше 30 кг.
import type { Rand } from '../random.ts';
import { code, pkg, sgd, type Listing } from './types.ts';

export const TECH_BRANDS = ['Qubitron', 'Orbitex', 'Voltra', 'Lumio', 'Kairo', 'Nimbus Tech'];
const CPUS = ['8-core 3.2 GHz', '6-core 4.0 GHz', '10-core 3.6 GHz', '12-core 4.4 GHz'];
const COLORS = ['black', 'silver', 'blue', 'white', 'green'];

function laptop(r: Rand, pc: string): Listing {
  const screen = r.pick([140, 156, 160]), ram = r.pick([8, 16, 32]), brand = r.pick(TECH_BRANDS), model = `${r.pick(['Pro', 'Air', 'Book', 'Work'])} ${screen / 10 | 0}`;
  const base = r.price(899, 1499) + ram * 3_000;
  return { product_code: pc, title: `${brand} ${model} Laptop, ${screen / 10}", ${ram} GB RAM`, brand, category: 'electronics.laptops', sale_unit: 'piece',
    specs: { model, warranty_months: r.pick([12, 24]), screen_in10: screen, cpu: r.pick(CPUS), ram_gb: ram, power_w: 65 },
    variants: [256, 512, 1024].map((st, j) => ({ sku: `${pc}-${st}`, attributes: { storage_gb: st, color: 'silver' }, price: sgd(base + j * 15_000),
      package: pkg(2700, 450, 330, 80, { fragile: true }), stock: [] })) };
}
function phone(r: Rand, pc: string): Listing {
  const brand = r.pick(TECH_BRANDS), model = `${r.pick(['Nova', 'Star', 'Lite', 'Max'])} ${r.int(5, 14)}`, base = r.price(299, 1199);
  const colors = r.picks(COLORS, 2, 3);
  return { product_code: pc, title: `${brand} ${model} Smartphone`, brand, category: 'electronics.phones', sale_unit: 'piece',
    specs: { model, warranty_months: 12, screen_in10: r.int(61, 69) },
    variants: colors.flatMap((color, ci) => [128, 256, 512].map((st, j) => ({ sku: `${pc}-${ci + 1}-${st}`, attributes: { storage_gb: st, color },
      price: sgd(base + j * 15_000), package: pkg(450, 190, 100, 60, { fragile: true }), stock: [] }))) };
}
function tv(r: Rand, pc: string): Listing {
  const inch = r.pick([43, 55, 65]), brand = r.pick(TECH_BRANDS);
  const box = ({ 43: [11_000, 1080, 660, 140], 55: [17_000, 1400, 850, 150], 65: [25_000, 1600, 980, 170] } as Record<number, [number, number, number, number]>)[inch]!;
  return { product_code: pc, title: `${brand} ${inch}" 4K Smart TV`, brand, category: 'electronics.tv', sale_unit: 'piece',
    specs: { model: `TV-${inch}${r.int(10, 99)}`, warranty_months: 24, power_w: inch * 2 },
    variants: [{ sku: `${pc}-1`, attributes: { color: 'black' }, price: sgd(r.price(inch * 10, inch * 25)), package: pkg(box[0], box[1], box[2], box[3], { fragile: true }), stock: [] }] };
}
function audio(r: Rand, pc: string): Listing {
  const brand = r.pick(TECH_BRANDS), kind = r.pick(['Wireless Earbuds', 'Portable Speaker', 'Over-Ear Headphones']);
  return { product_code: pc, title: `${brand} ${kind}`, brand, category: 'electronics.audio', sale_unit: 'piece',
    specs: { model: `A-${r.int(100, 999)}`, warranty_months: 12 },
    variants: r.picks(COLORS, 1, 3).map((color, j) => ({ sku: `${pc}-${j + 1}`, attributes: { color }, price: sgd(r.price(39, 399)), package: pkg(400, 200, 150, 80), stock: [] })) };
}

/** Ноутбуки, телефоны, ТВ, аудио. */
export function gadgetListings(r: Rand, prefix: string, n: number): Listing[] {
  const makers = [laptop, phone, tv, audio];
  return Array.from({ length: n }, (_, i) => makers[i % makers.length]!(r, code(prefix, i + 1)));
}

interface Appl { title: string; cat: string; pkg: [number, number, number, number]; fragile?: boolean; price: [number, number]; power: [number, number]; volume?: [number, number]; energy?: boolean }
const APPLIANCES: Appl[] = [
  { title: 'Two-Door Refrigerator', cat: 'electronics.appliances', pkg: [68_000, 1850, 650, 700], price: [699, 1899], power: [100, 200], volume: [280, 450], energy: true },
  { title: 'Front Load Washing Machine', cat: 'electronics.appliances', pkg: [63_000, 850, 600, 600], price: [499, 1299], power: [1800, 2300], volume: [7, 10], energy: true },
  { title: 'Dishwasher', cat: 'electronics.appliances', pkg: [45_000, 850, 600, 600], price: [599, 1199], power: [1800, 2100], energy: true },
  { title: 'Microwave Oven', cat: 'electronics.kitchen', pkg: [12_000, 500, 400, 320], fragile: true, price: [89, 299], power: [700, 1000], volume: [20, 30] },
  { title: 'Rice Cooker', cat: 'electronics.kitchen', pkg: [3_500, 350, 300, 280], price: [49, 249], power: [500, 900], volume: [1, 2] },
  { title: 'Electric Kettle', cat: 'electronics.kitchen', pkg: [1_400, 250, 200, 250], price: [25, 89], power: [1800, 2200], volume: [1, 2] },
  { title: 'Espresso Machine', cat: 'electronics.kitchen', pkg: [9_500, 450, 300, 400], fragile: true, price: [299, 1299], power: [1350, 1500] },
  { title: 'Air Purifier', cat: 'electronics.climate', pkg: [8_000, 450, 350, 650], price: [199, 699], power: [30, 60] },
  { title: 'Stand Fan', cat: 'electronics.climate', pkg: [5_500, 700, 400, 150], price: [49, 169], power: [40, 60] },
  { title: 'Cordless Vacuum Cleaner', cat: 'electronics.cleaning', pkg: [4_800, 800, 300, 200], price: [199, 799], power: [300, 600] },
];

/** Бытовая техника: крупная и мелкая. */
export function applianceListings(r: Rand, prefix: string, n: number): Listing[] {
  return Array.from({ length: n }, (_, i) => {
    const a = APPLIANCES[i % APPLIANCES.length]!, pc = code(prefix, i + 1), brand = r.pick(TECH_BRANDS);
    return { product_code: pc, title: `${brand} ${a.title}`, brand, category: a.cat, sale_unit: 'piece',
      specs: { model: `${brand.slice(0, 2).toUpperCase()}-${r.int(100, 9999)}`, warranty_months: r.pick([12, 24, 36]), power_w: r.int(a.power[0], a.power[1]),
        ...(a.energy ? { energy_class: r.pick(['a_plus_plus', 'a_plus', 'a']) } : {}), ...(a.volume ? { volume_l: r.int(a.volume[0], a.volume[1]) } : {}) },
      variants: r.picks(['white', 'silver', 'black'], 1, 2).map((color, j) => ({ sku: `${pc}-${j + 1}`, attributes: { color },
        price: sgd(r.price(a.price[0], a.price[1])), package: pkg(a.pkg[0], a.pkg[1], a.pkg[2], a.pkg[3], a.fragile ? { fragile: true } : {}), stock: [] })) };
  });
}
