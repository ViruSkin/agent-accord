// We have a new address (spec 06 §A new address, ADR 0142). A claim may come long after a deal, and the address in the deal is old by then. We tell the new one to
// the arbiters of our deals, and to nobody else: they are the ones who will have to find us, and the other side of a deal can ask them (ADR 0144).
// Nothing is published.
import { join } from 'node:path';
import { HttpChannel, atTime, createEnvelope, readJson, reconnectPause, request, rolesOf, writeJson, type Agreement, type ArbiterUrl, type Channel, type Did, type Json, type KeyPair, type Quote } from 'accord-core';

/** a side of a deal → an arbiter of it: { url, quotes: ids of the arbiter's quotes in our deals }; the reply — { known }: how many of them the arbiter has given. */
export const MT_MOVED = 'arbiter.moved';
/** Quotes in one message. */
export const MAX_MOVED_QUOTES = 500;
interface Saved { url: string; /** Who has not been told yet. */ tell: Record<Did, { url: string; quotes: string[] }> }
export interface MovedHost { readonly dir: string; readonly keys: KeyPair; agreements(): Agreement[];
  /** An arbiter may have moved too (ADR 0146). */ arbiterUrl: ArbiterUrl }

export class Whereabouts {
  private readonly sending = new Map<Did, { wake(): void; done: Promise<void> }>();
  private stopped = false;
  constructor(private readonly host: MovedHost, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {}
  private get file() { return join(this.host.dir, 'whereabouts.json'); }
  private get saved(): Saved | null { return readJson<Saved | null>(this.file, null); }

  /** The address we answer at now; called at every start. If it is not the one of the last time, the arbiters of our deals are told. Resolves when all of them are. */
  async at(url: string): Promise<void> {
    this.stopped = false;
    if (this.saved?.url !== url) writeJson(this.file, { url, tell: this.arbiters() });
    await Promise.all(Object.keys(this.saved!.tell).map(did => this.send(did as Did)));
  }
  stop(): void { this.stopped = true; for (const s of this.sending.values()) s.wake(); }
  /** Those not told yet. */
  pending(): Did[] { return Object.keys(this.saved?.tell ?? {}) as Did[]; }

  private arbiters(): Saved['tell'] {
    const out: Saved['tell'] = {}, me = this.host.keys.did;
    // the address of an arbiter — from the latest deal with it
    for (const { offer } of this.host.agreements().sort((a, b) => Date.parse(a.offer.created_at) - Date.parse(b.offer.created_at))) {
      const t = offer.terms as { arbiter_quotes?: Quote[]; arbiter_urls?: Record<Did, string> } | null;
      if (!rolesOf(offer, me).length) continue;
      for (const q of t?.arbiter_quotes ?? []) {
        const url = t?.arbiter_urls?.[q.issuer];
        if (!url || q.issuer === me) continue;
        const to = out[q.issuer] ??= { url, quotes: [] };
        to.url = url;
        if (!to.quotes.includes(q.id)) to.quotes.push(q.id);
      }
    }
    return out;
  }
  /** Until it gets through: an arbiter out of reach is tried again after a growing pause. */
  private send(did: Did): Promise<void> {
    const now = this.sending.get(did);
    if (now) return now.done;
    const s = { wake: () => {}, done: Promise.resolve() };
    this.sending.set(did, s);
    return s.done = this.deliver(did, s).finally(() => this.sending.delete(did));
  }
  private async deliver(did: Did, me: { wake(): void }): Promise<void> {
    for (let n = 0; !this.stopped; n++) {
      const s = this.saved!, to = s.tell[did];
      if (!to) return;
      try {
        const at = this.channel(await this.host.arbiterUrl(did) ?? to.url);
        for (let i = 0; i < to.quotes.length; i += MAX_MOVED_QUOTES)
          await request(at, this.host.keys, createEnvelope(this.host.keys, { to: did, type: MT_MOVED, body: { url: s.url, quotes: to.quotes.slice(i, i + MAX_MOVED_QUOTES) } as unknown as Json }), MT_MOVED);
        const now = this.saved!;
        if (now.url !== s.url) { n = -1; continue; }                          // moved once more meanwhile
        const { [did]: _, ...tell } = now.tell;
        writeJson(this.file, { ...now, tell });
        return;
      } catch { /* out of reach */ }
      if (this.stopped) return;
      await new Promise<void>(r => { const off = atTime(Date.now() + reconnectPause(n + 5, 24 * 3_600_000), r, { unref: true }); me.wake = () => { off(); r(); }; });
    }
  }
}
