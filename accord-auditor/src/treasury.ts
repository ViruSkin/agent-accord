// The treasury of a tax authority (spec 12 §Tax back, ADR 0136): its wallet finds the withheld tax itself; when a purchase has been returned, the seller
// asks for the tax back, and the treasury checks the request against the network and pays. It learns the sums and two wallet addresses, not names.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, isDid, isSealed, payToHandler, replyTo, unseal, writeJson, type Did, type Json, type KeyPair, type MessageHandler } from 'accord-core';
import { MT_TAX_BACK, checkTaxBack, hex, isFieldHex, randomField, taxBackDue, noteCommitment, assetField, unhex, type ByKind, type Party, type PEscrow, type ShieldedAddress, type TaxBackAsk } from '../../accord-chain/src/index.ts';

interface Refund { line: string; amount: number; currency: string; pay_to: ShieldedAddress; rho: string; cm: string; done: boolean }
/** lines — by the line of a purchase: how much of each kind has been returned. refunds — by the line of a return deal: once for each. */
interface Saved { currencies: string[]; lines: Record<string, ByKind>; refunds: Record<string, Refund> }

export class Treasury {
  private readonly s: Saved;
  private readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(dir: string, private readonly keys: KeyPair, readonly party: Party, private readonly log?: (s: string) => void) {
    this.file = join(dir, 'treasury.json');
    this.s = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Saved : { currencies: [], lines: {}, refunds: {} };
  }
  /** party — the treasury's own party on the network. What was not paid before a stop is paid now. */
  static async open(dir: string, keys: KeyPair, party: Party, log?: (s: string) => void): Promise<Treasury> {
    const t = new Treasury(dir, keys, party, log);
    for (const [k, r] of Object.entries(t.s.refunds)) if (!r.done) await t.serial(() => t.pay(k)).catch(e => log?.(`refund ${k}: ${(e as Error).message}`));
    return t;
  }
  /** For the rate table (`tax.rate`): the address, the key taxes are sealed for, where sellers ask for tax back. */
  async address(currencies: string[], url?: string) { return { ...await this.party.treasury(currencies), ...(url ? { url } : {}) }; }

  handlers(): Record<string, MessageHandler> {
    return { ...payToHandler(this.keys, () => this.party.address as unknown as Json), [MT_TAX_BACK]: async env => {
      const sealed = (env.body as { sealed?: unknown } | null)?.sealed;
      if (!isSealed(sealed)) throw new AccordError('bad_request', 'a request for tax back must be sealed');
      const ask = await unseal(sealed, this.keys).catch(() => null) as unknown as TaxBackAsk | null;
      if (!ask) throw new AccordError('bad_request', 'the request is not sealed for us');
      return replyTo(this.keys, env, { type: MT_TAX_BACK, body: await this.serial(() => this.refund(ask, env.from)) as unknown as Json });
    } };
  }
  private serial<T>(f: () => Promise<T>): Promise<T> { const r = this.queue.then(f); this.queue = r.catch(() => {}); return r; }

  private async refund(ask: TaxBackAsk, from: Did): Promise<{ refunded: number; cm: string | null }> {
    const id = (x: unknown) => typeof x === 'string' ? this.party.client.proven(['pescrow', x]) as Promise<unknown> as Promise<PEscrow | null> : null;
    const [purchase, back] = await Promise.all([id(ask.purchase?.escrow), id(ask.back?.escrow)]);
    const line = purchase?.lines[ask.purchase.line]?.cm ?? '', withheld = await this.party.withheld(line);
    const r = checkTaxBack(ask, from, this.party.client.chain, purchase, back, withheld);
    if ('error' in r) throw new AccordError('forbidden', r.error);
    const to = ask.pay_to;
    if (!isDid(to?.did) || !isFieldHex(to.owner) || (to.view !== undefined && typeof to.view !== 'string')) throw new AccordError('bad_request', 'pay_to: a shielded address');
    const key = ask.back.cm, known = this.s.refunds[key];
    // asked again: the answer was lost on the way
    if (known) { if (known.line !== line) throw new AccordError('forbidden', 'this return has been counted for another purchase'); return this.pay(key); }
    const due = taxBackDue(r.row.rates, ask.purchase, this.s.lines[line] ?? {}, ask.parts);
    if (!due) throw new AccordError('forbidden', 'more has been returned than was bought');
    const rho = randomField();
    this.s.lines[line] = due.returned;
    this.s.refunds[key] = { line, amount: due.due, currency: withheld!.currency, pay_to: { did: to.did, owner: to.owner, ...(to.view ? { view: to.view } : {}) }, rho: hex(rho), cm: hex(noteCommitment(BigInt(due.due), assetField(withheld!.currency), unhex(to.owner), rho)), done: due.due === 0 };
    writeJson(this.file, this.s);                          // recorded before paying: a stop in between neither loses the refund nor repeats it
    return this.pay(key);
  }
  /** The note is fixed when the refund is recorded: if it is on the network, it has been paid. */
  private async pay(key: string): Promise<{ refunded: number; cm: string | null }> {
    const r = this.s.refunds[key]!;
    if (!r.done && !this.party.client.pool.outputs.some(o => o.cm === r.cm)) {
      const sent = await this.party.wallet.send(r.pay_to, r.amount, r.currency, undefined, r.rho);
      if (!sent.ok) throw new Error(`the refund is not paid yet: ${sent.error}`);
      this.log?.(`tax back: ${r.amount} ${r.currency}`);
    }
    if (!r.done) { r.done = true; writeJson(this.file, this.s); }
    return { refunded: r.amount, cm: r.amount ? r.cm : null };
  }
}
