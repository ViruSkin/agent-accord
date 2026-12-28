// Geography of Phuket: real areas, streets and postal codes. Addresses are in the Thai format:
// "house/number, Moo (village), street, subdistrict, district, Phuket postal code". The people are fictional.
import { offset, type Rand } from './random.ts';

export type Geo = { lat_e6: number; lon_e6: number };
export interface Area { name: string; district: string; geo: Geo; roads: string[]; postal: string; residential: boolean }
const A = (name: string, district: string, lat: number, lon: number, postal: string, residential: boolean, roads: string[]): Area =>
  ({ name, district, geo: { lat_e6: Math.round(lat * 1e6), lon_e6: Math.round(lon * 1e6) }, roads, postal, residential });

export const PHUKET = { name: 'Phuket', center: { lat_e6: 7_930_000, lon_e6: 98_350_000 }, currency: 'THB' as const };

export const AREAS: Area[] = [
  A('Phuket Town', 'Mueang Phuket', 7.8840, 98.3880, '83000', true, ['Thalang Road', 'Phang Nga Road', 'Dibuk Road', 'Yaowarat Road', 'Montri Road', 'Ranong Road']),
  A('Wichit', 'Mueang Phuket', 7.8700, 98.3700, '83000', true, ['Chalermprakiat Ror 9 Road', 'Chao Fah East Road', 'Wirat Hong Yok Road']),
  A('Ratsada', 'Mueang Phuket', 7.9030, 98.4000, '83000', true, ['Thepkasattri Road', 'Sakdidet Road', 'Koh Sirey Road']),
  A('Chalong', 'Mueang Phuket', 7.8460, 98.3390, '83130', true, ['Chao Fah West Road', 'Chao Fah East Road', 'Bang Rong Road']),
  A('Rawai', 'Mueang Phuket', 7.7790, 98.3260, '83100', true, ['Wiset Road', 'Sai Yuan Road', 'Nai Harn Road']),
  A('Karon', 'Mueang Phuket', 7.8470, 98.2960, '83100', true, ['Karon Road', 'Patak Road', 'Luang Pho Chuan Road']),
  A('Kata', 'Mueang Phuket', 7.8205, 98.2985, '83100', true, ['Kata Road', 'Ket Kwan Road', 'Thai Na Road']),
  A('Patong', 'Kathu', 7.8961, 98.2965, '83150', true, ['Rat-U-Thit 200 Pee Road', 'Thaweewong Road', 'Nanai Road', 'Sai Nam Yen Road']),
  A('Kathu', 'Kathu', 7.9100, 98.3330, '83120', true, ['Vichitsongkram Road', 'Kathu Waterfall Road', 'Phra Metta Road']),
  A('Kamala', 'Kathu', 7.9550, 98.2840, '83150', true, ['Rim Had Road', 'Nakasud Road', 'Kamala Beach Road']),
  A('Cherng Talay', 'Thalang', 7.9950, 98.3000, '83110', true, ['Srisoonthorn Road', 'Bandon-Cherngtalay Road', 'Laguna Road']),
  A('Thalang', 'Thalang', 8.0300, 98.3350, '83110', true, ['Thepkasattri Road', 'Thalang-Bang Rong Road']),
];
export const areaByName = (n: string) => AREAS.find(a => a.name === n)!;

/** Address: "89/12 Moo 4, Chao Fah West Road, Chalong, Mueang Phuket, Phuket 83130". The point is near the centre of the area. */
export function addressIn(r: Rand, a: Area) {
  const house = `${r.int(1, 199)}/${r.int(1, 99)}`, moo = `Moo ${r.int(1, 10)}`, street = r.pick(a.roads);
  return {
    street, house, flat: moo, postal_code: a.postal, area: a.name,
    line: `${house} ${moo}, ${street}, ${a.name}, ${a.district}, Phuket ${a.postal}`,
    geo: offset(a.geo, r.int(100, 1500), r.int(0, 359)),
  };
}

const TH_GIVEN_M = ['Nattapong', 'Kittisak', 'Thanawat', 'Arthit', 'Somsak', 'Chaiwat', 'Prasert', 'Wichai'];
const TH_GIVEN_F = ['Siriporn', 'Pimchanok', 'Kanokwan', 'Wanida', 'Supaporn', 'Ratchanee', 'Nanthida', 'Kulthida'];
const TH_FAMILY = ['Saetang', 'Kaewmanee', 'Boonmee', 'Srisuwan', 'Chaiyasit', 'Phromma', 'Wongsa', 'Thongdee', 'Rattanakul', 'Jaroensuk'];
const EXPAT = ['James Carter', 'Emma Wilson', 'Lukas Schneider', 'Olga Petrova', 'Liam Murphy', 'Sophie Laurent', 'Daniel Kim', 'Anna Kowalski'];

/** Names as found in Phuket: mostly Thai, with some foreigners living on the island. */
export function personName(r: Rand): string {
  if (r.chance(0.3)) return r.pick(EXPAT);
  return `${r.pick(r.chance(0.5) ? TH_GIVEN_M : TH_GIVEN_F)} ${r.pick(TH_FAMILY)}`;
}
export const phoneTH = (r: Rand) => `+66 ${r.pick(['6', '8', '9'])}${r.int(1, 9)} ${r.int(100, 999)} ${r.int(1000, 9999)}`;
/** Company registration number (13 digits). Fictional. */
export const regNo = (r: Rand) => `0${r.int(100, 999)}${r.int(540, 567)}${String(r.int(0, 999999)).padStart(6, '0')}`.slice(0, 13);
