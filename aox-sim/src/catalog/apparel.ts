// Одежда и обувь: варианты — размер × цвет, размерные сетки INT ↔ RU, у обуви — EU.
import type { Rand } from '../random.ts';
import { code, pkg, rub, type Listing } from './types.ts';

const RU: Record<string, number> = { XS: 42, S: 44, M: 46, L: 48, XL: 50, XXL: 52, '3XL': 54 };
const COLORS = ['чёрный', 'белый', 'серый', 'тёмно-синий', 'бежевый', 'оливковый', 'бордовый', 'голубой'];
interface Cloth { title: string; cat: string; gender: string[]; season: string; material: string[]; pkg: [number, number, number, number]; price: [number, number]; sizes: string[] }
const CLOTHES: Cloth[] = [
  { title: 'Футболка базовая', cat: 'apparel.tshirts', gender: ['men', 'women', 'unisex'], season: 'summer', material: ['хлопок 100%', 'хлопок 95%, эластан 5%'], pkg: [220, 300, 250, 30], price: [599, 1499], sizes: ['XS', 'S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Худи оверсайз', cat: 'apparel.hoodies', gender: ['unisex'], season: 'demi', material: ['хлопок 80%, полиэстер 20%'], pkg: [650, 350, 300, 70], price: [2499, 4999], sizes: ['S', 'M', 'L', 'XL'] },
  { title: 'Джинсы прямые', cat: 'apparel.jeans', gender: ['men', 'women'], season: 'all', material: ['хлопок 98%, эластан 2%'], pkg: [750, 350, 300, 50], price: [2999, 5999], sizes: ['S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Куртка демисезонная', cat: 'apparel.outerwear', gender: ['men', 'women'], season: 'demi', material: ['полиэстер 100%'], pkg: [1100, 450, 350, 80], price: [4999, 9999], sizes: ['S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Пуховик удлинённый', cat: 'apparel.outerwear', gender: ['women', 'men'], season: 'winter', material: ['полиамид 100%, утеплитель пух 90%'], pkg: [1600, 500, 400, 150], price: [9999, 19999], sizes: ['XS', 'S', 'M', 'L', 'XL'] },
  { title: 'Свитер крупной вязки', cat: 'apparel.knitwear', gender: ['women', 'men'], season: 'winter', material: ['шерсть 50%, акрил 50%'], pkg: [600, 350, 300, 60], price: [2999, 5999], sizes: ['S', 'M', 'L', 'XL'] },
  { title: 'Платье миди', cat: 'apparel.dresses', gender: ['women'], season: 'summer', material: ['вискоза 100%'], pkg: [350, 350, 250, 30], price: [2999, 6999], sizes: ['XS', 'S', 'M', 'L'] },
  { title: 'Рубашка оксфорд', cat: 'apparel.shirts', gender: ['men'], season: 'all', material: ['хлопок 100%'], pkg: [330, 350, 250, 40], price: [1999, 3999], sizes: ['S', 'M', 'L', 'XL', 'XXL'] },
  { title: 'Брюки чинос', cat: 'apparel.trousers', gender: ['men', 'women'], season: 'all', material: ['хлопок 97%, эластан 3%'], pkg: [500, 350, 300, 40], price: [2499, 4999], sizes: ['S', 'M', 'L', 'XL'] },
];
interface Shoe { title: string; gender: string; season: string; material: string; price: [number, number]; eu: [number, number] }
const SHOES: Shoe[] = [
  { title: 'Кроссовки беговые', gender: 'unisex', season: 'all', material: 'текстиль, ЭВА', price: [3999, 8999], eu: [36, 45] },
  { title: 'Кеды низкие', gender: 'unisex', season: 'summer', material: 'хлопок, резина', price: [1999, 3999], eu: [35, 45] },
  { title: 'Ботинки зимние', gender: 'men', season: 'winter', material: 'натуральная кожа, мех', price: [6999, 12999], eu: [39, 46] },
  { title: 'Сапоги на каблуке', gender: 'women', season: 'demi', material: 'натуральная кожа', price: [6999, 14999], eu: [35, 41] },
  { title: 'Туфли лодочки', gender: 'women', season: 'all', material: 'искусственная кожа', price: [2999, 5999], eu: [35, 41] },
];
export const APPAREL_BRANDS = ['Северный ветер', 'Простая форма', 'Ткань и нить', 'Город', 'Линия', 'Сезоны'];

export function apparelListings(r: Rand, prefix: string, n: number): Listing[] {
  return r.picks(CLOTHES, n, n).map((c, i) => {
    const pc = code(prefix, i + 1), colors = r.picks(COLORS, 2, 3), sizes = r.picks(c.sizes, 3, c.sizes.length).sort((a, b) => RU[a]! - RU[b]!);
    const base = r.price(c.price[0], c.price[1]), gender = r.pick(c.gender);
    return {
      product_code: pc, title: `${c.title}, ${({ men: 'мужская', women: 'женская', unisex: 'унисекс', kids: 'детская' } as Record<string, string>)[gender]}`, brand: r.pick(APPAREL_BRANDS),
      category: c.cat, sale_unit: 'piece',
      specs: { gender, season: c.season, material: r.pick(c.material) },
      variants: colors.flatMap((color, ci) => sizes.map(size => ({
        sku: `${pc}-${ci + 1}-${size}`, attributes: { size, size_ru: RU[size]!, color },
        price: rub(base), package: pkg(c.pkg[0], c.pkg[1], c.pkg[2], c.pkg[3]), stock: [],
      }))),
    };
  });
}

export function shoeListings(r: Rand, prefix: string, n: number): Listing[] {
  return r.picks(SHOES, n, n).map((s, i) => {
    const pc = code(prefix, i + 1), color = r.pick(COLORS.slice(0, 5)), base = r.price(s.price[0], s.price[1]);
    const sizes = Array.from({ length: s.eu[1] - s.eu[0] + 1 }, (_, k) => s.eu[0] + k);
    return {
      product_code: pc, title: s.title, brand: r.pick(APPAREL_BRANDS), category: 'apparel.shoes', sale_unit: 'piece',
      specs: { gender: s.gender, season: s.season, material: s.material },
      variants: sizes.map(eu => ({ sku: `${pc}-${eu}`, attributes: { size_eu: eu, color }, price: rub(base),
        package: pkg(s.season === 'winter' ? 1800 : 1100, 330, 220, 130), stock: [] })),
    };
  });
}
