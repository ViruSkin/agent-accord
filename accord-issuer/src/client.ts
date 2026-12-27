// Сторона клиента: оплата со счёта в банке-эмитенте в момент сделки и вывод на счёт (spec 12 §Счёт у эмитента).
import { createEnvelope, request, HttpChannel, type Did } from 'accord-core';
import type { Party } from '../../accord-chain/src/index.ts';
import { MT_ISSUER_CASHED, MT_ISSUER_CASHOUT, MT_ISSUER_FUND, MT_ISSUER_FUNDED } from './bank.ts';

export interface IssuerRef { did: Did; url: string }

/** Выпустить из своего счёта в банке в свой закрытый кошелёк. */
export async function fundFromAccount(party: Party, bank: IssuerRef, amount: number, currency: string): Promise<{ tx: string }> {
  const env = createEnvelope(party.keys, { to: bank.did, type: MT_ISSUER_FUND, body: { amount, currency, to: party.wallet.address as never } });
  return (await request(new HttpChannel(bank.url), party.keys, env, MT_ISSUER_FUNDED)).body as { tx: string };
}

/** Платить со счёта: чего не хватает в кошельке для блокировки или залога, выпускается со счёта в момент операции. */
export function payFromAccount(party: Party, bank: IssuerRef) {
  party.funding = async (need, currency) => { await fundFromAccount(party, bank, need, currency); };
}

/** Вывести из кошелька на счёт: закрытое гашение у банка и секрет гашения — банку. */
export async function cashOut(party: Party, bank: IssuerRef, amount: number, currency: string): Promise<{ amount: number; currency: string }> {
  const r = await party.wallet.redeem(bank.did, amount, currency);
  if (!r.ok) throw new Error(`гашение не прошло: ${r.error}`);
  const env = createEnvelope(party.keys, { to: bank.did, type: MT_ISSUER_CASHOUT, body: { redemption: r.id, secret: r.secret } });
  return (await request(new HttpChannel(bank.url), party.keys, env, MT_ISSUER_CASHED)).body as { amount: number; currency: string };
}
