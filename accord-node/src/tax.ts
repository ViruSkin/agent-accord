// Tax back (spec 12 §Tax back, ADR 0136): the node has returned the money for a purchase — the tax withheld from it comes back from the treasury by itself.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, atTime, createEnvelope, request, seal, writeJson, MT_PAY_TO, type Channel, type HashId, type Json } from 'accord-core';
import { MT_TAX_BACK, type LineOpening, type Party, type ShieldedAddress, type TaxBackAsk, type TaxPaid, type TaxParts } from '../../accord-chain/src/index.ts';

interface Waiting { purchase: TaxPaid; back: { escrow: string; payout: number }; parts: TaxParts; sig: string; opening?: LineOpening }
export interface TaxBackNews { back: string; purchase: string; refunded?: number; refused?: string }
/** The first pause after a failure to reach the treasury; every next one is twice as long, up to an hour. */
const PAUSE_MS = 5_000;

export class TaxBack {
  private s: Record<string, Waiting>;
  private readonly file: string;
  /** In progress; true — something has happened since: look again. */
  private readonly busy = new Map<string, boolean>();
  private readonly pauses = new Map<string, () => void>();
  private readonly listeners = new Set<(n: TaxBackNews) => void>();
  constructor(dir: string, private readonly channel: (url: string) => Channel, private readonly payTo: () => ShieldedAddress) {
    this.file = join(dir, 'tax-back.json');
    this.s = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Waiting> : {};
  }
  private party: Party | null = null;
  /** Connected to the network: requests that were not answered go on. */
  start(party: Party) {
    this.party = party;
    party.on(e => { if (e.kind === 'closed' && this.s[e.escrow]) void this.go(e.escrow); });
    for (const id of Object.keys(this.s)) void this.go(id);
  }
  stop() { this.party = null; for (const c of this.pauses.values()) c(); this.pauses.clear(); }
  on(f: (n: TaxBackNews) => void): () => void { this.listeners.add(f); return () => this.listeners.delete(f); }

  /** Before the money of a return is locked: which purchase it is for and what the buyer has signed. The rest happens when the return is over. */
  expect(back: { escrow: HashId; payout: number }, w: { purchase: TaxPaid; parts: TaxParts; sig: string }) { this.s[back.escrow] = { ...w, back }; this.save(); }
  forget(back: string) { delete this.s[back]; this.save(); }
  private save() { writeJson(this.file, this.s); }

  private async go(id: string): Promise<void> {
    const w = this.s[id], p = this.party;
    if (!w || !p) return;
    if (this.busy.has(id)) { this.busy.set(id, true); return; }
    this.busy.set(id, false);
    let n = 0;
    try {
      while (this.party === p && this.s[id]) {
        try {
          const r = await this.once(p, id, w);
          if (r === null) { if (this.busy.get(id)) { this.busy.set(id, false); continue; } return; }   // the return is not over: its end is an event
          this.forget(id);
          for (const f of this.listeners) f({ back: id, purchase: w.purchase.escrow, ...r });
          return;
        } catch { /* the treasury is out of reach */ }
        if (this.party !== p) return;
        await new Promise<void>(r => { const off = atTime(Date.now() + Math.min(PAUSE_MS * 2 ** n++, 3_600_000), () => { this.pauses.delete(id); r(); }); this.pauses.set(id, () => { off(); r(); }); });
      }
    } finally { this.busy.delete(id); }
  }
  private async once(p: Party, id: string, w: Waiting): Promise<{ refunded: number } | { refused: string } | null> {
    const e = await p.client.proven(['pescrow', id]) as unknown as { lines: { cm: string; payout: number; state: string; mode: 0 | 1 | null }[] } | null;
    const l = e?.lines.find(x => x.payout === w.back.payout);
    if (!l || l.state !== 'claimed') return null;
    if (l.mode !== 0) return { refused: 'the goods were not brought back' };
    const opening = w.opening ?? p.openingOf(id, l.cm), t = w.purchase.table.find(r => r.currency === w.purchase.currency);
    if (!opening || !t) return { refused: 'nothing to show the treasury' };
    if (!w.opening) { w.opening = opening; this.save(); }
    const url = ((await p.client.proven(['tax']) ?? []) as unknown as { treasury: string; url?: string }[]).find(r => r.treasury === t.treasury)?.url ?? t.url;
    if (!url) return { refused: 'the treasury has no address for requests' };
    // our key in the purchase: the treasury sees that the request is from its seller, and does not see who that is
    const keys = p.keyFor(w.purchase.escrow), ch = this.channel(url);
    await request(ch, keys, createEnvelope(keys, { to: t.treasury, type: MT_PAY_TO, body: {} }), MT_PAY_TO);   // the answer shows its present keys
    // addresses without dids: the treasury has no need to know who the buyer and we are
    const bare = (a: ShieldedAddress): ShieldedAddress => ({ ...a, did: keys.did }), own = ({ owner }: ShieldedAddress): ShieldedAddress => ({ did: keys.did, owner });
    const ask: TaxBackAsk = { purchase: w.purchase, back: { ...opening, recipient: own(opening.recipient), payer: own(opening.payer) }, parts: w.parts, sig: w.sig, pay_to: bare(this.payTo()) };
    try {
      const r = await request(ch, keys, createEnvelope(keys, { to: t.treasury, type: MT_TAX_BACK, body: { sealed: await seal(ask as unknown as Json, [t.treasury]) } as unknown as Json }), MT_TAX_BACK);
      return { refunded: Number((r.body as { refunded?: number }).refunded ?? 0) };
    } catch (err) { if (err instanceof AccordError && ['forbidden', 'bad_request'].includes(err.code)) return { refused: err.detail }; throw err; }
  }
}
