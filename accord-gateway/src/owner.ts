// The person's own entrance to the gateway: a one-time link → a browser session. The long-lived secret (owner-token, a file readable
// only by the person) never travels: links and sessions are its HMACs with a term.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { atTime, toB64u } from 'accord-core';

/** A link works once and not for long: it can stay in a terminal log or in the browser history. */
export const LINK_TTL_MS = 15 * 60_000;
export const SESSION_TTL_MS = 7 * 86_400_000;

const mac = (secret: string, what: string) => createHmac('sha256', secret).update(what).digest('base64url');
const issue = (secret: string, kind: 'link' | 'session') => {
  const body = `${Date.now()}.${toB64u(crypto.getRandomValues(new Uint8Array(16)))}`;
  return `${body}.${mac(secret, `${kind}.${body}`)}`;
};
/** The issue time and the number of a genuine code, or null. The comparison takes the same time for any wrong code. */
function read(secret: string, kind: 'link' | 'session', code: string): { at: number; nonce: string } | null {
  const m = /^(\d{1,16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(code);
  if (!m || !timingSafeEqual(Buffer.from(m[3]!), Buffer.from(mac(secret, `${kind}.${m[1]}.${m[2]}`)))) return null;
  return { at: Number(m[1]), nonce: m[2]! };
}

/** A one-time code: in a link to the page or in the header Authorization: Bearer (connecting a device). */
export const ownerCode = (secret: string): string => issue(secret, 'link');
/** A one-time link to the person's page. The command line makes it without asking the running gateway. */
export const ownerLink = (base: string, secret: string): string => `${base}/confirm?link=${ownerCode(secret)}`;

// a cookie is common to all ports of a host: two gateways on one machine must not overwrite each other's
const cookieName = (req: Request) => `accord_owner_${new URL(req.url).port || 'default'}`;

export class OwnerAccess {
  private used = new Set<string>();
  /** Used codes are remembered in memory, so codes issued before this start are not accepted: they could have been used already. */
  private readonly since = Date.now();
  constructor(private readonly secret: string) {}

  /** Accept a one-time code; a second time — no. */
  redeem(code: string): boolean {
    const c = read(this.secret, 'link', code), end = c ? c.at + LINK_TTL_MS : 0;
    if (!c || c.at < this.since || c.at > Date.now() || Date.now() >= end || this.used.has(c.nonce)) return false;
    this.used.add(c.nonce);
    atTime(end, () => this.used.delete(c.nonce), { unref: true });
    return true;
  }
  cookie(req: Request): string {
    return `${cookieName(req)}=${issue(this.secret, 'session')}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${new URL(req.url).protocol === 'https:' ? '; Secure' : ''}`;
  }
  session(req: Request): boolean {
    const name = cookieName(req) + '=';
    const v = (req.headers.get('cookie') ?? '').split(';').map(x => x.trim()).find(x => x.startsWith(name))?.slice(name.length);
    const s = v ? read(this.secret, 'session', v) : null;
    return !!s && s.at <= Date.now() && Date.now() < s.at + SESSION_TTL_MS;
  }
  /** SameSite does not tell ports of one host apart, so another local page could send our form: only our own page may. */
  static ownPage(req: Request): boolean {
    const site = req.headers.get('sec-fetch-site'), origin = req.headers.get('origin');
    if (site && site !== 'same-origin') return false;
    if (!origin) return true;                                 // not a browser
    try { return new URL(origin).host === (req.headers.get('host') ?? new URL(req.url).host); } catch { return false; }
  }
}

/** The person's action from a program (scripts, tests): enter by a one-time link and send one request with the session. */
export async function ownerRequest(base: string, secret: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(ownerLink(base, secret), { redirect: 'manual' });
  const cookie = r.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error(`the owner's link was not accepted: ${r.status}`);
  return fetch(`${base}/confirm`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), cookie } });
}
