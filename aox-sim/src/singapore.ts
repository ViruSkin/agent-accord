// География Сингапура: настоящие районы, улицы, почтовые индексы (первые цифры — по району).
// Магазины, бренды и люди — вымышленные; места — настоящие.
import { offset, type Rand } from './random.ts';

export interface District { name: string; geo: { lat_e6: number; lon_e6: number }; streets: string[]; postal: string; hdb: boolean }
const D = (name: string, lat: number, lon: number, postal: string, hdb: boolean, streets: string[]): District =>
  ({ name, geo: { lat_e6: Math.round(lat * 1e6), lon_e6: Math.round(lon * 1e6) }, streets, postal, hdb });

export const SINGAPORE = { name: 'Singapore', center: { lat_e6: 1_352_100, lon_e6: 103_819_800 }, currency: 'SGD' as const };

export const DISTRICTS: District[] = [
  D('Orchard', 1.3048, 103.8318, '23', false, ['Orchard Road', 'Scotts Road', 'Killiney Road']),
  D('Bugis', 1.3008, 103.8559, '18', false, ['Victoria Street', 'North Bridge Road', 'Beach Road']),
  D('Tanjong Pagar', 1.2764, 103.8458, '08', false, ['Tanjong Pagar Road', 'Neil Road', 'Craig Road']),
  D('Bukit Timah', 1.3294, 103.8021, '26', false, ['Bukit Timah Road', 'Jalan Jurong Kechil', 'Sixth Avenue']),
  D('Paya Lebar', 1.3177, 103.8925, '40', false, ['Paya Lebar Road', 'Sims Avenue', 'Eunos Road 8']),
  D('Toa Payoh', 1.3343, 103.8563, '31', true, ['Lorong 1 Toa Payoh', 'Toa Payoh Lorong 4', 'Toa Payoh Central']),
  D('Ang Mo Kio', 1.3691, 103.8454, '56', true, ['Ang Mo Kio Avenue 3', 'Ang Mo Kio Avenue 10', 'Ang Mo Kio Street 52']),
  D('Bishan', 1.3508, 103.8485, '57', true, ['Bishan Street 22', 'Bishan Street 13', 'Sin Ming Avenue']),
  D('Serangoon', 1.3554, 103.8679, '55', true, ['Serangoon Central', 'Serangoon Avenue 2', 'Upper Serangoon Road']),
  D('Hougang', 1.3712, 103.8920, '53', true, ['Hougang Avenue 8', 'Hougang Street 21', 'Upper Serangoon Road']),
  D('Tampines', 1.3530, 103.9450, '52', true, ['Tampines Avenue 4', 'Tampines Street 81', 'Tampines Central 1']),
  D('Bedok', 1.3236, 103.9273, '46', true, ['Bedok North Road', 'Bedok North Avenue 1', 'New Upper Changi Road']),
  D('Punggol', 1.4043, 103.9021, '82', true, ['Punggol Field', 'Edgedale Plains', 'Sumang Walk']),
  D('Woodlands', 1.4360, 103.7865, '73', true, ['Woodlands Drive 16', 'Woodlands Avenue 6', 'Woodlands Street 41']),
  D('Yishun', 1.4304, 103.8354, '76', true, ['Yishun Ring Road', 'Yishun Avenue 2', 'Yishun Street 22']),
  D('Jurong East', 1.3329, 103.7436, '60', true, ['Jurong Gateway Road', 'Jurong East Street 21', 'Boon Lay Way']),
  D('Jurong West', 1.3404, 103.7090, '64', true, ['Jurong West Street 52', 'Jurong West Avenue 1', 'Boon Lay Drive']),
  D('Clementi', 1.3151, 103.7650, '12', true, ['Clementi Avenue 3', 'Clementi West Street 2', 'Commonwealth Avenue West']),
  D('Queenstown', 1.2942, 103.7861, '14', true, ['Commonwealth Avenue', 'Mei Chin Road', 'Dawson Road']),
  D('Geylang', 1.3201, 103.8918, '38', false, ['Geylang Road', 'Sims Avenue', 'Guillemard Road']),
  D('Pioneer', 1.3240, 103.6970, '62', false, ['Pioneer Road', 'Tuas Avenue 1', 'Jurong Pier Road']),
];

/** Адрес в районе: дом или блок HDB, этаж и квартира, индекс. Точка — рядом с центром района. */
export function addressIn(r: Rand, d: District) {
  const block = d.hdb ? String(r.int(100, 899)) : String(r.int(1, 400));
  const unit = `#${String(r.int(2, 25)).padStart(2, '0')}-${String(r.int(1, 350)).padStart(3, '0')}`;
  const street = r.pick(d.streets);
  const postal = d.postal + String(r.int(0, 9999)).padStart(4, '0');
  return {
    street, house: d.hdb ? `Blk ${block}` : block, flat: unit, postal_code: postal, district: d.name,
    line: `${d.hdb ? 'Blk ' : ''}${block} ${street}, ${unit}, Singapore ${postal}`,
    geo: offset(d.geo, r.int(100, 1200), r.int(0, 359)),
  };
}

const SURNAMES = ['Tan', 'Lim', 'Lee', 'Ng', 'Wong', 'Chua', 'Goh', 'Teo', 'Ong', 'Koh', 'Chan', 'Ho'];
const GIVEN_CN = ['Wei Ling', 'Jun Jie', 'Hui Min', 'Kai Xiang', 'Xin Yi', 'Zhi Hao', 'Mei Ling', 'Jia Hui'];
const MALAY_M = ['Muhammad Hafiz', 'Ahmad Firdaus', 'Muhammad Irfan', 'Hairul Nizam'], MALAY_F = ['Nurul Aisyah', 'Siti Nur Hidayah', 'Nur Syafiqah', 'Farah Diana'];
const MALAY_FATHER = ['Ahmad', 'Ismail', 'Rahman', 'Osman', 'Yusof', 'Hassan'];
const INDIAN_M = ['Arjun', 'Rajesh', 'Vikram', 'Suresh'], INDIAN_F = ['Priya', 'Kavitha', 'Divya', 'Meena'];
const INDIAN_FATHER = ['Kumar', 'Rajendran', 'Subramaniam', 'Pillai', 'Nair', 'Krishnan'];
const OTHER_GIVEN = ['Daniel', 'Sarah', 'Marcus', 'Emily', 'Nathan', 'Chloe'], OTHER_FAMILY = ['Fernandez', 'Thompson', 'de Souza', 'Clarke', 'Pereira', 'Morgan'];

/** Имена, как в Сингапуре: китайские, малайские, индийские и другие. */
export function personName(r: Rand): string {
  const k = r.int(0, 9);
  if (k < 6) return `${r.pick(SURNAMES)} ${r.pick(GIVEN_CN)}`;
  const male = r.chance(0.5);
  if (k < 8) return `${r.pick(male ? MALAY_M : MALAY_F)} ${male ? 'bin' : 'binte'} ${r.pick(MALAY_FATHER)}`;
  if (k < 9) return `${r.pick(male ? INDIAN_M : INDIAN_F)} ${male ? 's/o' : 'd/o'} ${r.pick(INDIAN_FATHER)}`;
  return `${r.pick(OTHER_GIVEN)} ${r.pick(OTHER_FAMILY)}`;
}
export const phoneSG = (r: Rand) => `+65 ${r.pick(['8', '9'])}${r.int(100, 999)} ${r.int(1000, 9999)}`;
/** UEN компании: год + пять цифр + буква. */
export const uen = (r: Rand) => `${r.int(2005, 2024)}${String(r.int(0, 99999)).padStart(5, '0')}${r.pick('ABCDEGHKMNRWZ'.split(''))}`;
