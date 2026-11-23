// Дом: мебель (крупная — большие коробки), текстиль, свет; хозтовары: краски, лампы, крепёж на развес, шланги, инструмент. Цены — SGD.
import type { Rand } from '../random.ts';
import { code, pkg, sgd, type Listing } from './types.ts';

export const HOME_BRANDS = ['Hearth & Home', 'Cozy Nest', 'Workshop Co.', 'Pine Grove', 'BrushWorks', 'Lumen'];
interface Furn { title: string; cat: string; material: string[]; assembly: boolean; pkg: [number, number, number, number]; price: [number, number]; colors: string[]; fragile?: boolean }
const FURNITURE: Furn[] = [
  { title: '3-Seater Sofa Bed', cat: 'home.furniture', material: ['velvet', 'linen blend', 'faux leather'], assembly: false, pkg: [78_000, 2200, 950, 900], price: [599, 1599], colors: ['grey', 'beige', 'forest green'] },
  { title: 'Rattan Armchair', cat: 'home.furniture', material: ['natural rattan'], assembly: false, pkg: [12_000, 900, 800, 800], price: [199, 499], colors: ['natural'] },
  { title: 'Teak Dining Table', cat: 'home.furniture', material: ['solid teak', 'engineered wood'], assembly: true, pkg: [32_000, 1650, 950, 130], price: [399, 1299], colors: ['teak', 'white'] },
  { title: 'Wooden Dining Chair', cat: 'home.furniture', material: ['solid rubberwood'], assembly: true, pkg: [6_500, 900, 500, 450], price: [69, 159], colors: ['natural', 'black'] },
  { title: '2-Door Wardrobe', cat: 'home.furniture', material: ['engineered wood'], assembly: true, pkg: [86_000, 2000, 600, 450], price: [299, 899], colors: ['white', 'walnut'] },
  { title: '5-Tier Bookshelf', cat: 'home.furniture', material: ['engineered wood', 'steel'], assembly: true, pkg: [14_000, 1800, 400, 100], price: [79, 199], colors: ['white', 'black'] },
  { title: 'Queen Bed Frame', cat: 'home.furniture', material: ['solid pine'], assembly: true, pkg: [46_000, 2050, 1650, 150], price: [399, 999], colors: ['natural', 'white'] },
  { title: 'Cotton Bedsheet Set (Queen)', cat: 'home.textile', material: ['100% cotton'], assembly: false, pkg: [1_400, 400, 300, 80], price: [39, 99], colors: ['white', 'grey', 'sage'] },
  { title: 'Memory Foam Pillow', cat: 'home.textile', material: ['memory foam'], assembly: false, pkg: [1_200, 650, 450, 150], price: [29, 79], colors: ['white'] },
  { title: 'Ceramic Table Lamp', cat: 'home.lighting', material: ['ceramic'], assembly: false, pkg: [2_200, 400, 250, 250], price: [39, 129], colors: ['white', 'terracotta'], fragile: true },
  { title: 'Round Wall Mirror', cat: 'home.decor', material: ['glass, metal frame'], assembly: false, pkg: [7_500, 900, 900, 70], price: [69, 199], colors: ['gold', 'black'], fragile: true },
];

export function furnitureListings(r: Rand, prefix: string, n: number): Listing[] {
  return Array.from({ length: n }, (_, i) => {
    const f = FURNITURE[i % FURNITURE.length]!, pc = code(prefix, i + 1), price = r.price(f.price[0], f.price[1]);
    return { product_code: pc, title: f.title, brand: r.pick(HOME_BRANDS), category: f.cat, sale_unit: 'piece',
      specs: (f.cat === 'home.furniture' ? { material: r.pick(f.material), assembly_required: f.assembly } : {}) as Listing['specs'],
      variants: f.colors.map((color, j) => ({ sku: `${pc}-${j + 1}`, attributes: { color }, price: sgd(price),
        package: pkg(f.pkg[0], f.pkg[1], f.pkg[2], f.pkg[3], f.fragile ? { fragile: true } : {}), stock: [] })) };
  });
}

/** Хозтовары: краски (объём × цвет), лампы (цветовая температура), крепёж на развес, шланги (длина), инструмент. */
export function hardwareListings(r: Rand, prefix: string): Listing[] {
  const paintColors = ['white', 'ivory', 'pale grey', 'mint'];
  const L: Listing[] = [];
  let k = 0;
  const pc = () => code(prefix, ++k);
  for (const [title, finish] of [['Interior Wall Paint', 'matte'], ['All-Purpose Enamel', 'gloss'], ['Kitchen & Bathroom Paint', 'satin']] as const) {
    const p = pc(), b1 = r.price(12.9, 24.9), b2 = r.price(29.9, 59.9);
    L.push({ product_code: p, title, brand: r.pick(HOME_BRANDS), category: 'paint.interior', sale_unit: 'packed', measure: { unit: 'ml' }, specs: { finish },
      variants: r.picks(paintColors, 2, 3).flatMap((color, ci) => [[1000, b1, [1300, 110, 110, 130]], [5000, b2, [6300, 190, 190, 220]]].map(([v, price, box]) => ({
        sku: `${p}-${ci + 1}-${v}`, attributes: { volume: v as number, color }, quantity: v as number, price: sgd(price as number),
        package: pkg(...(box as [number, number, number, number])), stock: [] }))) });
  }
  for (const [socket, power] of [['e27', 9], ['e14', 6], ['gu10', 5]] as const) {
    const p = pc(), price = r.price(2.9, 7.9);
    L.push({ product_code: p, title: `LED Bulb ${socket.toUpperCase()} ${power}W`, brand: 'Lumen', category: 'lighting.bulbs', sale_unit: 'piece', specs: { socket, power_w: power },
      variants: [2700, 4000, 6500].map(t => ({ sku: `${p}-${t}`, attributes: { color_temp_k: t }, price: sgd(price), package: pkg(60, 60, 60, 110, { fragile: true }), stock: [] })) });
  }
  for (const [title, coating] of [['Wood Screws 4×40 mm', 'zinc'], ['Self-Drilling Metal Screws 4.2×19 mm', 'phosphate'], ['Common Nails 3×70 mm', 'bright']] as const) {
    const p = pc();
    L.push({ product_code: p, title: `${title}, by weight`, category: 'fasteners.screws', sale_unit: 'weight', measure: { unit: 'g', tolerance_pct: 5 },
      variants: [{ sku: `${p}-1`, attributes: { coating }, price: sgd(r.price(8.9, 15.9)), package: pkg(1000, 150, 100, 50), stock: [] }] });
  }
  { const p = pc();
    L.push({ product_code: p, title: 'Garden Hose 1/2"', brand: 'Pine Grove', category: 'garden.hoses', sale_unit: 'piece',
      variants: [[15, 2200, 350], [25, 3500, 400], [50, 6800, 450]].map(([m, w, s]) => ({ sku: `${p}-${m}`, attributes: { length: m! }, price: sgd(r.price(m! * 1.2, m! * 2)), package: pkg(w!, s!, s!, 100), stock: [] })) }); }
  for (const [title, w] of [['Cordless Drill Driver 18V', 2400], ['Rotary Hammer Drill', 4200], ['Electric Jigsaw', 2600]] as const) {
    const p = pc();
    L.push({ product_code: p, title, brand: r.pick(HOME_BRANDS), category: 'tools.power', sale_unit: 'piece',
      variants: [{ sku: `${p}-1`, attributes: {}, price: sgd(r.price(59, 299)), package: pkg(w, 400, 300, 120), stock: [] }] });
  }
  return L;
}
