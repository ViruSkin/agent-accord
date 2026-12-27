// Случайность с зерном: один и тот же seed — один и тот же мир.
import { Faker, en, base } from '@faker-js/faker';

export type Rand = ReturnType<typeof makeRand>;

export function makeRand(seed: number) {
  const f = new Faker({ locale: [en, base] });
  f.seed(seed);
  const int = (min: number, max: number) => f.number.int({ min, max });
  return {
    f,
    int,
    pick: <T>(xs: readonly T[]): T => f.helpers.arrayElement(xs as T[]),
    picks: <T>(xs: readonly T[], min: number, max: number): T[] => f.helpers.arrayElements(xs as T[], { min: Math.min(min, xs.length), max: Math.min(max, xs.length) }),
    chance: (p: number) => f.number.float({ min: 0, max: 1 }) < p,
    /**
     * Цена в центах «как в магазине»: до 100 — кратно 5 центам (3.20, 4.95),
     * от 100 — целые доллары на …9 (129.00, 1299.00). Границы — в долларах.
     */
    price: (min: number, max: number) => {
      const c = int(Math.round(min * 100), Math.round(max * 100));
      return c < 10_000 ? Math.max(5, Math.round(c / 5) * 5) : (Math.floor(c / 1000) * 10 + 9) * 100;
    },
  };
}

/** Точка на расстоянии distanceM в направлении bearingDeg от центра (градусы × 10⁶). */
export function offset(c: { lat_e6: number; lon_e6: number }, distanceM: number, bearingDeg: number) {
  const R = 6_371_000, lat = c.lat_e6 / 1e6 * Math.PI / 180, b = bearingDeg * Math.PI / 180, d = distanceM / R;
  const lat2 = Math.asin(Math.sin(lat) * Math.cos(d) + Math.cos(lat) * Math.sin(d) * Math.cos(b));
  const lon2 = c.lon_e6 / 1e6 * Math.PI / 180 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat), Math.cos(d) - Math.sin(lat) * Math.sin(lat2));
  return { lat_e6: Math.round(lat2 * 180 / Math.PI * 1e6), lon_e6: Math.round(lon2 * 180 / Math.PI * 1e6) };
}
