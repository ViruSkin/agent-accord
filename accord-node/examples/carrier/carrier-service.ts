// Пример: служба доставки — карточка, котировки по расстоянию, согласие с проверкой адреса, оплата через сеть.
// Цену доставки перевозчик запечатывает для покупателя; состав и цены товара он не видит.
import { AccordError, distanceM, unseal, isSealed, type Json, type Offer, type Quote, type Did, type HashId } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { PROFILE, PAYOUT, money, same, checkArbiter, checkInsurance, checkParcel, checkPayment, openPart, sealFor, type Parcel, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type ChainPayment } from '../commerce.ts';
import type { ArbiterFeeCap } from 'accord-core';
import { feeOf } from '../shop/shop-service.ts';

export interface CarrierOptions { chains: Did[]; arbiters: Did[]; require_arbiter?: boolean; arbiter_fee_cap?: ArbiterFeeCap; policy?: PlanPolicy; log?: (s: string) => void }

export interface CarrierFile { organization_claims: Record<string, Json>; disclose: string[]; card: Body; address_required: string[] }
type Geo = { lat_e6: number; lon_e6: number };

export async function publishCard(node: Node, indexer: Did, data: CarrierFile, schema = 'goods') {
  const sid = node.schema(indexer, schema).id;
  const last = (await node.log.list()).filter(r => r.type === 'commerce.carrier' && r.schema === sid).at(-1);
  if (last && same(last.body, data.card)) return 0;
  await node.publish(indexer, schema, 'commerce.carrier', data.card as Json);
  return 1;
}

export function carrierBehavior(node: Node, data: CarrierFile, opts: CarrierOptions): DealBehavior {
  const card = data.card as unknown as { zone: { center: Geo; radius_m: number }; base_price: Money; per_km: Money; per_kg?: Money; speed_kmh: number; services: string[];
    storage?: string[]; max_weight_g: number; max_side_mm: number; fragile?: boolean };
  return {
    async quote(req) {
      const b = req.body as { from?: Geo; to?: Geo; service?: string; parcel?: Parcel };
      if (!b?.from || !b?.to || !b.parcel) throw new AccordError('bad_request', '{ from: geo, to: geo, parcel, service? } — посылку считает магазин в своей котировке');
      const p = b.parcel;
      if (![p.weight_g, p.volume_cm3, p.max_side_mm].every(n => Number.isSafeInteger(n) && n > 0)) throw new AccordError('bad_request', 'parcel: вес, объём, сторона — целые > 0');
      // что можем везти: вес, габарит, хрупкое, хранение
      if (p.weight_g > card.max_weight_g) throw new AccordError('cannot_carry', `тяжелее ${card.max_weight_g / 1000} кг`);
      if (p.max_side_mm > card.max_side_mm) throw new AccordError('cannot_carry', `сторона больше ${card.max_side_mm} мм`);
      if (p.fragile && !card.fragile) throw new AccordError('cannot_carry', 'хрупкое не возим');
      if (p.storage !== 'ambient' && !(card.storage ?? ['ambient']).includes(p.storage)) throw new AccordError('cannot_carry', `нет режима ${p.storage}`);
      for (const [p, name] of [[b.from, 'откуда'], [b.to, 'куда']] as const)
        if (distanceM(card.zone.center, p) > card.zone.radius_m) throw new AccordError('out_of_zone', `точка «${name}» вне зоны обслуживания`);
      const service = b.service ?? 'standard';
      if (!card.services.includes(service)) throw new AccordError('bad_request', `нет услуги ${service}`);
      const d = distanceM(b.from, b.to);
      const km = Math.ceil(d / 1000);
      // цена: подача + километры (срочная — вдвое) + каждый начатый килограмм
      const price = card.base_price.amount + card.per_km.amount * km * (service === 'express' ? 2 : 1) + (card.per_kg?.amount ?? 0) * Math.ceil(p.weight_g / 1000);
      const eta = Math.max(1, Math.ceil((service === 'express' ? 1 : 3) + km / card.speed_kmh));
      if (p.max_hours && eta > p.max_hours) throw new AccordError('cannot_carry', `не успеем за ${p.max_hours} ч (нужно ${eta} ч)`);
      // цена — только покупателю (и нам)
      const sealedPrice = await sealFor({ price: money(price, card.base_price.currency) } as unknown as Json, [req.from, node.did]);
      return { profile: PROFILE, ttlMs: 10 * 60_000, terms: { from: b.from, to: b.to, distance_m: d, service, price: sealedPrice, eta_hours: eta, parcel: p as unknown as Json, address_required: data.address_required,
        deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json,
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json } };
    },
    async escrow(e: DealEvent) {
      // открытие нашей строки: сверяем с ценой из котировки и вносим залог-гарантию (плата арбитру)
      if (e.kind !== 'line' || !e.line?.opening || e.line.payout !== PAYOUT.carrier || e.line.opening.recipient.owner !== node.payTo().owner) return;
      const d = node.deals().deal(e.escrow as HashId);
      if (!d) return;
      const offer = d.agreement.offer, t = offer.terms as Body, p = t.payment as unknown as ChainPayment;
      const price = await openPart<{ price: Money }>((t.delivery as Body).price, node.keys);
      if (!price || e.line.opening.cap !== price.price.amount) { opts.log?.(`строка оплаты по ${e.escrow} не та — не забираем`); return; }
      opts.log?.(`оплата доставки по ${e.escrow} заблокирована для нас — можно забирать, когда магазин передаст`);
      const fee = feeOf(offer);
      if (fee !== null && p.pay_to.arbiter) {
        const r = await node.deposit(e.escrow as HashId, 'carrier', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter }]).catch(err => ({ ok: false, error: (err as Error).message }));
        opts.log?.(r.ok ? `залог-гарантия внесён: ${fee}` : `не удалось внести залог-гарантию: ${r.error}`);
      }
    },
    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (!ctx.roles.includes('carrier')) throw new AccordError('forbidden', 'в этом соглашении мы должны быть перевозчиком');
      const t = offer.terms as Body;
      const q = ctx.myQuotes.find(x => x.id === t.carrier_quote);
      if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
      const qt = q.terms as Body, del = t.delivery as Body;
      checkParcel(offer);
      const mine = await openPart<{ price: Money }>(qt.price, node.keys), theirs = await openPart<{ price: Money }>(del?.price, node.keys);
      if (!mine || !theirs || !same(theirs.price, mine.price) || !same((del?.from as Body)?.geo, qt.from)) throw new AccordError('forbidden', 'условия доставки не совпадают с котировкой');
      const fee = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      // страховку курьер проверяет только по участникам: её условия ему не открыты и не нужны
      await checkInsurance(offer, fee, null, null);
      const p = checkPayment(offer, { role: 'carrier', quote: q, chains: opts.chains, policy: opts.policy ?? DEFAULT_POLICY, arbiter: fee !== null, insurance: !!offer.roles.insurer });
      if (p.currency !== mine.price.currency) throw new AccordError('forbidden', 'валюта оплаты не та');
      if (!isSealed(t.address)) throw new AccordError('forbidden', 'адрес должен быть запечатан для перевозчика');
      let addr: Body;
      try { addr = await unseal(t.address, node.keys) as Body; } catch { throw new AccordError('forbidden', 'адрес не открывается нашим ключом'); }
      const missing = data.address_required.filter(k => !(k in addr));
      if (missing.length) throw new AccordError('forbidden', `в адресе не хватает: ${missing.join(', ')}`);
    },
  };
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { readFileSync } = await import('node:fs');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, file: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('нужны --chain <did сети>=<url узла> --chain-id <имя сети> и --accreditor <did>=<url> (доверенные)'); process.exit(2); }
  const { TrustFeed } = await import('accord-core');
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const __node = await Node.open(o.data ?? 'data/carrier');
  const node = __node;
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  // арбитры — все, кого сейчас аккредитовали доверенные аккредиторы (подписка на их журналы)
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const feed = new TrustFeed(node.keys, accreditors as Record<Did, string>);
  await feed.start();
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const data = JSON.parse(readFileSync(o.file ?? new URL('./carrier.json', import.meta.url).pathname, 'utf8')) as CarrierFile;
  const s = startServer(node, Number(o.port ?? 7500), o.host ?? '127.0.0.1', { behavior: carrierBehavior(node, data, { chains: [chainDid], arbiters, log: console.log }) });
  console.log(`служба доставки ${node.did} на http://${s.hostname}:${s.port}`);
}
