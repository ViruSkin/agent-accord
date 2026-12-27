// Отчёт организации о своих оборотах (spec 11 §Отчёт об оборотах): получатель называет свои выплаты из закрытых
// сделок — сделку, строку, сумму и случайное записи выплаты. Налоговая сверяет каждую с состоянием сети по доказательству
// листа: строку забрали по выплате, запись выплаты — на этого владельца и на эту сумму. Покупателей в отчёте нет:
// запись выплаты содержит только сумму, валюту, владельца-получателя и случайное.
import { canonicalBytes, concat, utf8, signBytes, verifyBytes, toB64u, fromB64u, type Did, type Json, type KeyPair } from 'accord-core';
import { assetField, hex, noteCommitment, unhex } from './zk.ts';
import { provenState } from './client.ts';
import type { Party } from './party.ts';
import type { PEscrow } from './state.ts';

export interface TurnoverItem { escrow: string; line: number; value: number; rho: string }
export interface TurnoverReport {
  v: 0; chain: string; org: Did;
  /** Владелец закрытого кошелька организации: записи выплат — на него. */
  owner: string;
  currency: string;
  /** Период по времени сети: [from, to). */
  from: number; to: number;
  total: number; items: TurnoverItem[];
  at: number; sig: string;
}
const DOMAIN = utf8('accord/turnover/v0\n');
const bytes = (r: Omit<TurnoverReport, 'sig'>) => concat(DOMAIN, canonicalBytes(r as unknown as Json));
export function signTurnover(keys: KeyPair, r: Omit<TurnoverReport, 'sig' | 'v' | 'org' | 'at'>): TurnoverReport {
  const body = { v: 0 as const, org: keys.did, at: Date.now(), ...r };
  return { ...body, sig: toB64u(signBytes(keys, bytes(body))) };
}

export interface Trust { chain: string; validators: Did[] }
const pescrow = async (url: string, id: string, trust: Trust) => (await provenState(url, ['pescrow', id], trust)).value as unknown as PEscrow | null;

/** Собрать отчёт за период: выплаты стороне из её сделок, забранные в этот период, в одной валюте. */
export async function buildTurnoverReport(party: Party, o: { currency: string; from: number; to: number; trust: Trust }): Promise<TurnoverReport> {
  const items: TurnoverItem[] = [];
  for (const id of party.dealIds()) {
    const e = await pescrow(party.client.url, id, o.trust);
    if (!e) continue;
    e.lines.forEach((l, i) => {
      if (l.state !== 'claimed' || l.mode !== 0 || !l.pay || l.at === null || l.at < o.from || l.at >= o.to) return;
      const n = party.wallet.noteOf(l.pay);
      if (n && n.currency === o.currency && n.value > 0) items.push({ escrow: id, line: i, value: n.value, rho: hex(n.rho) });
    });
  }
  return signTurnover(party.keys, { chain: o.trust.chain, owner: party.wallet.address.owner, currency: o.currency, from: o.from, to: o.to,
    total: items.reduce((s, x) => s + x.value, 0), items });
}

/**
 * Проверить отчёт: подпись организации; каждая выплата — в состоянии сети (кворум валидаторов): строка забрана по
 * выплате в этот период, запись выплаты = H(сумма, валюта, владелец, случайное); без повторов; итог — сумма строк.
 * Полноту отчёт не доказывает: недоплату находит выборочная проверка по ордеру (копии для аудита называют получателя).
 */
export async function verifyTurnoverReport(r: TurnoverReport, o: { chainUrl: string; trust: Trust }): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  const { sig, ...body } = r;
  let sigOk = false;
  try { sigOk = verifyBytes(r.org, fromB64u(sig), bytes(body)); } catch { sigOk = false; }
  if (!sigOk) return { ok: false, errors: ['подпись организации не сходится'] };
  if (r.chain !== o.trust.chain) errors.push('отчёт о другой сети');
  const seen = new Set<string>();
  const cache = new Map<string, PEscrow | null>();
  let sum = 0;
  for (const it of r.items) {
    const k = `${it.escrow}#${it.line}`;
    if (seen.has(k)) { errors.push(`${k}: выплата указана дважды`); continue; }
    seen.add(k);
    if (!cache.has(it.escrow)) cache.set(it.escrow, await pescrow(o.chainUrl, it.escrow, o.trust).catch(() => null));
    const l = cache.get(it.escrow)?.lines[it.line];
    if (!l) { errors.push(`${k}: нет такой строки в сети`); continue; }
    if (l.state !== 'claimed' || l.mode !== 0 || !l.pay) { errors.push(`${k}: строку не забрали по выплате`); continue; }
    if (l.at === null || l.at < r.from || l.at >= r.to) errors.push(`${k}: выплата не в этом периоде`);
    let cm = '';
    try { cm = hex(noteCommitment(BigInt(it.value), assetField(r.currency), unhex(r.owner), unhex(it.rho))); } catch { cm = ''; }
    if (cm !== l.pay) errors.push(`${k}: запись выплаты не сходится с суммой и владельцем`);
    sum += it.value;
  }
  if (sum !== r.total) errors.push(`итог ${r.total} не равен сумме строк ${sum}`);
  return { ok: errors.length === 0, errors };
}
