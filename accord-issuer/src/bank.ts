// Issuer framework: client accounts and the path of money between an account and the Accord network (spec 12 §Issuer account, ADR 0102).
// - Payment from the account: at the moment of a lock or a deposit the client asks to mint the missing amount; the bank debits the account
//   and mints exactly that amount into the client's shielded wallet (shield.mint). The amount is open; the network does not see to whom.
// - Cash-out to the account: the client redeems at the bank privately (shield.redeem: the network does not name the holder) and presents
//   the redemption secret to the bank; the bank checks it against the claim on the network, credits the account and marks the payout on the network (redeem.paid).
// There is no polling: if the bank has not seen a redemption yet, it waits for it through the subscription to its own account on the network.
// Every operation is written to a journal on disk before money moves (operations.json in the party's directory): after a crash or an
// unknown answer of the network the operation is brought to an end by what the network shows, and never carried out twice.
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { AccordError, atTime, errorReply, isSealed, readJson, reconnectPause, replyTo, seal, serveParticipant, unseal, writeJson, type Did, type Envelope, type Json, type MessageHandler } from 'accord-core';
import { ChainClient, DEFAULT_PARAMS, redemptionClaim, txId, type NoteSlip, type Party, type ShieldedAddress, type Tx, type TxResult } from '../../accord-chain/src/index.ts';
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
  /** The network's validity period of a transaction (tx_ttl_ms in its genesis): a mint not accepted by then never will be. */
  tx_ttl_ms?: number;
  log?: (s: string) => void;
}

/**
 * An operation not finished yet, or a mint finished recently (against a repeat of the same envelope). A mint without tx has not been
 * sent; tx is what was sent: its id and note commitments, by which the network shows whether it was accepted.
 */
type Operation = { holder: Did; amount: number; currency: string } & (
  | { kind: 'fund'; tx?: { id: string; cm: string[]; at: number }; done_at?: number }
  | { kind: 'cashout'; redemption: string });
/** How much longer than the validity period we wait for a mint's outcome: the clocks and the last block. */
const TX_MARGIN_MS = 30_000;
/** Attempts to mark a payout on the network before leaving it until a restart. */
const PAID_ATTEMPTS = 20;
/** The network does not remember who a transaction belongs to: the operation being sent is known by the call it is sent from. */
const sending = new AsyncLocalStorage<(tx: Tx) => void>();

const posInt = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0;
const isAddress = (x: unknown): x is ShieldedAddress => !!x && typeof x === 'object' && typeof (x as ShieldedAddress).did === 'string' && typeof (x as ShieldedAddress).owner === 'string';

export class Issuer {
  private cashing = new Set<string>();
  private readonly file: string;
  private readonly ops: Map<string, Operation>;
  constructor(readonly party: Party, readonly accounts: Accounts, readonly opts: IssuerOptions) {
    this.file = join(party.dir, 'operations.json');
    this.ops = new Map(Object.entries(readJson<Record<string, Operation>>(this.file, {})));
    // a transaction becomes known before it is sent: written to the journal, it can be found on the network after any failure
    const send = party.client.sendTx.bind(party.client);
    party.client.sendTx = tx => { sending.getStore()?.(tx); return send(tx); };
    for (const [ref, op] of this.ops) if (!(op.kind === 'fund' && op.done_at)) void this.resume(ref, op).catch(e => this.failed(ref, e));
  }
  get did(): Did { return this.party.keys.did; }

  private get ttl() { return (this.opts.tx_ttl_ms ?? DEFAULT_PARAMS.tx_ttl_ms) + TX_MARGIN_MS; }
  private failed(ref: string, e: unknown) { console.error(`issuer: operation ${ref} is not finished:`, (e as Error).message); }
  private put(ref: string, op: Operation | null) {
    if (op) this.ops.set(ref, op); else this.ops.delete(ref);
    // an envelope this old is refused anyway
    for (const [k, x] of this.ops) if (x.kind === 'fund' && x.done_at && Date.now() - x.done_at > this.ttl) this.ops.delete(k);
    writeJson(this.file, Object.fromEntries(this.ops));
  }

  /** After a restart: a mint — by what the network shows; a cash-out — credit (idempotent) and mark. */
  private async resume(ref: string, op: Operation) {
    if (op.kind === 'cashout') { await this.accounts.credit(op.holder, op.amount, op.currency, ref); await this.markPaid(ref, op); return; }
    await this.settle(ref, op, op.tx ? this.outcome(op.tx) : Promise.resolve(false));
  }

  /** Payment from the account: debit and mint into the client's wallet. If the network did not accept the mint, return the money to the account. */
  async fund(holder: Did, o: { amount: number; currency: string; to: ShieldedAddress }, id: string): Promise<{ tx: string; slip?: NoteSlip }> {
    if (!posInt(o.amount)) throw new AccordError('bad_request', 'amount: an integer > 0');
    if (!this.opts.currencies.includes(o.currency)) throw new AccordError('bad_request', `we do not issue ${o.currency}`);
    if (this.opts.max_fund !== undefined && o.amount > this.opts.max_fund) throw new AccordError('limit', `the mint exceeds ${this.opts.max_fund}`);
    if (!isAddress(o.to)) throw new AccordError('bad_request', 'to: a shielded address');
    // the client chooses the envelope id: with its did in the reference it can only repeat its own operation
    const ref = `fund:${holder}:${id}`;
    if (this.ops.has(ref) || await this.accounts.has(ref)) throw new AccordError('conflict', 'this payment has already been accepted');
    const op: Operation & { kind: 'fund' } = { kind: 'fund', holder, amount: o.amount, currency: o.currency };
    this.put(ref, op);
    let debited = false;
    try { debited = await this.accounts.debit(holder, o.amount, o.currency, ref); } finally { if (!debited) this.put(ref, null); }
    if (!debited) throw new AccordError('insufficient_funds', 'insufficient funds in the account');
    let r: (TxResult & { slip?: NoteSlip }) | undefined, error: unknown;
    try {
      // the answer may never come if the network dropped the transaction: no longer than its validity period
      let late!: () => void;
      const expired = new Promise<never>((_, no) => { late = atTime(Date.now() + this.ttl, () => no(new Error('no answer from the network'))); });
      const minted = sending.run(tx => { op.tx = { id: txId(tx), cm: (tx.body as { inputs: { cm: string[] } }).inputs.cm, at: tx.at }; this.put(ref, op); },
        () => this.party.wallet.mintTo(o.to, o.amount, o.currency));
      try { r = await Promise.race([minted, expired]); } finally { late(); }
    } catch (e) { error = e; }
    // refused by the node or never sent — the outcome is known; a failure after sending says nothing about it
    const known = r ? Promise.resolve(r.ok) : op.tx ? this.outcome(op.tx) : Promise.resolve(false);
    const settled = this.settle(ref, op, known);
    if (!r && op.tx) {
      void settled.catch(e => this.failed(ref, e));
      throw new AccordError('chain', `the outcome of the mint is not known yet (${(error as Error).message}): if the network has not accepted it, the money returns to the account`);
    }
    if (!(await settled)) throw new AccordError('chain', `the mint failed: ${r?.error ?? (error as Error).message}`);
    this.opts.log?.(`mint from account: ${o.amount} ${o.currency}`);
    return { tx: r!.id, ...(r!.slip ? { slip: r!.slip } : {}) };
  }

  private async settle(ref: string, op: Operation & { kind: 'fund' }, minted: Promise<boolean>): Promise<boolean> {
    const ok = await minted;
    if (ok) this.put(ref, { ...op, done_at: Date.now() });
    else {
      if (await this.accounts.has(ref)) await this.accounts.credit(op.holder, op.amount, op.currency, ref + ':back');
      this.put(ref, null);
    }
    return ok;
  }

  /**
   * Whether the network accepted the mint: its event (after a broken connection the node resends the missed ones), and if there was
   * none until the end of the validity period — whether its notes are in a fresh snapshot: later it cannot be accepted.
   */
  private async outcome(tx: { id: string; cm: string[]; at: number }): Promise<boolean> {
    const c = this.party.client;
    const seen = await new Promise<boolean | null>(res => {
      const end = (v: boolean | null) => { off(); cancel(); res(v); };
      const off = c.on(e => { if (e.kind === 'tx' && e.id === tx.id) end(!!e.ok); });
      const cancel = atTime(tx.at + this.ttl, () => end(null));
    });
    if (seen !== null) return seen;
    for (let n = 1; ; n++) {
      try {
        const now = await ChainClient.connect(c.url, c.keys, c.chain);
        now.close();
        return now.pool.outputs.some(x => tx.cm.includes(x.cm));
      } catch { await new Promise(r => setTimeout(r, reconnectPause(n))); }   // the node is unavailable: only the connection is retried
    }
  }

  /** Cash-out to the account: a redemption on the network + the secret → credit the account and mark the payout. */
  async cashOut(holder: Did, o: { redemption: string; secret: string }): Promise<{ amount: number; currency: string }> {
    if (typeof o?.redemption !== 'string' || typeof o.secret !== 'string' || !/^[0-9a-f]{64}$/.test(o.secret)) throw new AccordError('bad_request', '{ redemption, secret }');
    if (this.cashing.has(o.redemption)) throw new AccordError('conflict', 'this redemption is already being cashed out');
    this.cashing.add(o.redemption);
    const ref = `cashout:${o.redemption}`;
    try {
      const r = await this.redemption(o.redemption);
      if (!r) throw new AccordError('not_found', 'we have no such redemption');
      // credited but not marked on the network yet counts as paid out too
      if (r.paid_at !== null || this.ops.has(ref) || await this.accounts.has(ref)) throw new AccordError('conflict', 'already paid out');
      if (!r.claim || r.claim !== redemptionClaim(Buffer.from(o.secret, 'hex'), holder)) throw new AccordError('forbidden', 'the secret does not belong to this redemption and its holder');
      const op: Operation & { kind: 'cashout' } = { kind: 'cashout', holder, amount: r.amount, currency: r.currency, redemption: o.redemption };
      this.put(ref, op);
      try { await this.accounts.credit(holder, r.amount, r.currency, ref); } catch (e) { this.put(ref, null); throw e; }
      // the client has the money: the mark on the network is our own business and does not hold up the answer
      void this.markPaid(ref, op).catch(e => this.failed(ref, e));
      this.opts.log?.(`cash-out to account: ${r.amount} ${r.currency}`);
      return { amount: r.amount, currency: r.currency };
    } finally { this.cashing.delete(o.redemption); }
  }

  /** Mark the payout on the network; a failed delivery is repeated after a growing pause, and once more after a restart. */
  private async markPaid(ref: string, op: Operation & { kind: 'cashout' }) {
    const paid = () => !!this.party.client.account?.redemptions.find(x => x.id === op.redemption)?.paid_at;
    for (let n = 1; !paid(); n++) {
      let error: string | null;
      try { error = (await this.party.client.send('redeem.paid', { id: op.redemption })).error; } catch (e) { error = (e as Error).message; }
      if (error === null || paid()) break;
      if (n >= PAID_ATTEMPTS) throw new Error(`redeem.paid: ${error}`);
      await new Promise(r => setTimeout(r, reconnectPause(n)));
    }
    this.put(ref, null);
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

  /** The secret comes only sealed for us. */
  private async opened(body: unknown): Promise<{ redemption: string; secret: string }> {
    const s = (body as { sealed?: unknown } | null)?.sealed;
    if (!isSealed(s)) throw new AccordError('bad_request', 'sealed: { redemption, secret } sealed for the bank');
    try { return await unseal(s, this.party.keys) as never; } catch { throw new AccordError('bad_request', 'sealed: does not open with our key'); }
  }

  handlers(): Record<string, MessageHandler> {
    const wrap = (fn: (env: Envelope) => Promise<Envelope>): MessageHandler => async env => {
      try { return await fn(env); } catch (e) { if (e instanceof AccordError) return errorReply(this.party.keys, env, e.code, e.detail); throw e; }
    };
    return {
      [MT_ISSUER_FUND]: wrap(async env => {
        const { tx, slip } = await this.fund(env.from, env.body as never, env.id);
        return replyTo(this.party.keys, env, { type: MT_ISSUER_FUNDED, body: { tx, ...(slip ? { sealed: await seal(slip as unknown as Json, [env.from]) as unknown as Json } : {}) } });
      }),
      [MT_ISSUER_CASHOUT]: wrap(async env => replyTo(this.party.keys, env, { type: MT_ISSUER_CASHED, body: await this.cashOut(env.from, await this.opened(env.body)) })),
    };
  }
}

/** The issuer service: payment from the account and cash-out to the account by client envelopes. */
export function issuerServe(issuer: Issuer, port: number, hostname = '127.0.0.1', name = 'Accord issuer') {
  return serveParticipant({ keys: issuer.party.keys, handlers: issuer.handlers(), info: { role: 'issuer', name }, port, hostname });
}
