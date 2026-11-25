// Живая картина доверия: подписка на журналы доверенных аккредиторов, а по желанию — и аккредитованных
// ими верификаторов. Аккредитации и отзывы (арбитров, верификаторов, паспортов) приходят сразу, без опроса. spec: 09, 06
import { TrustView, RT, type Credential } from './credential.ts';
import { subscribeLog, type LogSubscription } from './ws.ts';
import type { Did, KeyPair } from './identity.ts';

export class TrustFeed {
  readonly view: TrustView;
  private subs = new Map<Did, LogSubscription>();
  private listeners = new Set<() => void>();

  /** verifiers: следить и за журналами верификаторов — тогда отзыв паспорта виден в момент отзыва. */
  constructor(private readonly keys: KeyPair, readonly accreditors: Record<Did, string>, private readonly opts: { verifiers?: boolean } = {}) {
    this.view = new TrustView(Object.keys(accreditors) as Did[]);
  }

  /** Каждое изменение картины доверия (новая аккредитация, отзыв). */
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  private async follow(did: Did, url: string): Promise<void> {
    if (this.subs.has(did)) return;
    const pending: Promise<void>[] = [];
    const sub = subscribeLog(url, this.keys, did, { onRecords: recs => {
      this.view.ingest(recs);
      if (this.opts.verifiers) for (const r of recs) {
        const b = r.body as { verifier?: Did; url?: string };
        if (r.type === RT.accreditation && b.verifier && typeof b.url === 'string' && this.view.isTrustRoot(r.author)) pending.push(this.follow(b.verifier, b.url).catch(() => {}));
      }
      for (const fn of this.listeners) { try { fn(); } catch { /* */ } }
    } });
    this.subs.set(did, sub);
    await sub.ready;
    await Promise.all(pending);
  }

  async start(): Promise<void> {
    await Promise.all((Object.entries(this.accreditors) as [Did, string][]).map(([did, url]) => this.follow(did, url)));
  }

  /** Арбитры, аккредитованные сейчас, с адресами. */
  arbiters() { return this.view.accreditedArbiters(new Date()); }

  /** Почему паспорт сейчас недействителен (null — действителен): отзыв паспорта, аккредитации верификатора, срок. */
  credentialProblem(c: Pick<Credential, 'id' | 'issuer' | 'kind' | 'issued_at' | 'expires_at'>, now = new Date()): string | null {
    if (this.view.isCredentialRevoked(c.issuer, c.id)) return 'паспорт отозван';
    if (!this.view.accreditationFor(c.issuer, c.kind, new Date(c.issued_at))) return 'аккредитация верификатора отозвана';
    if (Date.parse(c.expires_at) <= now.getTime()) return 'срок паспорта истёк';
    return null;
  }

  stop() { for (const s of this.subs.values()) s.close(); this.subs.clear(); }
}
