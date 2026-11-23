// Дом: мебель (крупная, в разобранном виде — плоские коробки), текстиль, свет; хозтовары: краски, лампы, крепёж на развес.
import type { Rand } from '../random.ts';
import { code, pkg, rub, type Listing } from './types.ts';

export const HOME_BRANDS = ['Дом и сад', 'Уют', 'Мастерская', 'Сосновый бор', 'Кистень', 'Светоряд'];
interface Furn { title: string; cat: string; material: string[]; assembly: boolean; pkg: [number, number, number, number]; price: [number, number]; colors: string[]; fragile?: boolean }
const FURNITURE: Furn[] = [
  { title: 'Диван-кровать трёхместный', cat: 'home.furniture', material: ['велюр', 'рогожка', 'экокожа'], assembly: false, pkg: [78_000, 2200, 950, 900], price: [29_990, 79_990], colors: ['серый', 'бежевый', 'зелёный'] },
  { title: 'Кресло мягкое', cat: 'home.furniture', material: ['велюр', 'букле'], assembly: false, pkg: [24_000, 900, 850, 850], price: [12_990, 29_990], colors: ['серый', 'горчичный'] },
  { title: 'Стол обеденный', cat: 'home.furniture', material: ['массив сосны', 'ЛДСП'], assembly: true, pkg: [28_000, 1250, 800, 120], price: [9_990, 29_990], colors: ['дуб', 'белый'] },
  { title: 'Стул деревянный', cat: 'home.furniture', material: ['массив берёзы'], assembly: true, pkg: [6_500, 900, 500, 450], price: [2_990, 6_990], colors: ['натуральный', 'чёрный'] },
  { title: 'Шкаф двухстворчатый', cat: 'home.furniture', material: ['ЛДСП'], assembly: true, pkg: [86_000, 2000, 600, 450], price: [14_990, 39_990], colors: ['белый', 'венге'] },
  { title: 'Стеллаж', cat: 'home.furniture', material: ['ЛДСП', 'металл'], assembly: true, pkg: [14_000, 1800, 400, 100], price: [3_990, 9_990], colors: ['белый', 'чёрный'] },
  { title: 'Кровать двуспальная', cat: 'home.furniture', material: ['массив сосны'], assembly: true, pkg: [46_000, 2050, 1650, 150], price: [19_990, 49_990], colors: ['натуральный', 'белый'] },
  { title: 'Плед флисовый', cat: 'home.textile', material: ['флис'], assembly: false, pkg: [900, 400, 300, 100], price: [990, 2_490], colors: ['серый', 'синий', 'бежевый'] },
  { title: 'Подушка 50×70', cat: 'home.textile', material: ['микрофибра'], assembly: false, pkg: [800, 700, 500, 150], price: [790, 1_990], colors: ['белый'] },
  { title: 'Лампа настольная', cat: 'home.lighting', material: ['металл'], assembly: false, pkg: [1_500, 400, 200, 200], price: [1_490, 4_990], colors: ['чёрный', 'белый'], fragile: true },
  { title: 'Зеркало настенное', cat: 'home.decor', material: ['стекло, МДФ'], assembly: false, pkg: [9_000, 1100, 600, 80], price: [3_990, 9_990], colors: ['белый', 'чёрный'], fragile: true },
];

export function furnitureListings(r: Rand, prefix: string, n: number): Listing[] {
  return Array.from({ length: n }, (_, i) => {
    const f = FURNITURE[i % FURNITURE.length]!, pc = code(prefix, i + 1), base = r.price(f.price[0], f.price[1]);
    return { product_code: pc, title: f.title, brand: r.pick(HOME_BRANDS), category: f.cat, sale_unit: 'piece',
      specs: (f.cat === 'home.furniture' ? { material: r.pick(f.material), assembly_required: f.assembly } : {}) as Listing['specs'],
      variants: f.colors.map((color, j) => ({ sku: `${pc}-${j + 1}`, attributes: { color }, price: rub(base),
        package: pkg(f.pkg[0], f.pkg[1], f.pkg[2], f.pkg[3], f.fragile ? { fragile: true } : {}), stock: [] })) };
  });
}

/** Хозтовары: краски (объём × цвет), лампы (цветовая температура), крепёж на развес, шланги (длина), инструмент. */
export function hardwareListings(r: Rand, prefix: string): Listing[] {
  const paintColors = ['белый', 'слоновая кость', 'серый', 'мятный'];
  const L: Listing[] = [];
  let k = 0;
  const pc = () => code(prefix, ++k);
  for (const [title, finish] of [['Краска интерьерная', 'matte'], ['Эмаль универсальная', 'gloss'], ['Краска для кухни и ванной', 'satin']] as const) {
    const p = pc(), b1 = r.price(390, 790), b2 = r.price(990, 1990);
    L.push({ product_code: p, title, brand: r.pick(HOME_BRANDS), category: 'paint.interior', sale_unit: 'packed', measure: { unit: 'ml' }, specs: { finish },
      variants: r.picks(paintColors, 2, 3).flatMap((color, ci) => [[900, b1, [1200, 110, 110, 120]], [2500, b2, [3300, 160, 160, 190]]].map(([v, price, box]) => ({
        sku: `${p}-${ci + 1}-${v}`, attributes: { volume: v as number, color }, quantity: v as number, price: rub(price as number),
        package: pkg(...(box as [number, number, number, number])), stock: [] }))) });
  }
  for (const [socket, power] of [['e27', 9], ['e14', 7], ['gu10', 5]] as const) {
    const p = pc(), price = r.price(99, 249);
    L.push({ product_code: p, title: `Лампа светодиодная ${socket.toUpperCase()}, ${power} Вт`, brand: 'Светоряд', category: 'lighting.bulbs', sale_unit: 'piece', specs: { socket, power_w: power },
      variants: [2700, 4000, 6500].map(t => ({ sku: `${p}-${t}`, attributes: { color_temp_k: t }, price: rub(price), package: pkg(60, 60, 60, 110, { fragile: true }), stock: [] })) });
  }
  for (const [title, coating] of [['Саморезы по дереву 4×40', 'цинк'], ['Саморезы по металлу 4,2×19', 'фосфат'], ['Гвозди строительные 3×70', 'без покрытия']] as const) {
    const p = pc();
    L.push({ product_code: p, title: `${title}, на развес`, category: 'fasteners.screws', sale_unit: 'weight', measure: { unit: 'g', tolerance_pct: 5 },
      variants: [{ sku: `${p}-1`, attributes: { coating }, price: rub(r.price(290, 590)), package: pkg(1000, 150, 100, 50), stock: [] }] });
  }
  { const p = pc();
    L.push({ product_code: p, title: 'Шланг садовый 1/2"', brand: 'Полив', category: 'garden.hoses', sale_unit: 'piece',
      variants: [[15, 2200, 350], [25, 3500, 400], [50, 6800, 450]].map(([m, w, s]) => ({ sku: `${p}-${m}`, attributes: { length: m! }, price: rub(r.price(m! * 50, m! * 80)), package: pkg(w!, s!, s!, 100), stock: [] })) }); }
  for (const [title, w] of [['Дрель-шуруповёрт аккумуляторная', 2400], ['Перфоратор', 4200], ['Лобзик электрический', 2600]] as const) {
    const p = pc();
    L.push({ product_code: p, title, brand: r.pick(HOME_BRANDS), category: 'tools.power', sale_unit: 'piece',
      variants: [{ sku: `${p}-1`, attributes: {}, price: rub(r.price(2990, 9990)), package: pkg(w, 400, 300, 120), stock: [] }] });
  }
  return L;
}
