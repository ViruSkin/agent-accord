// Описание мира: магазины с каталогами и точками, перевозчики, покупатели. Чистые данные (JSON),
// одинаковые при одном и том же seed. Поднимает мир — world.ts.
import type { Rand } from './random.ts';
import { makeRand, offset } from './random.ts';
import type { Listing } from './catalog/types.ts';
import { foodListings } from './catalog/food.ts';
import { apparelListings, shoeListings } from './catalog/apparel.ts';
import { gadgetListings, applianceListings } from './catalog/electronics.ts';
import { furnitureListings, hardwareListings } from './catalog/home.ts';

export type Geo = { lat_e6: number; lon_e6: number };
export interface Location { code: string; name: string; kind: 'store' | 'warehouse' | 'pickup'; address: string; geo: Geo; hours: string }
export type ShopKind = 'grocery' | 'farm' | 'apparel' | 'shoes' | 'electronics' | 'appliances' | 'furniture' | 'hardware';
export interface ShopSpec {
  id: string; kind: ShopKind;
  organization_claims: { legal_name: string; registration_number: string; address: string };
  disclose: string[];
  shop: { name: string; description: string; contacts: { phone: string; email: string }; delivery: { own: boolean; partners: string[] } };
  locations: Location[];
  listings: Listing[];
  /** Под какие схемы публикуется каталог: общая goods и (для продуктов) food. */
  schemas: ('goods' | 'food')[];
}
export interface CarrierSpec {
  id: string;
  organization_claims: { legal_name: string; registration_number: string };
  disclose: string[];
  address_required: string[];
  card: { code: string; name: string; services: ('standard' | 'express')[]; storage: ('ambient' | 'cold' | 'frozen')[]; zone: { center: Geo; radius_m: number };
    base_price: { amount: number; currency: 'RUB' }; per_km: { amount: number; currency: 'RUB' }; per_kg: { amount: number; currency: 'RUB' };
    speed_kmh: number; max_weight_g: number; max_side_mm: number; fragile: boolean };
}
export interface BuyerSpec { id: string; name: string; birth_date: string; zone: Geo; address: { street: string; house: string; flat: string; recipient: string; phone: string }; funds: number }
export interface WorldSpec { seed: number; today: string; city: { name: string; center: Geo }; shops: ShopSpec[]; carriers: CarrierSpec[]; buyers: BuyerSpec[] }

const HOURS = ['Mo-Su 08:00-22:00', 'Mo-Su 09:00-21:00', 'Mo-Fr 10:00-20:00; Sa-Su 10:00-18:00', 'Mo-Su 00:00-24:00'];
const regNum = (r: Rand) => String(r.int(1_000_000, 9_999_999)) + String(r.int(100_000, 999_999));

function locations(r: Rand, center: Geo, n: number, maxM: number, withWarehouse: boolean): Location[] {
  const L: Location[] = [];
  for (let i = 0; i < n; i++) {
    const wh = withWarehouse && i === n - 1;
    L.push({ code: wh ? 'wh-1' : `st-${i + 1}`, name: wh ? 'Склад' : `Магазин на ${r.f.location.street()}`, kind: wh ? 'warehouse' : 'store',
      address: `${r.f.location.street()}, ${r.f.location.buildingNumber()}`, geo: offset(center, r.int(500, maxM), r.int(0, 359)), hours: wh ? 'Mo-Fr 08:00-18:00' : r.pick(HOURS) });
  }
  return L;
}

/** Остатки: по каждой точке — от нуля до запаса; весовые — в граммах. */
function stock(r: Rand, listings: Listing[], locs: Location[]) {
  for (const l of listings) for (const v of l.variants)
    v.stock = locs.map(loc => ({ location: loc.code, quantity: l.sale_unit === 'weight' ? r.int(5, 200) * 1000 : r.chance(0.15) ? 0 : r.int(1, loc.kind === 'warehouse' ? 200 : 30) }));
}

const SHOPS: { kind: ShopKind; name: (r: Rand) => string; desc: string; make: (r: Rand, p: string, today: Date) => Listing[]; locs: number; wh: boolean; schemas: ('goods' | 'food')[] }[] = [
  { kind: 'grocery', name: r => `Продукты «${r.pick(['У дома', 'Каждый день', 'Свежесть', 'Корзинка'])}»`, desc: 'Продукты у дома: молочное, хлеб, овощи и фрукты, мясо, заморозка, бакалея.',
    make: (r, p, t) => foodListings(r, p, 22, t), locs: 3, wh: false, schemas: ['goods', 'food'] },
  { kind: 'farm', name: r => `Фермерская лавка «${r.pick(['Луговое', 'Подворье', 'Своё хозяйство'])}»`, desc: 'Фермерские продукты: молочное, мясо, овощи.',
    make: (r, p, t) => foodListings(r, p, 10, t, ['food.dairy', 'food.meat', 'food.produce', 'food.eggs']), locs: 1, wh: false, schemas: ['goods', 'food'] },
  { kind: 'apparel', name: r => `Одежда «${r.pick(['Город', 'Линия', 'Ткань и нить'])}»`, desc: 'Одежда на каждый день: футболки, джинсы, куртки, свитеры.',
    make: (r, p) => apparelListings(r, p, 9), locs: 2, wh: true, schemas: ['goods'] },
  { kind: 'shoes', name: r => `Обувь «${r.pick(['Шаг', 'Подошва', 'Тропа'])}»`, desc: 'Кроссовки, ботинки, туфли — все размеры.',
    make: (r, p) => shoeListings(r, p, 5), locs: 1, wh: true, schemas: ['goods'] },
  { kind: 'electronics', name: r => `Электроника «${r.pick(['Квант', 'Сигнал', 'Чип'])}»`, desc: 'Ноутбуки, смартфоны, телевизоры, аудио. Официальная гарантия.',
    make: (r, p) => gadgetListings(r, p, 16), locs: 1, wh: true, schemas: ['goods'] },
  { kind: 'appliances', name: r => `Бытовая техника «${r.pick(['Дом-техника', 'Мир техники'])}»`, desc: 'Холодильники, стиральные машины, кухонная и мелкая техника.',
    make: (r, p) => applianceListings(r, p, 12), locs: 1, wh: true, schemas: ['goods'] },
  { kind: 'furniture', name: r => `Мебель «${r.pick(['Сосновый бор', 'Уют', 'Комната'])}»`, desc: 'Мебель, текстиль, свет. Доставка до двери.',
    make: (r, p) => furnitureListings(r, p, 11), locs: 1, wh: true, schemas: ['goods'] },
  { kind: 'hardware', name: r => `Хозтовары «${r.pick(['Мастерская', 'Всё для дома'])}»`, desc: 'Краски, свет, крепёж на развес, шланги, инструмент.',
    make: (r, p) => hardwareListings(r, p), locs: 2, wh: true, schemas: ['goods'] },
];

function carriers(r: Rand, center: Geo): CarrierSpec[] {
  const money = (a: number) => ({ amount: a, currency: 'RUB' as const });
  const base = (id: string, legal: string, card: Omit<CarrierSpec['card'], 'zone'> & { radius_m: number }): CarrierSpec => {
    const { radius_m, ...c } = card;
    return { id, organization_claims: { legal_name: legal, registration_number: regNum(r) }, disclose: ['organization', 'legal_name'],
      address_required: ['street', 'house', 'recipient', 'phone'], card: { ...c, zone: { center, radius_m } } };
  };
  return [
    base('walker', `ООО «${r.pick(['Шагом', 'Рядом'])}»`, { code: 'walk', name: 'Пешие курьеры: рядом и быстро', services: ['standard', 'express'], storage: ['ambient'], radius_m: 6_000,
      base_price: money(9_900), per_km: money(3_000), per_kg: money(1_500), speed_kmh: 5, max_weight_g: 8_000, max_side_mm: 500, fragile: true }),
    base('cold', `ООО «${r.pick(['Холодок', 'Полярная доставка'])}»`, { code: 'cold', name: 'Доставка продуктов: холод и заморозка', services: ['standard', 'express'], storage: ['ambient', 'cold', 'frozen'], radius_m: 25_000,
      base_price: money(24_900), per_km: money(2_000), per_kg: money(1_000), speed_kmh: 25, max_weight_g: 25_000, max_side_mm: 800, fragile: true }),
    base('parcel', `ООО «${r.pick(['Посылка', 'Почтовый двор'])}»`, { code: 'parcel', name: 'Посылки по городу и области', services: ['standard'], storage: ['ambient'], radius_m: 60_000,
      base_price: money(19_000), per_km: money(1_200), per_kg: money(800), speed_kmh: 15, max_weight_g: 30_000, max_side_mm: 1_200, fragile: true }),
    base('freight', `ООО «${r.pick(['Грузовой', 'Тяжеловес'])}»`, { code: 'freight', name: 'Грузоперевозки: мебель и крупная техника', services: ['standard'], storage: ['ambient'], radius_m: 80_000,
      base_price: money(99_000), per_km: money(4_000), per_kg: money(200), speed_kmh: 30, max_weight_g: 500_000, max_side_mm: 2_600, fragile: true }),
  ];
}

export function generateWorld(opts: { seed?: number; today?: Date } = {}): WorldSpec {
  const seed = opts.seed ?? 42, r = makeRand(seed), today = opts.today ?? new Date();
  const center = { lat_e6: 55_751_000, lon_e6: 37_618_000 };
  const city = { name: 'Примерск', center };   // вымышленный город: настоящие названия путали бы с координатами
  const shops: ShopSpec[] = SHOPS.map((s, i) => {
    const listings = s.make(r, `s${i + 1}`, today);
    const locs = locations(r, center, s.locs, s.kind === 'farm' ? 15_000 : 9_000, s.wh);
    stock(r, listings, locs);
    const legal = r.f.company.name();
    return {
      id: s.kind, kind: s.kind,
      organization_claims: { legal_name: legal, registration_number: regNum(r), address: `г. ${city.name}, ${r.f.location.street()}, ${r.f.location.buildingNumber()}` },
      disclose: ['organization', 'legal_name'],
      shop: { name: s.name(r), description: s.desc, contacts: { phone: r.f.phone.number(), email: r.f.internet.email().toLowerCase() }, delivery: { own: false, partners: [] } },
      locations: locs, listings, schemas: s.schemas,
    };
  });
  const buyers: BuyerSpec[] = Array.from({ length: 10 }, (_, i) => {
    const sex = r.pick(['male', 'female'] as const), name = r.f.person.fullName({ sex });
    return { id: `buyer${i + 1}`, name, birth_date: r.f.date.birthdate({ min: 18, max: 75, mode: 'age' }).toISOString().slice(0, 10),
      zone: offset(center, r.int(300, i < 6 ? 5_000 : 20_000), r.int(0, 359)),
      address: { street: r.f.location.street(), house: r.f.location.buildingNumber(), flat: String(r.int(1, 300)), recipient: name, phone: r.f.phone.number() },
      funds: r.int(30, 300) * 1_000_00 };
  });
  return { seed, today: today.toISOString().slice(0, 10), city, shops, carriers: carriers(r, center), buyers };
}
