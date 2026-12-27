// Пример: аптека — магазин торговли (commerce/v1), у которого часть позиций продаётся только по рецепту.
// Рецепт — документ пациента (ADR 0014): аптека видит назначенное лекарство и количество, но не диагноз;
// перед выдачей гасит рецепт в сети — второй раз его не примет ни одна аптека.
import { TrustFeed, type Did } from 'accord-core';
import { Node, startServer } from '../../src/index.ts';
import { shopBehavior, type ShopOptions } from '../shop/shop-service.ts';
import { rxAccept } from './policy.ts';

/** Поведение аптеки: магазин с самовывозом и проверкой рецептов. */
export function pharmacyBehavior(node: Node, o: Omit<ShopOptions, 'documents'> & { feed: TrustFeed; healthRegistries: Did[] }) {
  const { feed, healthRegistries, ...shop } = o;
  return shopBehavior(node, { fulfillment: ['delivery', 'pickup'], ...shop, documents: { view: feed.view, accept: rxAccept(healthRegistries) } });
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, registry: { type: 'string', multiple: true } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length || !o.registry?.length) { console.error('нужны --chain <did сети>=<url узла> --chain-id <имя> --accreditor <did>=<url> и --registry <did реестра лицензий>'); process.exit(2); }
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const node = await Node.open(o.data ?? 'data/pharmacy');
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>;
  // подписка и на журналы верификаторов: отзыв лицензии врача виден в момент отзыва
  const feed = new TrustFeed(node.keys, accreditors, { verifiers: true });
  await feed.start();
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const s = startServer(node, Number(o.port ?? 7450), o.host ?? '127.0.0.1', { behavior: pharmacyBehavior(node, { chains: [chainDid], arbiters, feed, healthRegistries: o.registry as Did[], log: console.log }) });
  console.log(`аптека ${node.did} на http://${s.hostname}:${s.port}`);
}
