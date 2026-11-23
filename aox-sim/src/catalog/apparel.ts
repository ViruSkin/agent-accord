// Одежда и обувь: варианты — размер × цвет (международная сетка), у обуви — EU.
import type { Rand } from '../random.ts';
import { code, pkg, sgd, type Listing } from './types.ts';

const ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL'];
const COLORS = ['black', 'white', 'grey', 'navy', 'beige', 'olive', 'burgundy', 'sky blue'];
interface Cloth { title: string; cat: string; gender: string[]; season: string; material: string[]; pkg: [number, number, number, number]; price: [number, number]; sizes: string[] }
const CLOTHES: Cloth[] = [
  { title: 'Essential Cotton T-Shirt', cat: 'apparel.tshirts', gender: ['men', 'women', 'unisex'], season: 'summer', material: ['100% cotton', '95% cotton, 5% elastane'], pkg: [220, 300, 250, 30], price: [12.9, 29.9], sizes: ['XS', 'S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Linen Short-Sleeve Shirt', cat: 'apparel.shirts', gender: ['men'], season: 'summer', material: ['100% linen'], pkg: [280, 350, 250, 40], price: [39.9, 69.9], sizes: ['S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Oversized Hoodie', cat: 'apparel.hoodies', gender: ['unisex'], season: 'all', material: ['80% cotton, 20% polyester'], pkg: [650, 350, 300, 70], price: [39.9, 79.9], sizes: ['S', 'M', 'L', 'XL'] },
  { title: 'Straight Fit Jeans', cat: 'apparel.jeans', gender: ['men', 'women'], season: 'all', material: ['98% cotton, 2% elastane'], pkg: [750, 350, 300, 50], price: [49.9, 99.9], sizes: ['S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Lightweight Rain Jacket', cat: 'apparel.outerwear', gender: ['men', 'women'], season: 'all', material: ['100% nylon, water-repellent'], pkg: [450, 350, 250, 50], price: [59.9, 119.9], sizes: ['S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Packable Down Jacket (Travel)', cat: 'apparel.outerwear', gender: ['women', 'men'], season: 'winter', material: ['100% polyamide, 90% down fill'], pkg: [700, 400, 300, 120], price: [99.9, 199.9], sizes: ['XS', 'S', 'M', 'L', 'XL'] },
  { title: 'Midi Wrap Dress', cat: 'apparel.dresses', gender: ['women'], season: 'summer', material: ['100% viscose'], pkg: [350, 350, 250, 30], price: [45.9, 89.9], sizes: ['XS', 'S', 'M', 'L'] },
  { title: 'Chino Shorts', cat: 'apparel.shorts', gender: ['men'], season: 'summer', material: ['97% cotton, 3% elastane'], pkg: [350, 350, 250, 40], price: [29.9, 49.9], sizes: ['S', 'M', 'L', 'XL'] },
  { title: 'Batik Print Blouse', cat: 'apparel.shirts', gender: ['women'], season: 'summer', material: ['100% rayon'], pkg: [250, 350, 250, 30], price: [39.9, 79.9], sizes: ['XS', 'S', 'M', 'L', 'XL'] },
  { title: 'Activewear Leggings', cat: 'apparel.sportswear', gender: ['women'], season: 'all', material: ['78% nylon, 22% spandex'], pkg: [250, 300, 200, 30], price: [29.9, 69.9], sizes: ['XS', 'S', 'M', 'L', 'XL'] },
];
interface Shoe { title: string; gender: string; season: string; material: string; price: [number, number]; eu: [number, number]; w: number }
const SHOES: Shoe[] = [
  { title: 'Running Shoes', gender: 'unisex', season: 'all', material: 'mesh upper, EVA sole', price: [89, 189], eu: [36, 46], w: 1100 },
  { title: 'Canvas Low-Top Sneakers', gender: 'unisex', season: 'summer', material: 'cotton canvas, rubber sole', price: [39.9, 79.9], eu: [35, 45], w: 900 },
  { title: 'Leather Loafers', gender: 'men', season: 'all', material: 'genuine leather', price: [99, 199], eu: [39, 46], w: 1200 },
  { title: 'Strappy Sandals', gender: 'women', season: 'summer', material: 'synthetic leather', price: [29.9, 69.9], eu: [35, 41], w: 600 },
  { title: 'Block Heel Pumps', gender: 'women', season: 'all', material: 'faux suede', price: [59.9, 119.9], eu: [35, 41], w: 1000 },
];
export const APPAREL_BRANDS = ['North Breeze', 'Plain Form', 'Thread & Loom', 'Metro Lane', 'Monsoon Line', 'Tropic Studio'];
const GENDER: Record<string, string> = { men: "Men's", women: "Women's", unisex: 'Unisex', kids: "Kids'" };

export function apparelListings(r: Rand, prefix: string, n: number): Listing[] {
  return r.picks(CLOTHES, n, n).map((c, i) => {
    const pc = code(prefix, i + 1), colors = r.picks(COLORS, 2, 3), sizes = r.picks(c.sizes, 3, c.sizes.length).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    const price = r.price(c.price[0], c.price[1]), gender = r.pick(c.gender);
    return {
      product_code: pc, title: `${GENDER[gender]} ${c.title}`, brand: r.pick(APPAREL_BRANDS), category: c.cat, sale_unit: 'piece',
      specs: { gender, season: c.season, material: r.pick(c.material) },
      variants: colors.flatMap((color, ci) => sizes.map(size => ({
        sku: `${pc}-${ci + 1}-${size}`, attributes: { size, color }, price: sgd(price), package: pkg(c.pkg[0], c.pkg[1], c.pkg[2], c.pkg[3]), stock: [],
      }))),
    };
  });
}

export function shoeListings(r: Rand, prefix: string, n: number): Listing[] {
  return r.picks(SHOES, n, n).map((s, i) => {
    const pc = code(prefix, i + 1), color = r.pick(COLORS.slice(0, 5)), price = r.price(s.price[0], s.price[1]);
    const sizes = Array.from({ length: s.eu[1] - s.eu[0] + 1 }, (_, k) => s.eu[0] + k);
    return {
      product_code: pc, title: `${GENDER[s.gender]} ${s.title}`, brand: r.pick(APPAREL_BRANDS), category: 'apparel.shoes', sale_unit: 'piece',
      specs: { gender: s.gender, season: s.season, material: s.material },
      variants: sizes.map(eu => ({ sku: `${pc}-${eu}`, attributes: { size_eu: eu, color }, price: sgd(price), package: pkg(s.w, 330, 220, 130), stock: [] })),
    };
  });
}
