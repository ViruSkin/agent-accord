// Описание мира: магазины с каталогами и точками, перевозчики, покупатели. Чистые данные (JSON),
// одинаковые при одном и том же seed. Поднимает мир — world.ts.
import type { Rand } from './random.ts';
import { makeRand } from './random.ts';
import { SINGAPORE, DISTRICTS, addressIn, personName, phoneSG, uen, type District } from './singapore.ts';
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
  organization_claims: { legal_name: string; registration_number: string; address: string };
  disclose: string[];
  address_required: string[];
  card: { code: string; name: string; services: ('standard' | 'express')[]; storage: ('ambient' | 'cold' | 'frozen')[]; zone: { center: Geo; radius_m: number };
    base_price: { amount: number; currency: 'SGD' }; per_km: { amount: number; currency: 'SGD' }; per_kg: { amount: number; currency: 'SGD' };
    speed_kmh: number; max_weight_g: number; max_side_mm: number; fragile: boolean };
}
export interface BuyerSpec { id: string; name: string; birth_date: string; district: string; zone: Geo;
  address: { street: string; house: string; flat: string; postal_code: string; recipient: string; phone: string }; funds: number }
export interface WorldSpec { seed: number; today: string; currency: 'SGD'; city: { name: string; center: Geo }; shops: ShopSpec[]; carriers: CarrierSpec[]; buyers: BuyerSpec[] }

const HOURS = ['Mo-Su 08:00-22:00', 'Mo-Su 10:00-22:00', 'Mo-Fr 09:00-19:00; Sa-Su 10:00-18:00', 'Mo-Su 00:00-24:00'];
const byName = (n: string) => DISTRICTS.find(d => d.name === n)!;

/** Точки магазина: магазины в указанных районах, склад — в промышленной зоне. */
function locations(r: Rand, districts: string[], warehouse: boolean): Location[] {
  const L: Location[] = districts.map((dn, i) => {
    const a = addressIn(r, byName(dn));
    return { code: `st-${i + 1}`, name: `${dn} outlet`, kind: 'store' as const, address: a.line, geo: a.geo, hours: r.pick(HOURS) };
  });
  if (warehouse) {
    const a = addressIn(r, byName(r.pick(['Pioneer', 'Paya Lebar', 'Woodlands'])));
    L.push({ code: 'wh-1', name: 'Warehouse', kind: 'warehouse', address: a.line, geo: a.geo, hours: 'Mo-Fr 08:00-18:00' });
  }
  return L;
}

/** Остатки: по каждой точке — от нуля до запаса; весовые — в граммах. */
function stock(r: Rand, listings: Listing[], locs: Location[]) {
  for (const l of listings) for (const v of l.variants)
    v.stock = locs.map(loc => ({ location: loc.code, quantity: l.sale_unit === 'weight' ? r.int(5, 200) * 1000 : r.chance(0.15) ? 0 : r.int(1, loc.kind === 'warehouse' ? 200 : 30) }));
}

interface ShopDef { kind: ShopKind; names: string[]; desc: string; make: (r: Rand, p: string, today: Date) => Listing[]; districts: string[][]; wh: boolean; schemas: ('goods' | 'food')[] }
const SHOPS: ShopDef[] = [
  { kind: 'grocery', names: ['Daily Fresh Mart', 'Neighbourhood Grocer', 'Basket & Co.'], desc: 'Your neighbourhood supermarket: dairy, bakery, fresh produce, meat and seafood, frozen food and pantry staples.',
    make: (r, p, t) => foodListings(r, p, 22, t), districts: [['Toa Payoh', 'Tampines', 'Jurong East'], ['Ang Mo Kio', 'Bedok', 'Clementi']], wh: false, schemas: ['goods', 'food'] },
  { kind: 'farm', names: ['Kampong Farm Store', 'Green Acre Produce'], desc: 'Fresh produce, eggs and dairy from regional farms.',
    make: (r, p, t) => foodListings(r, p, 9, t, ['food.dairy', 'food.meat', 'food.produce', 'food.eggs']), districts: [['Bukit Timah'], ['Serangoon']], wh: false, schemas: ['goods', 'food'] },
  { kind: 'apparel', names: ['Urban Thread', 'Monsoon Wear'], desc: 'Everyday clothing for the tropics: tees, shirts, dresses, jeans and rain jackets.',
    make: (r, p) => apparelListings(r, p, 9), districts: [['Orchard', 'Bugis']], wh: true, schemas: ['goods'] },
  { kind: 'shoes', names: ['Stride Shoes', 'Sole Street'], desc: 'Sneakers, loafers, sandals and heels in all sizes.',
    make: (r, p) => shoeListings(r, p, 5), districts: [['Orchard']], wh: true, schemas: ['goods'] },
  { kind: 'electronics', names: ['Circuit Lane Electronics', 'Byte Avenue'], desc: 'Laptops, smartphones, TVs and audio. Local warranty on every item.',
    make: (r, p) => gadgetListings(r, p, 16), districts: [['Bugis'], ['Jurong East']], wh: true, schemas: ['goods'] },
  { kind: 'appliances', names: ['HomeTech Appliances', 'Kitchen & Home Electric'], desc: 'Refrigerators, washers, kitchen appliances, air purifiers and fans.',
    make: (r, p) => applianceListings(r, p, 12), districts: [['Paya Lebar']], wh: true, schemas: ['goods'] },
  { kind: 'furniture', names: ['Teak & Rattan Living', 'Nest Furniture'], desc: 'Furniture, bedding and lighting. Delivered to your door.',
    make: (r, p) => furnitureListings(r, p, 11), districts: [['Queenstown']], wh: true, schemas: ['goods'] },
  { kind: 'hardware', names: ['Fix-It Hardware', 'The Tool Shed'], desc: 'Paint, lighting, screws by weight, garden hoses and power tools.',
    make: (r, p) => hardwareListings(r, p), districts: [['Geylang', 'Woodlands']], wh: true, schemas: ['goods'] },
];

function carriers(r: Rand, center: Geo): CarrierSpec[] {
  const money = (a: number) => ({ amount: a, currency: 'SGD' as const });
  const base = (id: string, legal: string, card: Omit<CarrierSpec['card'], 'zone'> & { radius_m: number; zone_center?: Geo }): CarrierSpec => {
    const { radius_m, zone_center, ...c } = card;
    const a = addressIn(r, byName(r.pick(['Pioneer', 'Paya Lebar', 'Woodlands'])));
    return { id, organization_claims: { legal_name: legal, registration_number: uen(r), address: a.line }, disclose: ['organization', 'legal_name'],
      address_required: ['street', 'house', 'postal_code', 'recipient', 'phone'], card: { ...c, zone: { center: zone_center ?? center, radius_m } } };
  };
  return [
    base('walker', `${r.pick(['Footstep', 'Nearby'])} Couriers Pte. Ltd.`, { code: 'walk', name: 'On-foot couriers: central, fast, light', services: ['standard', 'express'], storage: ['ambient'], radius_m: 6_000,
      zone_center: byName('Toa Payoh').geo, base_price: money(390), per_km: money(80), per_kg: money(50), speed_kmh: 5, max_weight_g: 8_000, max_side_mm: 500, fragile: true }),
    base('cold', `${r.pick(['ColdLink', 'Polar Express'])} Logistics Pte. Ltd.`, { code: 'cold', name: 'Grocery delivery: chilled & frozen', services: ['standard', 'express'], storage: ['ambient', 'cold', 'frozen'], radius_m: 25_000,
      base_price: money(690), per_km: money(50), per_kg: money(30), speed_kmh: 25, max_weight_g: 25_000, max_side_mm: 800, fragile: true }),
    base('parcel', `${r.pick(['Parcel Point', 'Island Post'])} Pte. Ltd.`, { code: 'parcel', name: 'Island-wide parcel delivery', services: ['standard'], storage: ['ambient'], radius_m: 30_000,
      base_price: money(490), per_km: money(30), per_kg: money(25), speed_kmh: 15, max_weight_g: 30_000, max_side_mm: 1_200, fragile: true }),
    base('freight', `${r.pick(['Heavy Haul', 'Big Box Movers'])} Pte. Ltd.`, { code: 'freight', name: 'Bulky delivery: furniture & large appliances', services: ['standard'], storage: ['ambient'], radius_m: 35_000,
      base_price: money(4_900), per_km: money(150), per_kg: money(5), speed_kmh: 30, max_weight_g: 500_000, max_side_mm: 2_600, fragile: true }),
  ];
}

export function generateWorld(opts: { seed?: number; today?: Date } = {}): WorldSpec {
  const seed = opts.seed ?? 42, r = makeRand(seed), today = opts.today ?? new Date();
  const center = SINGAPORE.center;
  const shops: ShopSpec[] = SHOPS.map((s, i) => {
    const name = r.pick(s.names);
    const listings = s.make(r, `s${i + 1}`, today);
    const locs = locations(r, r.pick(s.districts), s.wh);
    stock(r, listings, locs);
    const hq = addressIn(r, byName(r.pick(DISTRICTS.filter(d => !d.hdb)).name));
    return {
      id: s.kind, kind: s.kind,
      organization_claims: { legal_name: `${name} Pte. Ltd.`, registration_number: uen(r), address: hq.line },
      disclose: ['organization', 'legal_name'],
      shop: { name, description: s.desc, contacts: { phone: phoneSG(r), email: `hello@${name.toLowerCase().replace(/[^a-z]+/g, '')}.example` }, delivery: { own: false, partners: [] } },
      locations: locs, listings, schemas: s.schemas,
    };
  });
  const homes = DISTRICTS.filter(d => d.hdb);
  const used = new Set<string>();
  const uniqueName = () => { for (;;) { const n = personName(r); if (!used.has(n)) { used.add(n); return n; } } };
  const buyers: BuyerSpec[] = Array.from({ length: 10 }, (_, i) => {
    const name = uniqueName(), d: District = i < 6 ? r.pick(homes.filter(x => ['Toa Payoh', 'Bishan', 'Ang Mo Kio', 'Serangoon'].includes(x.name))) : r.pick(homes);
    const a = addressIn(r, d);
    return { id: `buyer${i + 1}`, name, birth_date: r.f.date.birthdate({ min: 18, max: 75, mode: 'age' }).toISOString().slice(0, 10), district: d.name, zone: a.geo,
      address: { street: a.street, house: a.house, flat: a.flat, postal_code: a.postal_code, recipient: name, phone: phoneSG(r) },
      funds: r.int(20, 80) * 100_00 };   // 2 000 – 8 000 SGD
  });
  return { seed, today: today.toISOString().slice(0, 10), currency: SINGAPORE.currency, city: { name: SINGAPORE.name, center }, shops, carriers: carriers(r, center), buyers };
}
