// Live trust view: a subscription to the journals of trusted accreditors and, optionally, of the verifiers accredited
// by them. Accreditations and revocations (of arbiters, verifiers, passports) arrive at once, without polling; after a break
// the subscription comes back by itself and brings what was missed. spec: 09, 06
import { TrustView, RT, type Credential } from './credential.ts';
import { subscribeLog, type LogSubscription } from './ws.ts';
import type { Did, KeyPair } from './identity.ts';

export class TrustFeed {
  readonly view: TrustView;
  private subs = new Map<Did, LogSubscription>();
  private listeners = new Set<() => void>();

  /** verifiers: follow the verifiers' journals too — then a passport revocation is seen at the moment of revocation. */
  constructor(private readonly keys: KeyPair, readonly accreditors: Record<Did, string>, private readonly opts: { verifiers?: boolean } = {}) {
    this.view = new TrustView(Object.keys(accreditors) as Did[]);
  }

  /** Every change of the trust view (a new accreditation, a revocation). */
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  private async follow(did: Did, url: string): Promise<void> {
    if (this.subs.has(did)) return;
    const pending: Promise<void>[] = [];
    const sub = subscribeLog(url, this.keys, did, { keep: true, onRecords: recs => {
      this.view.ingest(recs);
      if (this.opts.verifiers) for (const r of recs) {
        const b = r.body as { verifier?: Did; url?: string };
        if (r.type === RT.accreditation && b.verifier && typeof b.url === 'string' && this.view.isTrustRoot(r.author)) pending.push(this.follow(b.verifier, b.url).catch(() => {}));
      }
      for (const fn of this.listeners) { try { fn(); } catch { /* */ } }
    } });
    this.subs.set(did, sub);
    try { await sub.ready; } catch (e) { this.subs.delete(did); throw e; }
    await Promise.all(pending);
  }

  async start(): Promise<void> {
    await Promise.all((Object.entries(this.accreditors) as [Did, string][]).map(([did, url]) => this.follow(did, url)));
  }

  /** Arbiters accredited now, with addresses. */
  arbiters() { return this.view.accreditedArbiters(new Date()); }

  /** Why the passport is not valid now (null — valid): revocation of the passport or of the verifier's accreditation, expiry. */
  credentialProblem(c: Pick<Credential, 'id' | 'issuer' | 'kind' | 'issued_at' | 'expires_at'>, now = new Date()): string | null {
    if (this.view.isCredentialRevoked(c.issuer, c.id)) return 'the passport is revoked';
    if (!this.view.accreditationFor(c.issuer, c.kind, new Date(c.issued_at)) || !this.view.accreditationFor(c.issuer, c.kind, now)) return 'the verifier accreditation is revoked';
    if (Date.parse(c.expires_at) <= now.getTime()) return 'the passport has expired';
    return null;
  }

  stop() { for (const s of this.subs.values()) s.close(); this.subs.clear(); }
}
