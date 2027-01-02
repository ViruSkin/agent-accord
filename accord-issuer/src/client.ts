// The client side: payment from an account at the issuing bank at the moment of a deal, and cash-out to the account (spec 12 §Issuer account).
import { createEnvelope, isSealed, request, seal, unseal, HttpChannel, type Did, type Json } from 'accord-core';
import { isSlip, type Party } from '../../accord-chain/src/index.ts';
import { MT_ISSUER_CASHED, MT_ISSUER_CASHOUT, MT_ISSUER_FUND, MT_ISSUER_FUNDED } from './bank.ts';

export interface IssuerRef { did: Did; url: string }

/** Mint from your account at the bank into your shielded wallet. */
export async function fundFromAccount(party: Party, bank: IssuerRef, amount: number, currency: string): Promise<{ tx: string }> {
  const env = createEnvelope(party.keys, { to: bank.did, type: MT_ISSUER_FUND, body: { amount, currency, to: party.wallet.address as never } });
  const r = (await request(new HttpChannel(bank.url), party.keys, env, MT_ISSUER_FUNDED)).body as { tx: string; sealed?: unknown };
  const slip = isSealed(r.sealed) ? await unseal(r.sealed, party.keys).catch(() => null) : null;
  if (isSlip(slip)) await party.receive(slip);
  return { tx: r.tx };
}

/** Pay from the account: whatever the wallet lacks for a lock or a deposit is minted from the account at the moment of the transaction. */
export function payFromAccount(party: Party, bank: IssuerRef) {
  party.funding = async (need, currency) => { await fundFromAccount(party, bank, need, currency); };
}

/** Cash out from the wallet to the account: a private redemption at the bank, and the redemption secret goes to the bank, sealed: whoever has it can claim the money. */
export async function cashOut(party: Party, bank: IssuerRef, amount: number, currency: string): Promise<{ amount: number; currency: string }> {
  const r = await party.wallet.redeem(bank.did, amount, currency, party.keys.did);
  if (!r.ok) throw new Error(`the redemption failed: ${r.error}`);
  const env = createEnvelope(party.keys, { to: bank.did, type: MT_ISSUER_CASHOUT, body: { sealed: await seal({ redemption: r.id, secret: r.secret }, [bank.did]) as unknown as Json } });
  return (await request(new HttpChannel(bank.url), party.keys, env, MT_ISSUER_CASHED)).body as { amount: number; currency: string };
}
