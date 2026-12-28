// Time in signed objects and one-shot triggers.

/** Time in protocol objects: RFC 3339 in UTC with at most milliseconds. */
export const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * The only parser for time received from others: milliseconds or null. A string that has the right form but is not a date
 * (month 99, 31 February) is null: Date.parse gives NaN for one and shifts the other depending on the engine, and any
 * comparison with NaN is false — such a term would never end.
 */
export function parseTime(s: unknown): number | null {
  if (typeof s !== 'string' || !TIME_RE.test(s)) return null;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 19) === s.slice(0, 19) ? ms : null;
}
export const isTime = (s: unknown): s is string => parseTime(s) !== null;

const MAX_DELAY = 2 ** 31 - 1;
/**
 * A one-shot trigger at a moment (ms). setTimeout holds at most ~24.8 days and with a longer delay fires at once, so a distant
 * moment is reached in parts. Returns a cancel function.
 */
export function atTime(moment: number, fn: () => void, o: { unref?: boolean } = {}): () => void {
  if (!Number.isFinite(moment)) throw new TypeError('atTime: the moment is not a number');
  let t: ReturnType<typeof setTimeout>;
  const arm = () => {
    const left = moment - Date.now();
    t = left > MAX_DELAY ? setTimeout(arm, MAX_DELAY) : setTimeout(fn, Math.max(0, left));
    if (o.unref) (t as { unref?: () => void }).unref?.();
  };
  arm();
  return () => clearTimeout(t);
}
