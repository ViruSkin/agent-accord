// Electronics. Papaya Tech — smartphones, laptops, tablets, audio, accessories.
// Home appliances (large ones by truck delivery only) are at Baan & Build and Coral Hyper.
import type { Rand } from '../random.ts';
import { code, pkg, thb, type Listing } from './types.ts';

type V = { attrs: Record<string, string | number>; price: number };
interface Item { title: string; brand: string; cat: string; specs: Record<string, string | number>; colors: string[]; storages?: [number, number][]; price?: number; pkg: [number, number, number, number]; fragile?: boolean }

const IT: Item[] = [
  { title: 'iPhone 16', brand: 'Apple', cat: 'electronics.phones', specs: { model: 'iPhone 16', warranty_months: 12, screen_in10: 61 }, colors: ['black', 'white', 'teal'], storages: [[128, 29900], [256, 33900], [512, 41900]], pkg: [400, 180, 95, 55], fragile: true },
  { title: 'iPhone 16 Pro', brand: 'Apple', cat: 'electronics.phones', specs: { model: 'iPhone 16 Pro', warranty_months: 12, screen_in10: 63 }, colors: ['black titanium', 'natural titanium', 'desert titanium'], storages: [[128, 39900], [256, 43900], [512, 51900]], pkg: [450, 180, 95, 55], fragile: true },
  { title: 'Samsung Galaxy S25', brand: 'Samsung', cat: 'electronics.phones', specs: { model: 'SM-S931', warranty_months: 12, screen_in10: 62 }, colors: ['navy', 'icy blue', 'mint'], storages: [[256, 29900], [512, 33900]], pkg: [420, 180, 95, 55], fragile: true },
  { title: 'Samsung Galaxy A56 5G', brand: 'Samsung', cat: 'electronics.phones', specs: { model: 'SM-A566', warranty_months: 12, screen_in10: 67 }, colors: ['awesome graphite', 'awesome lightgray'], storages: [[128, 13990], [256, 15490]], pkg: [450, 180, 95, 55], fragile: true },
  { title: 'Xiaomi Redmi Note 14 Pro 5G', brand: 'Xiaomi', cat: 'electronics.phones', specs: { model: 'Redmi Note 14 Pro 5G', warranty_months: 15, screen_in10: 67 }, colors: ['midnight black', 'ocean blue'], storages: [[256, 10990], [512, 12990]], pkg: [480, 180, 95, 60], fragile: true },
  { title: 'OPPO Reno13 5G', brand: 'OPPO', cat: 'electronics.phones', specs: { model: 'Reno13 5G', warranty_months: 12, screen_in10: 66 }, colors: ['luminous blue', 'plume purple'], storages: [[256, 15990]], pkg: [450, 180, 95, 55], fragile: true },
  { title: 'MacBook Air 13" M4, 16 GB', brand: 'Apple', cat: 'electronics.laptops', specs: { model: 'MacBook Air M4', warranty_months: 12, screen_in10: 136, cpu: 'Apple M4, 10-core', ram_gb: 16, power_w: 30 }, colors: ['midnight', 'sky blue', 'silver'], storages: [[256, 39900], [512, 46900]], pkg: [1900, 360, 260, 70], fragile: true },
  { title: 'ASUS Vivobook 15, Core i5, 16 GB', brand: 'ASUS', cat: 'electronics.laptops', specs: { model: 'X1504VA', warranty_months: 24, screen_in10: 156, cpu: 'Intel Core i5-1335U', ram_gb: 16, power_w: 45 }, colors: ['quiet blue'], storages: [[512, 18990]], pkg: [2600, 450, 330, 80], fragile: true },
  { title: 'Lenovo IdeaPad Slim 3, Ryzen 5, 16 GB', brand: 'Lenovo', cat: 'electronics.laptops', specs: { model: '15ABR8', warranty_months: 24, screen_in10: 156, cpu: 'AMD Ryzen 5 7530U', ram_gb: 16, power_w: 65 }, colors: ['arctic grey'], storages: [[512, 17490]], pkg: [2500, 450, 330, 80], fragile: true },
  { title: 'Acer Nitro V 15 Gaming Laptop, RTX 4050', brand: 'Acer', cat: 'electronics.laptops', specs: { model: 'ANV15-51', warranty_months: 36, screen_in10: 156, cpu: 'Intel Core i5-13420H', ram_gb: 16, power_w: 135 }, colors: ['obsidian black'], storages: [[512, 29990]], pkg: [3400, 500, 350, 90], fragile: true },
  { title: 'iPad 11" (A16), Wi-Fi', brand: 'Apple', cat: 'electronics.tablets', specs: { model: 'iPad A16', warranty_months: 12 }, colors: ['blue', 'silver'], storages: [[128, 12900], [256, 16400]], pkg: [800, 280, 200, 50], fragile: true },
  { title: 'AirPods 4', brand: 'Apple', cat: 'electronics.audio', specs: { model: 'AirPods 4', warranty_months: 12 }, colors: ['white'], price: 4990, pkg: [200, 110, 110, 50] },
  { title: 'AirPods Pro 2', brand: 'Apple', cat: 'electronics.audio', specs: { model: 'AirPods Pro 2 (USB-C)', warranty_months: 12 }, colors: ['white'], price: 8990, pkg: [220, 110, 110, 50] },
  { title: 'JBL Flip 6 Portable Speaker', brand: 'JBL', cat: 'electronics.audio', specs: { model: 'Flip 6', warranty_months: 12 }, colors: ['black', 'blue', 'red'], price: 3990, pkg: [750, 220, 100, 100] },
  { title: 'Sony WH-1000XM5 Wireless Headphones', brand: 'Sony', cat: 'electronics.audio', specs: { model: 'WH-1000XM5', warranty_months: 12 }, colors: ['black', 'silver'], price: 12990, pkg: [700, 270, 220, 90] },
  { title: 'Logitech MX Master 3S Mouse', brand: 'Logitech', cat: 'electronics.accessories', specs: { model: 'MX Master 3S', warranty_months: 12 }, colors: ['graphite', 'pale grey'], price: 3690, pkg: [300, 170, 120, 70] },
];

export function itListings(r: Rand, prefix: string): Listing[] {
  return IT.map((it, i) => {
    const pc = code(prefix, i + 1);
    const vs: V[] = it.storages ? it.colors.flatMap(color => it.storages!.map(([st, p]) => ({ attrs: { storage_gb: st, color }, price: p }))) : it.colors.map(color => ({ attrs: { color }, price: it.price! }));
    return { product_code: pc, title: it.title, brand: it.brand, category: it.cat, sale_unit: 'piece' as const, specs: it.specs,
      variants: vs.map((v, j) => ({ sku: pc + '-' + (j + 1), attributes: v.attrs, price: thb(v.price), package: pkg(it.pkg[0], it.pkg[1], it.pkg[2], it.pkg[3], it.fragile ? { fragile: true } : {}), stock: [] })) };
  }).map(l => (void r, l));
}

interface Appl { title: string; brand: string; cat: string; model: string; warranty: number; power: number; price: number; colors: string[]; pkg: [number, number, number, number]; fragile?: boolean; energy?: string; volume_l?: number }
export const APPLIANCES: Record<string, Appl> = {
  fridge: { title: 'Hitachi 2-Door Inverter Refrigerator 14.4 cu.ft', brand: 'Hitachi', cat: 'electronics.appliances', model: 'R-VX400PF', warranty: 12, power: 120, price: 14990, colors: ['brilliant silver'], pkg: [68_000, 1750, 700, 750], energy: 'a_plus', volume_l: 407 },
  washer: { title: 'Samsung Front Load Washing Machine 9 kg', brand: 'Samsung', cat: 'electronics.appliances', model: 'WW90T', warranty: 24, power: 2000, price: 13990, colors: ['white', 'inox'], pkg: [70_000, 850, 650, 600], energy: 'a_plus_plus', volume_l: 9 },
  microwave: { title: 'Sharp Microwave Oven 20 L', brand: 'Sharp', cat: 'electronics.kitchen', model: 'R-2200F', warranty: 12, power: 800, price: 2490, colors: ['silver'], pkg: [12_000, 500, 400, 320], fragile: true, volume_l: 20 },
  ricecooker: { title: 'Sharp Rice Cooker 1.8 L', brand: 'Sharp', cat: 'electronics.kitchen', model: 'KS-19ET', warranty: 12, power: 700, price: 990, colors: ['white'], pkg: [3_500, 350, 300, 280], volume_l: 2 },
  kettle: { title: 'Tefal Electric Kettle 1.7 L', brand: 'Tefal', cat: 'electronics.kitchen', model: 'KO2001', warranty: 24, power: 2200, price: 790, colors: ['white'], pkg: [1_400, 250, 200, 250] },
  fan: { title: 'Hatari Stand Fan 16"', brand: 'Hatari', cat: 'electronics.climate', model: 'HT-S16M7', warranty: 36, power: 50, price: 1190, colors: ['white', 'grey'], pkg: [5_500, 700, 400, 150] },
  purifier: { title: 'Philips Air Purifier 2000 Series', brand: 'Philips', cat: 'electronics.climate', model: 'AC2887', warranty: 24, power: 56, price: 6990, colors: ['white'], pkg: [8_000, 450, 350, 650] },
  vacuum: { title: 'Electrolux Cordless Stick Vacuum', brand: 'Electrolux', cat: 'electronics.cleaning', model: 'EFP71512', warranty: 24, power: 300, price: 5990, colors: ['grey'], pkg: [4_800, 800, 300, 200] },
};

export function applianceListings(prefix: string, keys: string[], start = 0): Listing[] {
  return keys.map((k, i) => {
    const a = APPLIANCES[k]!, pc = code(prefix, start + i + 1);
    return { product_code: pc, title: a.title, brand: a.brand, category: a.cat, sale_unit: 'piece' as const,
      specs: { model: a.model, warranty_months: a.warranty, power_w: a.power, ...(a.energy ? { energy_class: a.energy } : {}), ...(a.volume_l ? { volume_l: a.volume_l } : {}) },
      variants: a.colors.map((color, j) => ({ sku: pc + '-' + (j + 1), attributes: { color }, price: thb(a.price), package: pkg(a.pkg[0], a.pkg[1], a.pkg[2], a.pkg[3], a.fragile ? { fragile: true } : {}), stock: [] })) };
  });
}
