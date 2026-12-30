// Baan & Build: paints (volume × colour), light bulbs, fasteners by weight, hoses, tools, furniture and textiles.
import type { Rand } from '../random.ts';
import { code, pkg, thb, type Listing } from './types.ts';

export function homeListings(r: Rand, prefix: string): Listing[] {
  const L: Listing[] = [];
  const pc = () => code(prefix, L.length + 1);
  // paints: a gallon (3.785 l) and a 9 l bucket
  for (const [title, brand, finish, gal, bucket, colors] of [
    ['TOA 4 Seasons Interior Paint', 'TOA', 'matte', 690, 1490, ['white', 'ivory', 'pale grey', 'mint']],
    ['TOA SuperShield Exterior Paint', 'TOA', 'satin', 1290, 2790, ['white', 'cream', 'sky blue']],
    ['Beger Cool All Seasons Paint', 'Beger', 'gloss', 890, 1990, ['white', 'beige']],
  ] as [string, string, string, number, number, string[]][]) {
    const p = pc();
    L.push({ product_code: p, title, brand, category: 'paint.interior', sale_unit: 'packed', measure: { unit: 'ml' }, specs: { finish },
      variants: colors.slice(0, r.int(2, colors.length)).flatMap((color, ci) => ([[3785, gal, [5000, 190, 190, 200]], [9000, bucket, [11000, 260, 260, 300]]] as [number, number, number[]][]).map(([v, price, box]) => ({
        sku: p + '-' + (ci + 1) + '-' + v, attributes: { volume: v, color }, quantity: v, price: thb(price),
        package: pkg(box[0]!, box[1]!, box[2]!, box[3]!), stock: [] }))) });
  }
  for (const [title, socket, power, price] of [['Philips LED Bulb E27 9W', 'e27', 9, 99], ['Philips LED Bulb E27 13W', 'e27', 13, 139], ['Philips LED Bulb E14 5W', 'e14', 5, 119], ['Lamptan LED Spotlight GU10 5W', 'gu10', 5, 89]] as [string, string, number, number][]) {
    const p = pc();
    L.push({ product_code: p, title, brand: title.split(' ')[0], category: 'lighting.bulbs', sale_unit: 'piece', specs: { socket, power_w: power },
      variants: [3000, 6500].map(t => ({ sku: p + '-' + t, attributes: { color_temp_k: t }, price: thb(price), package: pkg(60, 60, 60, 110, { fragile: true }), stock: [] })) });
  }
  for (const [title, coating, price] of [['Stainless Steel Wood Screws 4×40 mm, by weight', 'stainless', 290], ['Self-Drilling Roofing Screws 5.5×25 mm, by weight', 'zinc', 220], ['Common Nails 3 inch, by weight', 'bright', 75]] as [string, string, number][]) {
    const p = pc();
    L.push({ product_code: p, title, category: 'fasteners.screws', sale_unit: 'weight', measure: { unit: 'g', tolerance_pct: 5 },
      variants: [{ sku: p + '-1', attributes: { coating }, price: thb(price), package: pkg(1000, 150, 100, 50), stock: [] }] });
  }
  { const p = pc();
    L.push({ product_code: p, title: 'Spring Garden Hose 1/2 inch', brand: 'Spring', category: 'garden.hoses', sale_unit: 'piece',
      variants: ([[10, 1500, 300, 259], [20, 2800, 350, 459], [30, 4100, 400, 659]] as number[][]).map(([m, w, s, price]) => ({ sku: p + '-' + m, attributes: { length: m! }, price: thb(price!), package: pkg(w!, s!, s!, 100), stock: [] })) }); }
  for (const [title, brand, w, price] of [['Bosch GSR 120-LI Cordless Drill Driver 12V', 'Bosch', 2400, 2990], ['Makita HR2470 Rotary Hammer', 'Makita', 4200, 4590], ['Bosch PST 650 Jigsaw', 'Bosch', 2600, 2290]] as [string, string, number, number][]) {
    const p = pc();
    L.push({ product_code: p, title, brand, category: 'tools.power', sale_unit: 'piece',
      variants: [{ sku: p + '-1', attributes: {}, price: thb(price), package: pkg(w, 400, 300, 120), stock: [] }] });
  }
  // furniture and textiles
  for (const [title, cat, material, assembly, box, price, colors, fragile] of [
    ['3-Seater Fabric Sofa', 'home.furniture', 'polyester fabric, wood frame', false, [62_000, 2050, 900, 850], 12900, ['grey', 'beige'], false],
    ['Teak Dining Table, 6 seats', 'home.furniture', 'solid teak', true, [38_000, 1700, 950, 140], 15900, ['natural teak'], false],
    ['Rattan Armchair', 'home.furniture', 'natural rattan', false, [12_000, 900, 800, 800], 3490, ['natural'], false],
    ['2-Door Wardrobe', 'home.furniture', 'particle board, melamine', true, [80_000, 1900, 600, 450], 5990, ['white', 'oak'], false],
    ['Queen Bed Frame 5 ft', 'home.furniture', 'rubberwood', true, [46_000, 2050, 1600, 150], 7990, ['natural', 'white'], false],
    ['Cotton Bedsheet Set, Queen 5 ft', 'home.textile', '100% cotton', false, [1_400, 400, 300, 80], 1290, ['white', 'grey', 'sage'], false],
    ['Ceramic Table Lamp', 'home.lighting', 'ceramic', false, [2_200, 400, 250, 250], 890, ['white', 'terracotta'], true],
  ] as [string, string, string, boolean, number[], number, string[], boolean][]) {
    const p = pc();
    L.push({ product_code: p, title, category: cat, sale_unit: 'piece',
      specs: (cat === 'home.furniture' ? { material, assembly_required: assembly } : {}) as Listing['specs'],
      variants: colors.map((color, j) => ({ sku: p + '-' + (j + 1), attributes: { color }, price: thb(price), package: pkg(box[0]!, box[1]!, box[2]!, box[3]!, fragile ? { fragile: true } : {}), stock: [] })) });
  }
  return L;
}
