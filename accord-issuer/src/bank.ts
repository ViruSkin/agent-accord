// Фреймворк эмитента: счета клиентов и путь денег между счётом и сетью Accord (spec 12 §Счёт у эмитента, ADR 0102).
// - Оплата со счёта: клиент в момент блокировки или залога просит выпустить недостающее; банк списывает со счёта
//   и выпускает ровно эту сумму в закрытый кошелёк клиента (shield.mint). Сумма открыта, кому — сеть не видит.
// - Вывод на счёт: клиент гасит у банка закрыто (shield.redeem: в сети держатель не назван) и предъявляет банку
//   секрет гашения; банк сверяет его с claim из сети, зачисляет на счёт и отмечает выплату в сети (redeem.paid).
// Опроса нет: гашение, которое банк ещё не видел, он ждёт по подписке на свой счёт в сети.
import { createHash } from 'node:crypto';
import { AccordError, errorReply, replyTo, serveParticipant, type Did, type Envelope, type MessageHandler } from 'accord-core';
import type { Party, ShieldedAddress } from '../../accord-chain/src/index.ts';
import type { Accounts } from './accounts.ts';

export const MT_ISSUER_FUND = 'issuer.fund';
export const MT_ISSUER_FUNDED = 'issuer.funded';
export const MT_ISSUER_CASHOUT = 'issuer.cashout';
export const MT_ISSUER_CASHED = 'issuer.cashed';

export interface IssuerOptions {
  /** Валюты, которые банк выпускает (коды ISO 4217). */
  currencies: string[];
  /** Наибольшая сумма одного выпуска со счёта. */
  max_fund?: number;
  /** Сколько ждать, пока гашение, предъявленное клиентом, дойдёт до нас по подписке (разовый срок). */
  redemption_wait_ms?: number;
  log?: (s: string) => void;
}

const posInt = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0;
const isAddress = (x: unknown): x is ShieldedAddress => !!x && typeof x === 'object' && typeof (x as ShieldedAddress).did === 'string' && typeof (x as ShieldedAddress).owner === 'string';

export class Issuer {
  private cashing = new Set<string>();
  constructor(readonly party: Party, readonly accounts: Accounts, readonly opts: IssuerOptions) {}
  get did(): Did { return this.party.keys.did; }

  /** Оплата со счёта: списать и выпустить в кошелёк клиента. Не вышло выпустить — вернуть на счёт. */
  async fund(holder: Did, o: { amount: number; currency: string; to: ShieldedAddress }, ref: string): Promise<{ tx: string }> {
    if (!posInt(o.amount)) throw new AccordError('bad_request', 'amount: целое > 0');
    if (!this.opts.currencies.includes(o.currency)) throw new AccordError('bad_request', `не выпускаем ${o.currency}`);
    if (this.opts.max_fund !== undefined && o.amount > this.opts.max_fund) throw new AccordError('limit', `выпуск больше ${this.opts.max_fund}`);
    if (!isAddress(o.to)) throw new AccordError('bad_request', 'to: закрытый адрес');
    if (!(await this.accounts.debit(holder, o.amount, o.currency, ref))) throw new AccordError('insufficient_funds', 'на счёте не хватает');
    const r = await this.party.wallet.mintTo(o.to, o.amount, o.currency);
    if (!r.ok) { await this.accounts.credit(holder, o.amount, o.currency, ref + ':back'); throw new AccordError('chain', `выпуск не прошёл: ${r.error}`); }
    this.opts.log?.(`выпуск со счёта: ${o.amount} ${o.currency}`);
    return { tx: r.id };
  }

  /** Вывод на счёт: гашение в сети + секрет → зачислить на счёт и отметить выплату. */
  async cashOut(holder: Did, o: { redemption: string; secret: string }): Promise<{ amount: number; currency: string }> {
    if (typeof o.redemption !== 'string' || typeof o.secret !== 'string' || !/^[0-9a-f]{64}$/.test(o.secret)) throw new AccordError('bad_request', '{ redemption, secret }');
    if (this.cashing.has(o.redemption)) throw new AccordError('conflict', 'это гашение уже выводится');
    this.cashing.add(o.redemption);
    try {
      const r = await this.redemption(o.redemption);
      if (!r) throw new AccordError('not_found', 'нет такого гашения у нас');
      if (r.paid_at !== null) throw new AccordError('conflict', 'уже выплачено');
      if (createHash('sha256').update(Buffer.from(o.secret, 'hex')).digest('hex') !== r.claim) throw new AccordError('forbidden', 'секрет не от этого гашения');
      await this.accounts.credit(holder, r.amount, r.currency, o.redemption);
      await this.party.client.must('redeem.paid', { id: o.redemption });
      this.opts.log?.(`вывод на счёт: ${r.amount} ${r.currency}`);
      return { amount: r.amount, currency: r.currency };
    } finally { this.cashing.delete(o.redemption); }
  }

  /** Гашение из нашего счёта в сети; ещё не дошло — дождаться события (не дольше разового срока). */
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

/** Служба эмитента: оплата со счёта и вывод на счёт по конвертам клиентов. */
export function issuerServe(issuer: Issuer, port: number, hostname = '127.0.0.1', name = 'Эмитент Accord') {
  return serveParticipant({ keys: issuer.party.keys, handlers: issuer.handlers(), info: { role: 'issuer', name }, port, hostname });
}
