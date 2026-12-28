// The person's page. Everything on it, except our own markup, comes from other participants or from the AI: any value is escaped.
export const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"'`]/g, c => `&#${c.charCodeAt(0)};`);

/** No scripts at all, forms only to ourselves, no frames; the page and its address stay in this browser tab. */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  // same-origin, not no-referrer: with no-referrer the browser sends "Origin: null" with our own forms; other sites get nothing either way
  'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
