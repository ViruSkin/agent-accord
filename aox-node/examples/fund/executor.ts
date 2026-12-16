// Исполнитель подряда после сбора (профиль fund/v0, ADR 0089, перенос — ADR 0094): организация с паспортом. Даёт
// организатору ключ договора, адрес и паспорт; договоры, которые назвал организатор, берёт под наблюдение — деньги
// придут по факту «работа принята».
import { selectDisclosures, type Json } from 'aox-core';
import type { Node } from '../../src/node.ts';
import type { AwardData } from './profile.ts';

/** Что исполнитель сообщает организатору для award. */
export function executorOffer(node: Node, code: string): AwardData['executor'] {
  const c = node.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('у исполнителя нет паспорта');
  return { did: node.did, key: node.dealKey(`award:${code}`), pay_to: node.payTo(), credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) } as unknown as Json };
}
/** Договоры сбора — под наблюдение ключом договора: строки и выплаты придут событиями. */
export function watchContracts(node: Node, code: string, contracts: string[]) { for (const d of contracts) node.party!.bind(`award:${code}`, d); }
