// Nike: trainers and clothing. Variants are size × colour; shoes use EU sizes, clothing uses international sizes.
import type { Rand } from '../random.ts';
import { code, pkg, thb, type Listing } from './types.ts';

interface Shoe { title: string; gender: 'men' | 'women' | 'unisex'; price: number; eu: [number, number]; colors: string[]; material: string; w: number }
const SHOES: Shoe[] = [
  { title: "Nike Air Force 1 '07", gender: 'men', price: 3700, eu: [39, 46], colors: ['white', 'black'], material: 'leather upper, rubber sole', w: 1300 },
  { title: 'Nike Air Max 90', gender: 'men', price: 4800, eu: [39, 46], colors: ['white/grey', 'black'], material: 'leather and mesh upper, Air cushioning', w: 1250 },
  { title: 'Nike Pegasus 41', gender: 'men', price: 4700, eu: [39, 46], colors: ['black/white', 'blue'], material: 'engineered mesh, ReactX foam', w: 1050 },
  { title: 'Nike Pegasus 41', gender: 'women', price: 4700, eu: [36, 41], colors: ['white/pink', 'black'], material: 'engineered mesh, ReactX foam', w: 900 },
  { title: 'Nike Revolution 7', gender: 'men', price: 2300, eu: [39, 46], colors: ['black', 'grey'], material: 'mesh upper, foam sole', w: 950 },
  { title: 'Nike Dunk Low Retro', gender: 'men', price: 3700, eu: [39, 46], colors: ['white/black', 'grey fog'], material: 'leather upper, rubber sole', w: 1250 },
  { title: 'Nike Court Vision Low', gender: 'women', price: 2600, eu: [36, 41], colors: ['white'], material: 'synthetic leather, rubber sole', w: 950 },
  { title: 'Nike Victori One Slides', gender: 'unisex', price: 990, eu: [36, 46], colors: ['black', 'white'], material: 'foam strap and sole', w: 600 },
];
interface Cloth { title: string; cat: string; gender: 'men' | 'women' | 'unisex'; price: number; sizes: string[]; colors: string[]; material: string; season: string; pkg: [number, number, number, number] }
const CLOTHES: Cloth[] = [
  { title: 'Nike Dri-FIT Miler Running Top', cat: 'apparel.tshirts', gender: 'men', price: 1100, sizes: ['S', 'M', 'L', 'XL', 'XXL'], colors: ['black', 'white', 'navy'], material: '100% recycled polyester', season: 'summer', pkg: [200, 300, 250, 30] },
  { title: 'Nike Sportswear Club T-Shirt', cat: 'apparel.tshirts', gender: 'men', price: 900, sizes: ['S', 'M', 'L', 'XL', 'XXL'], colors: ['white', 'black', 'grey'], material: '100% cotton', season: 'summer', pkg: [220, 300, 250, 30] },
  { title: 'Nike Dri-FIT One Tank Top', cat: 'apparel.tshirts', gender: 'women', price: 900, sizes: ['XS', 'S', 'M', 'L', 'XL'], colors: ['black', 'pink'], material: 'polyester, elastane', season: 'summer', pkg: [150, 300, 250, 20] },
  { title: 'Nike Sportswear Club Fleece Hoodie', cat: 'apparel.hoodies', gender: 'unisex', price: 2100, sizes: ['S', 'M', 'L', 'XL'], colors: ['grey', 'black'], material: '80% cotton, 20% polyester', season: 'all', pkg: [650, 350, 300, 70] },
  { title: 'Nike Dri-FIT Challenger 7" Running Shorts', cat: 'apparel.shorts', gender: 'men', price: 1300, sizes: ['S', 'M', 'L', 'XL', 'XXL'], colors: ['black', 'navy'], material: '100% polyester', season: 'summer', pkg: [180, 300, 250, 30] },
  { title: 'Nike One High-Waisted Leggings', cat: 'apparel.sportswear', gender: 'women', price: 1600, sizes: ['XS', 'S', 'M', 'L', 'XL'], colors: ['black', 'olive'], material: '83% polyester, 17% elastane', season: 'all', pkg: [250, 300, 200, 30] },
  { title: 'Nike Windrunner Jacket', cat: 'apparel.outerwear', gender: 'men', price: 3300, sizes: ['S', 'M', 'L', 'XL', 'XXL'], colors: ['black', 'blue/white'], material: '100% nylon, water-repellent', season: 'all', pkg: [450, 350, 250, 50] },
];
const GENDER: Record<string, string> = { men: "Men's", women: "Women's", unisex: '' };
const named = (g: string, t: string) => (GENDER[g] ? GENDER[g] + ' ' : '') + t;

export function nikeListings(r: Rand, prefix: string): Listing[] {
  const L: Listing[] = [];
  for (const s of SHOES) {
    const pc = code(prefix, L.length + 1), sizes = Array.from({ length: s.eu[1] - s.eu[0] + 1 }, (_, k) => s.eu[0] + k);
    L.push({ product_code: pc, title: named(s.gender, s.title), brand: 'Nike', category: 'apparel.shoes', sale_unit: 'piece',
      specs: { gender: s.gender, season: 'all', material: s.material },
      variants: s.colors.flatMap((color, ci) => sizes.map(eu => ({ sku: pc + '-' + (ci + 1) + '-' + eu, attributes: { size_eu: eu, color }, price: thb(s.price),
        package: pkg(s.w, 340, 230, 130), stock: [] }))) });
  }
  for (const c of CLOTHES) {
    const pc = code(prefix, L.length + 1);
    L.push({ product_code: pc, title: named(c.gender, c.title), brand: 'Nike', category: c.cat, sale_unit: 'piece',
      specs: { gender: c.gender, season: c.season, material: c.material },
      variants: c.colors.flatMap((color, ci) => c.sizes.map(size => ({ sku: pc + '-' + (ci + 1) + '-' + size, attributes: { size, color }, price: thb(c.price),
        package: pkg(c.pkg[0], c.pkg[1], c.pkg[2], c.pkg[3]), stock: [] }))) });
  }
  void r;
  return L;
}
