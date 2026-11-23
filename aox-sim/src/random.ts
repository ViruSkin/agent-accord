// Случайность с зерном: один и тот же seed — один и тот же мир.
import { Faker, ru, base } from '@faker-js/faker';

export type Rand = ReturnType<typeof makeRand>;

export function makeRand(seed: number) {
  const f = new Faker({ locale: [ru, base] });
  f.seed(seed);
  const int = (min: number, max: number) => f.number.int({ min, max });
  return {
    f,
    int,
    pick: <T>(xs: readonly T[]): T => f.helpers.arrayElement(xs as T[]),
    picks: <T>(xs: readonly T[], min: number, max: number): T[] => f.helpers.arrayElements(xs as T[], { min: Math.min(min, xs.length), max: Math.min(max, xs.length) }),
    chance: (p: number) => f.number.float({ min: 0, max: 1 }) < p,
    /** Цена в копейках «как в магазине»: …9,00 ₽ или …90 ₽. */
    price: (minRub: number, maxRub: number) => {
      const r = int(minRub, maxRub);
      return r >= 100 ? (Math.floor(r / 10) * 10 + 9) * 100 : r * 100 + 90;
    },
    /** Множитель вокруг 1 (разброс в процентах), для цен разных магазинов. */
    jitter: (pct: number) => 1 + int(-pct, pct) / 100,
  };
}

/** Точка на расстоянии distanceM в направлении bearingDeg от центра (градусы × 10⁶). */
export function offset(c: { lat_e6: number; lon_e6: number }, distanceM: number, bearingDeg: number) {
  const R = 6_371_000, lat = c.lat_e6 / 1e6 * Math.PI / 180, b = bearingDeg * Math.PI / 180, d = distanceM / R;
  const lat2 = Math.asin(Math.sin(lat) * Math.cos(d) + Math.cos(lat) * Math.sin(d) * Math.cos(b));
  const lon2 = c.lon_e6 / 1e6 * Math.PI / 180 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat), Math.cos(d) - Math.sin(lat) * Math.sin(lat2));
  return { lat_e6: Math.round(lat2 * 180 / Math.PI * 1e6), lon_e6: Math.round(lon2 * 180 / Math.PI * 1e6) };
}
