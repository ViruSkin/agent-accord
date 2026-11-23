// Живая картина доверия: подписка на журналы доверенных аккредиторов. Аккредитации и отзывы
// (в том числе арбитров) приходят сразу, без опроса. spec: 09, 06
import { TrustView } from './credential.ts';
import { subscribeLog, type LogSubscription } from './ws.ts';
import type { Did, KeyPair } from './identity.ts';

export class TrustFeed {
  readonly view: TrustView;
  private subs: LogSubscription[] = [];
  private listeners = new Set<() => void>();

  constructor(private readonly keys: KeyPair, readonly accreditors: Record<Did, string>) {
    this.view = new TrustView(Object.keys(accreditors) as Did[]);
  }

  /** Каждое изменение картины доверия (новая аккредитация, отзыв). */
  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  async start(): Promise<void> {
    await Promise.all((Object.entries(this.accreditors) as [Did, string][]).map(async ([did, url]) => {
      const sub = subscribeLog(url, this.keys, did, { onRecords: recs => { this.view.ingest(recs); for (const fn of this.listeners) { try { fn(); } catch { /* */ } } } });
      this.subs.push(sub);
      await sub.ready;
    }));
  }

  /** Арбитры, аккредитованные сейчас, с адресами. */
  arbiters() { return this.view.accreditedArbiters(new Date()); }

  stop() { for (const s of this.subs) s.close(); this.subs = []; }
}
