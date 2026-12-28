// Issuer framework: client accounts and the path of money between an account and the Accord network (spec 12 §Issuer account, ADR 0102).
// - Payment from the account: at the moment of a lock or a deposit the client asks to mint the missing amount; the bank debits the account
//   and mints exactly that amount into the client's shielded wallet (shield.mint). The amount is open; the network does not see to whom.
// - Cash-out to the account: the client redeems at the bank privately (shield.redeem: the network does not name the holder) and presents
//   the redemption secret to the bank; the bank checks it against the claim on the network, credits the account and marks the payout on the network (redeem.paid).
// There is no polling: if the bank has not seen a redemption yet, it waits for it through the subscription to its own account on the network.
import { createHash } from 'node:crypto';
import { AccordError, errorReply, replyTo, serveParticipant, type Did, type Envelope, type MessageHandler } from 'accord-core';
import type { Party, ShieldedAddress } from '../../accord-chain/src/index.ts';
import type { Accounts } from './accounts.ts';

export const MT_ISSUER_FUND = 'issuer.fund';
export const MT_ISSUER_FUNDED = 'issuer.funded';
export const MT_ISSUER_CASHOUT = 'issuer.cashout';
export const MT_ISSUER_CASHED = 'issuer.cashed';

export interface IssuerOptions {
  /** Currencies the bank issues (ISO 4217 codes). */
  currencies: string[];
  /** The largest amount of a single mint from an account. */
  max_fund?: number;
  /** How long to wait for a redemption presented by the client to reach us through the subscription (a one-off time limit). */
  redemption_wait_ms?: number;
  log?: (s: string) => void;
}

const posInt = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0;
const isAddress = (x: unknown): x is ShieldedAddress => !!x && typeof x === 'object' && typeof (x as ShieldedAddress).did === 'string' && typeof (x as ShieldedAddress).owner === 'string';

export class Issuer {
  private cashing = new Set<string>();
  constructor(readonly party: Party, readonly accounts: Accounts, readonly opts: IssuerOptions) {}
  get did(): Did { return this.party.keys.did; }

  /** Payment from the account: debit and mint into the client's wallet. If the mint fails, return the money to the account. */
  async fund(holder: Did, o: { amount: number; currency: string; to: ShieldedAddress }, ref: string): Promise<{ tx: string }> {
    if (!posInt(o.amount)) throw new AccordError('bad_request', 'amount: an integer > 0');
    if (!this.opts.currencies.includes(o.currency)) throw new AccordError('bad_request', `we do not issue ${o.currency}`);
    if (this.opts.max_fund !== undefined && o.amount > this.opts.max_fund) throw new AccordError('limit', `the mint exceeds ${this.opts.max_fund}`);
    if (!isAddress(o.to)) throw new AccordError('bad_request', 'to: a shielded address');
    if (!(await this.accounts.debit(holder, o.amount, o.currency, ref))) throw new AccordError('insufficient_funds', 'insufficient funds in the account');
    const r = await this.party.wallet.mintTo(o.to, o.amount, o.currency);
    if (!r.ok) { await this.accounts.credit(holder, o.amount, o.currency, ref + ':back'); throw new AccordError('chain', `the mint failed: ${r.error}`); }
    this.opts.log?.(`mint from account: ${o.amount} ${o.currency}`);
    return { tx: r.id };
  }

  /** Cash-out to the account: a redemption on the network + the secret → credit the account and mark the payout. */
  async cashOut(holder: Did, o: { redemption: string; secret: string }): Promise<{ amount: number; currency: string }> {
    if (typeof o.redemption !== 'string' || typeof o.secret !== 'string' || !/^[0-9a-f]{64}$/.test(o.secret)) throw new AccordError('bad_request', '{ redemption, secret }');
    if (this.cashing.has(o.redemption)) throw new AccordError('conflict', 'this redemption is already being cashed out');
    this.cashing.add(o.redemption);
    try {
      const r = await this.redemption(o.redemption);
      if (!r) throw new AccordError('not_found', 'we have no such redemption');
      if (r.paid_at !== null) throw new AccordError('conflict', 'already paid out');
      if (createHash('sha256').update(Buffer.from(o.secret, 'hex')).digest('hex') !== r.claim) throw new AccordError('forbidden', 'the secret does not belong to this redemption');
      await this.accounts.credit(holder, r.amount, r.currency, o.redemption);
      await this.party.client.must('redeem.paid', { id: o.redemption });
      this.opts.log?.(`cash-out to account: ${r.amount} ${r.currency}`);
      return { amount: r.amount, currency: r.currency };
    } finally { this.cashing.delete(o.redemption); }
  }

  /** A redemption from our account on the network; if it has not arrived yet, wait for the event (no longer than the one-off time limit). */
  private redemption(id: string) {
    const find = () => this.party.client.account?.redemptions.find(x => x.id === id && x.issuer === this.did);
    const hit = find();
    if (hit) return Promise.resolve(hit);
    return new Promise<ReturnType<typeof find>>(res => {
      const off = this.party.client.on(e => { if (e.kind === 'redemption' && e.id === id) { const x = find(); if (x) { off(); clearTimeout(t); res(x); } } });
      const t = setTimeout(() => { off(); res(find()); }, this.opts.redemption_wait_ms ?? 10_000);
    });
  }

  handlers(): Record<string, MessageHandler> {
    const wrap = (fn: (env: Envelope) => Promise<Envelope>): MessageHandler => async env => {
      try { return await fn(env); } catch (e) { if (e instanceof AccordError) return errorReply(this.party.keys, env, e.code, e.detail); throw e; }
    };
    return {
      [MT_ISSUER_FUND]: wrap(async env => replyTo(this.party.keys, env, { type: MT_ISSUER_FUNDED, body: await this.fund(env.from, env.body as never, env.id) })),
      [MT_ISSUER_CASHOUT]: wrap(async env => replyTo(this.party.keys, env, { type: MT_ISSUER_CASHED, body: await this.cashOut(env.from, env.body as never) })),
    };
  }
}

/** The issuer service: payment from the account and cash-out to the account by client envelopes. */
export function issuerServe(issuer: Issuer, port: number, hostname = '127.0.0.1', name = 'Accord issuer') {
  return serveParticipant({ keys: issuer.party.keys, handlers: issuer.handlers(), info: { role: 'issuer', name }, port, hostname });
}
