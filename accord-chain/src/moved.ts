// We have a new address (spec 06 §A new address, ADR 0142). A claim may come long after a deal, and the address in the deal is old by then. We tell the new one to
// the arbiters of our deals, and to nobody else: they are the ones who will have to find us, and the other side of a deal can ask them (ADR 0144).
// Nothing is published. The other way round: where a side of our deal is now (ADR 0144, 0153).
import { join } from 'node:path';
import { HttpChannel, MT_ARBITER_WHERE, MT_INDEXER_WHERE, atTime, createEnvelope, discover, offerId, partiesOf, readJson, reconnectPause, request, rolesOf, writeJson, type Agreement, type ArbiterUrl, type Channel, type Did, type Json, type KeyPair, type Quote } from 'accord-core';

/** a side of a deal → an arbiter of it: { url, quotes: ids of the arbiter's quotes in our deals }; the reply — { known }: how many of them the arbiter has given. */
export const MT_MOVED = 'arbiter.moved';
/** Quotes in one message. */
export const MAX_MOVED_QUOTES = 500;
interface Saved { url: string; /** Who has not been told yet. */ tell: Record<Did, { url: string; quotes: string[] }> }
export interface MovedHost { readonly dir: string; readonly keys: KeyPair; agreements(): Agreement[];
  /** An arbiter may have moved too (ADR 0146). */ arbiterUrl: ArbiterUrl;
  /** Deals where we are not named as a side but may act for one: made for us, or bought with the money of our joint purse. */ others?(): Agreement[];
  /** Our right to act in such a deal: the signature by the key of the role (spec 04 §Acting by the key of the role). */ acting?(deal: string): string | undefined;
  /** Indexers to ask, and the key to ask with. */ indexers?(): { did: Did; url: string; keys?: KeyPair }[] }
/** How long one address may keep us waiting when we look for a side of a deal; how many deals with it are looked through. */
const FIND_MS = 10_000, FIND_DEALS = 3;
/** The first of those who know, or null. */
async function firstOf<T>(of: Promise<T>[]): Promise<T | null> {
  let off!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => { off = setTimeout(() => no(new Error('no answer')), 2 * FIND_MS); });
  try { return await Promise.race([Promise.any(of), late]); } catch { return null; } finally { clearTimeout(off); }
}

const addressIn = (body: unknown): string => {
  const url = (body as { url?: unknown } | null)?.url;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('it does not know');
  return url;
};

export class Whereabouts {
  private readonly sending = new Map<Did, { wake(): void; done: Promise<void> }>();
  private stopped = false;
  constructor(private readonly host: MovedHost, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {}
  private get sides() { return join(this.host.dir, 'sides.json'); }
  private get file() { return join(this.host.dir, 'whereabouts.json'); }
  private get saved(): Saved | null { return readJson<Saved | null>(this.file, null); }

  /**
   * Where a side of our deal is now: at the address we know, if it still answers there; otherwise the arbiters of our deals with it are asked — whoever moves
   * tells them — and then our indexers. An address counts only if the side itself answers at it with its signed card, and is remembered. Nobody knows — the
   * old one.
   */
  async of<U extends string | null>(side: Did, known: U, deal?: string): Promise<string | U> {
    const file = this.sides, was = readJson<Record<Did, string>>(file, {})[side];
    const here = async (url: string) => { if ((await discover(url, { signal: AbortSignal.timeout(FIND_MS) })).did !== side) throw new Error('another participant is at this address'); return url; };
    for (const u of new Set([was, known])) if (u && await here(u).then(() => true, () => false)) return u;
    const { keys } = this.host, found = await firstOf(this.dealsWith(side, deal).flatMap(a => {
      const t = a.offer.terms as { arbiter_quotes?: Quote[]; arbiter_urls?: Record<Did, string> } | null;
      return (t?.arbiter_quotes ?? []).map(async q => {
        const at = await this.host.arbiterUrl(q.issuer) ?? t?.arbiter_urls?.[q.issuer];
        if (!at) throw new Error('nobody to ask');
        // the quote was given to somebody else: the deal shows that we stand on one of its sides
        const acting = q.to === keys.did ? undefined : this.host.acting?.(offerId(a.offer));
        const r = await request(this.channel(at), keys, createEnvelope(keys, { to: q.issuer, type: MT_ARBITER_WHERE, body: { quote: q.id, side, ...(q.to === keys.did ? {} : { deal: a, ...(acting ? { acting } : {}) }) } as unknown as Json }), MT_ARBITER_WHERE);
        return here(addressIn(r.body));
      });
    })) ?? await firstOf((this.host.indexers?.() ?? []).map(async ix => {
      const k = ix.keys ?? keys;
      return here(addressIn((await request(this.channel(ix.url), k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_WHERE, body: { did: side } }), MT_INDEXER_WHERE)).body));
    }));
    if (!found) return known;
    writeJson(file, { ...readJson<Record<Did, string>>(file, {}), [side]: found });
    return found;
  }
  /** To a side of our deal, wherever it is: at the address we know, and only if that fails, at the one it has now. */
  to(side: Did, known: string, deal?: string): Channel {
    return { send: async env => {
      const url = readJson<Record<Did, string>>(this.sides, {})[side] ?? known;
      try { return await this.channel(url).send(env); }
      catch (e) { const now = await this.of(side, known, deal); if (now === url) throw e; return this.channel(now).send(env); }
    } };
  }
  /** Our deals with this side: the one in question first, then the latest. */
  private dealsWith(side: Did, deal?: string): Agreement[] {
    return [...this.host.agreements(), ...this.host.others?.() ?? []].filter(a => partiesOf(a.offer).includes(side)).map(a => ({ a, at: deal && offerId(a.offer) === deal ? Infinity : Date.parse(a.offer.created_at) }))
      .sort((x, y) => y.at - x.at).slice(0, FIND_DEALS).map(x => x.a);
  }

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
