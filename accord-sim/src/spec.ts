// World description: shops with catalogs and locations, carriers, buyers. Plain data (JSON),
// identical for the same seed. world.ts brings the world up.
// The city is Phuket. Shops and carriers are real chains (so the demo is recognisable);
// prices, stock, company details and people are fictional and are not these companies' data.
import type { Rand } from './random.ts';
import { makeRand, offset } from './random.ts';
import { PHUKET, AREAS, areaByName, addressIn, personName, phoneTH, regNo, type Area, type Geo } from './phuket.ts';
import type { Listing } from './catalog/types.ts';
import { foodListings } from './catalog/food.ts';
import { sportListings } from './catalog/apparel.ts';
import { itListings, applianceListings } from './catalog/electronics.ts';
import { homeListings } from './catalog/home.ts';

export type { Geo };
export interface Location { code: string; name: string; kind: 'store' | 'warehouse' | 'pickup'; address: string; geo: Geo; hours: string }
export type ShopKind = 'convenience' | 'hypermarket' | 'wholesale' | 'home' | 'sports' | 'electronics';
export interface ShopSpec {
  id: string; kind: ShopKind;
  organization_claims: { legal_name: string; registration_number: string; address: string };
  disclose: string[];
  shop: { name: string; description: string; contacts: { phone: string; email: string }; delivery: { own: boolean; partners: string[] } };
  locations: Location[];
  listings: Listing[];
  /** Schemas the catalog is published under: the general goods and (for groceries) food. */
  schemas: ('goods' | 'food')[];
}
type Money = { amount: number; currency: string };
export interface CarrierSpec {
  id: string;
  organization_claims: { legal_name: string; registration_number: string; address: string };
  disclose: string[];
  address_required: string[];
  card: { code: string; name: string; services: ('standard' | 'express')[]; storage: ('ambient' | 'cold' | 'frozen')[]; zone: { center: Geo; radius_m: number };
    base_price: Money; per_km: Money; per_kg: Money; speed_kmh: number; max_weight_g: number; max_side_mm: number; fragile: boolean };
}
export interface BuyerSpec { id: string; name: string; birth_date: string; district: string; zone: Geo;
  address: { street: string; house: string; flat: string; postal_code: string; recipient: string; phone: string }; address_line: string; funds: number }
export interface WorldSpec { seed: number; today: string; currency: string; city: { name: string; center: Geo }; shops: ShopSpec[]; carriers: CarrierSpec[]; buyers: BuyerSpec[];
  /** A person whose refrigerator and car order by themselves. */
  household: BuyerSpec }

/** Shop location: a building (shopping centre) or a house number on a real street of the area. */
interface Branch { name: string; area: string; road: string; building?: string; hours: string; kind?: Location['kind'] }
function branches(r: Rand, list: Branch[]): Location[] {
  return list.map((b, i) => {
    const a = areaByName(b.area);
    const head = b.building ? b.building + ', ' : r.int(1, 199) + '/' + r.int(1, 99) + ' ';
    return { code: (b.kind === 'warehouse' ? 'wh-' : 'st-') + (i + 1), name: b.name, kind: b.kind ?? 'store',
      address: head + b.road + ', ' + a.name + ', ' + a.district + ', Phuket ' + a.postal, geo: offset(a.geo, r.int(50, 600), r.int(0, 359)), hours: b.hours };
  });
}

/** Stock per location, from zero to the full reserve; goods sold by weight are in grams. */
function stock(r: Rand, listings: Listing[], locs: Location[]) {
  for (const l of listings) for (const v of l.variants)
    v.stock = locs.map(loc => ({ location: loc.code, quantity: l.sale_unit === 'weight' ? r.int(5, 200) * 1000 : r.chance(0.12) ? 0 : r.int(1, loc.kind === 'warehouse' ? 200 : 40) }));
}

interface ShopDef { id: string; kind: ShopKind; name: string; legal: string; desc: string; email: string; make: (r: Rand, today: Date) => Listing[]; branches: Branch[]; schemas: ('goods' | 'food')[] }
const H24 = 'Mo-Su 00:00-24:00', MALL = 'Mo-Su 10:30-21:30', STORE = 'Mo-Su 09:00-21:00';
const SHOPS: ShopDef[] = [
  { id: 'corner-24', kind: 'convenience', name: 'Corner 24', legal: 'Corner 24 Co., Ltd.', email: 'demo@corner24.example',
    desc: 'Convenience store around the corner: drinks, snacks, ready meals and daily essentials. Delivered within hours.',
    make: (r, t) => foodListings(r, '7e', t, { coke: [0], water: [0, 1], m150: [0], nescafe: [0], lactasoy: [0], meiji: [0], bulgaria: [0], lays: [0], snickers: [0], mama: [0], bread: [0], cpbasil: [0], cpwonton: [0], magnum: [0], eggs10: [0] }, 1, 4),
    branches: [{ name: 'Corner 24 Patong', area: 'Patong', road: 'Rat-U-Thit 200 Pee Road', hours: H24 }, { name: 'Corner 24 Kata', area: 'Kata', road: 'Kata Road', hours: H24 },
      { name: 'Corner 24 Chalong', area: 'Chalong', road: 'Chao Fah West Road', hours: H24 }, { name: 'Corner 24 Phuket Town', area: 'Phuket Town', road: 'Phang Nga Road', hours: H24 },
      { name: 'Corner 24 Kathu', area: 'Kathu', road: 'Vichitsongkram Road', hours: H24 }], schemas: ['goods', 'food'] },
  { id: 'coral-hyper', kind: 'hypermarket', name: 'Coral Hyper', legal: 'Coral Hyper Co., Ltd.', email: 'demo@coralhyper.example',
    desc: 'Hypermarket: fresh produce, meat and seafood, groceries, household goods and small appliances.',
    make: (r, t) => { const f = foodListings(r, 'bc', t, { coke: [0], water: [0, 1], lactasoy: [1], meiji: [0, 1], bulgaria: [0], lays: [0, 1], snickers: [0], mama: [1], bread: [0], eggs10: [0], rice5: [0], fishsauce: [0], soyoil: [0],
      pineapple: [0], mango: [0], banana: [0], limes: [0], morningglory: [0], porkbelly: [0], chicken: [0], shrimp: [0], salmon: [0] }, 0.95); return [...f, ...applianceListings('bc', ['ricecooker', 'kettle', 'fan', 'microwave'], f.length)]; },
    branches: [{ name: 'Coral Hyper Phuket', area: 'Wichit', road: 'Chalermprakiat Ror 9 Road', hours: 'Mo-Su 09:00-22:00' }, { name: 'Coral Hyper Patong', area: 'Patong', road: 'Rat-U-Thit 200 Pee Road', building: 'Patong Plaza', hours: 'Mo-Su 10:00-22:00' }], schemas: ['goods', 'food'] },
  { id: 'bulk-barn', kind: 'wholesale', name: 'Bulk Barn', legal: 'Bulk Barn Co., Ltd.', email: 'demo@bulkbarn.example',
    desc: 'Wholesale for restaurants, hotels and families: cases, trays and bulk packs at wholesale prices.',
    make: (r, t) => foodListings(r, 'mk', t, { coke24: [0], water12: [0], mama: [2], eggs30: [0], rice15: [0], palmoil: [0], fishsauce: [0], porkbelly: [0], chicken: [0], shrimp: [0], salmonkg: [0], wings: [0] }, 0.88),
    branches: [{ name: 'Bulk Barn Phuket', area: 'Wichit', road: 'Chao Fah East Road', hours: 'Mo-Su 06:00-22:00' }, { name: 'Bulk Barn Thalang', area: 'Thalang', road: 'Thepkasattri Road', hours: 'Mo-Su 06:00-21:00' }], schemas: ['goods', 'food'] },
  { id: 'baan-build', kind: 'home', name: 'Baan & Build', legal: 'Baan & Build Co., Ltd.', email: 'demo@baanbuild.example',
    desc: 'Home improvement: paint, lighting, tools and hardware, appliances, furniture and bedding.',
    make: r => { const h = homeListings(r, 'hp'); return [...h, ...applianceListings('hp', ['fridge', 'washer', 'microwave', 'fan', 'purifier', 'vacuum'], h.length)]; },
    branches: [{ name: 'Baan & Build Phuket', area: 'Ratsada', road: 'Thepkasattri Road', hours: STORE }, { name: 'Baan & Build Chalong', area: 'Chalong', road: 'Chao Fah West Road', hours: STORE },
      { name: 'Baan & Build Distribution Centre', area: 'Thalang', road: 'Thalang-Bang Rong Road', hours: 'Mo-Sa 08:00-18:00', kind: 'warehouse' }], schemas: ['goods'] },
  { id: 'monsoon-sport', kind: 'sports', name: 'Monsoon Sport', legal: 'Monsoon Sport Co., Ltd.', email: 'demo@monsoon.example',
    desc: 'Running, training and lifestyle shoes and apparel.',
    make: r => sportListings(r, 'nk'),
    branches: [{ name: 'Monsoon Sport Andaman Mall', area: 'Wichit', road: 'Chalermprakiat Ror 9 Road', building: 'Andaman Mall', hours: MALL }], schemas: ['goods'] },
  { id: 'papaya-tech', kind: 'electronics', name: 'Papaya Tech', legal: 'Papaya Tech Co., Ltd.', email: 'demo@papayatech.example',
    desc: 'Smartphones, laptops, tablets, audio and accessories with official warranty.',
    make: r => itListings(r, 'bn'),
    branches: [{ name: 'Papaya Tech Andaman Mall', area: 'Wichit', road: 'Chalermprakiat Ror 9 Road', building: 'Andaman Mall', hours: MALL }, { name: 'Papaya Tech Patong Plaza', area: 'Patong', road: 'Rat-U-Thit 200 Pee Road', building: 'Patong Plaza', hours: 'Mo-Su 11:00-22:00' }], schemas: ['goods'] },
];

/** Carriers: motorbike couriers (fast, up to 10–20 kg; Cool Bag Riders has a cool bag), parcel services (cheap, next day), a truck service (large items). */
function carriers(r: Rand, center: Geo): CarrierSpec[] {
  const m = (baht: number) => ({ amount: Math.round(baht * 100), currency: 'THB' });
  const island = { center, radius_m: 35_000 };
  const C = (id: string, name: string, legal: string, c: { services: CarrierSpec['card']['services']; storage?: CarrierSpec['card']['storage']; base: number; km: number; kg: number; speed: number; kgMax: number; side: number; fragile: boolean }): CarrierSpec => ({
    id, organization_claims: { legal_name: legal, registration_number: regNo(r), address: 'Bangkok, Thailand' }, disclose: ['organization', 'legal_name'],
    address_required: ['street', 'house', 'postal_code', 'recipient', 'phone'],
    card: { code: id, name, services: c.services, storage: c.storage ?? ['ambient'], zone: island, base_price: m(c.base), per_km: m(c.km), per_kg: m(c.kg),
      speed_kmh: c.speed, max_weight_g: c.kgMax * 1000, max_side_mm: c.side, fragile: c.fragile } });
  return [
    C('gecko', 'Gecko Express', 'Gecko Express Co., Ltd.', { services: ['standard', 'express'], base: 35, km: 7, kg: 0, speed: 30, kgMax: 10, side: 500, fragile: true }),
    C('cool-bag', 'Cool Bag Riders', 'Cool Bag Riders Co., Ltd.', { services: ['standard', 'express'], storage: ['ambient', 'cold', 'frozen'], base: 45, km: 8, kg: 3, speed: 25, kgMax: 20, side: 600, fragile: true }),
    C('longtail', 'Longtail Parcel', 'Longtail Parcel Co., Ltd.', { services: ['standard'], base: 25, km: 1, kg: 10, speed: 1, kgMax: 50, side: 1200, fragile: true }),
    C('hornbill', 'Hornbill Express', 'Hornbill Express Co., Ltd.', { services: ['standard'], base: 45, km: 1, kg: 6, speed: 1, kgMax: 30, side: 1000, fragile: true }),
    C('lotus', 'Lotus Post', 'Lotus Post Co., Ltd.', { services: ['standard'], base: 24, km: 0, kg: 11, speed: 1, kgMax: 30, side: 1000, fragile: false }),
    C('island-post', 'Island Post', 'Island Post Co., Ltd.', { services: ['standard'], base: 30, km: 0.5, kg: 8, speed: 1, kgMax: 20, side: 600, fragile: true }),
    C('gibbon', 'Gibbon Express', 'Gibbon Express Co., Ltd.', { services: ['standard'], base: 18, km: 1, kg: 13, speed: 1, kgMax: 20, side: 800, fragile: false }),
    C('big-load', 'Big Load', 'Big Load Co., Ltd.', { services: ['standard', 'express'], base: 350, km: 25, kg: 0.5, speed: 30, kgMax: 1000, side: 2600, fragile: true }),
  ];
}

export function generateWorld(opts: { seed?: number; today?: Date } = {}): WorldSpec {
  const seed = opts.seed ?? 42, r = makeRand(seed), today = opts.today ?? new Date();
  const center = PHUKET.center;
  const shops: ShopSpec[] = SHOPS.map(s => {
    const listings = s.make(r, today);
    const locs = branches(r, s.branches);
    stock(r, listings, locs);
    return {
      id: s.id, kind: s.kind,
      organization_claims: { legal_name: s.legal, registration_number: regNo(r), address: 'Bangkok, Thailand' },
      disclose: ['organization', 'legal_name'],
      shop: { name: s.name, description: s.desc, contacts: { phone: phoneTH(r), email: s.email }, delivery: { own: false, partners: [] } },
      locations: locs, listings, schemas: s.schemas,
    };
  });
  const used = new Set<string>();
  const uniqueName = () => { for (;;) { const n = personName(r); if (!used.has(n)) { used.add(n); return n; } } };
  const person = (id: string): BuyerSpec => {
    const name = uniqueName(), area: Area = r.pick(AREAS.filter(a => a.residential));
    const a = addressIn(r, area);
    return { id, name, birth_date: r.f.date.birthdate({ min: 18, max: 75, mode: 'age' }).toISOString().slice(0, 10), district: area.name, zone: a.geo,
      address: { street: a.street, house: a.house, flat: a.flat, postal_code: a.postal_code, recipient: name, phone: phoneTH(r) }, address_line: a.line,
      funds: r.int(3, 15) * 10_000_00 };   // 30 000 – 150 000 ฿
  };
  const buyers = Array.from({ length: 12 }, (_, i) => person('buyer' + (i + 1)));
  const list = carriers(r, center);
  const household = { ...person('household'), funds: 200_000_00 };
  return { seed, today: today.toISOString().slice(0, 10), currency: PHUKET.currency, city: { name: PHUKET.name, center }, shops, carriers: list, buyers, household };
}
