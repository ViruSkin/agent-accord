// Пример: служба доставки — карточка, котировки по расстоянию, согласие с проверкой адреса.
import { AoxError, distanceM, unseal, isSealed, type Json, type Offer, type Quote, type Did } from 'aox-core';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { PROFILE, money, same, commercePlan, samePlan, checkArbiter, checkInsurance, checkParcel, type Parcel, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy } from '../commerce.ts';
import type { EscrowPlan, ArbiterFeeCap } from 'aox-core';
import { depositBond } from '../shop/shop-service.ts';

export interface CarrierOptions { ledgers: Did[]; arbiters: Did[]; require_arbiter?: boolean; arbiter_fee_cap?: ArbiterFeeCap; policy?: PlanPolicy; log?: (s: string) => void }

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
      if (!b?.from || !b?.to || !b.parcel) throw new AoxError('bad_request', '{ from: geo, to: geo, parcel, service? } — посылку считает магазин в своей котировке');
      const p = b.parcel;
      if (![p.weight_g, p.volume_cm3, p.max_side_mm].every(n => Number.isSafeInteger(n) && n > 0)) throw new AoxError('bad_request', 'parcel: вес, объём, сторона — целые > 0');
      // что можем везти: вес, габарит, хрупкое, хранение
      if (p.weight_g > card.max_weight_g) throw new AoxError('cannot_carry', `тяжелее ${card.max_weight_g / 1000} кг`);
      if (p.max_side_mm > card.max_side_mm) throw new AoxError('cannot_carry', `сторона больше ${card.max_side_mm} мм`);
      if (p.fragile && !card.fragile) throw new AoxError('cannot_carry', 'хрупкое не возим');
      if (p.storage !== 'ambient' && !(card.storage ?? ['ambient']).includes(p.storage)) throw new AoxError('cannot_carry', `нет режима ${p.storage}`);
      for (const [p, name] of [[b.from, 'откуда'], [b.to, 'куда']] as const)
        if (distanceM(card.zone.center, p) > card.zone.radius_m) throw new AoxError('out_of_zone', `точка «${name}» вне зоны обслуживания`);
      const service = b.service ?? 'standard';
      if (!card.services.includes(service)) throw new AoxError('bad_request', `нет услуги ${service}`);
      const d = distanceM(b.from, b.to);
      const km = Math.ceil(d / 1000);
      // цена: подача + километры (срочная — вдвое) + каждый начатый килограмм
      const price = card.base_price.amount + card.per_km.amount * km * (service === 'express' ? 2 : 1) + (card.per_kg?.amount ?? 0) * Math.ceil(p.weight_g / 1000);
      const eta = Math.max(1, Math.ceil((service === 'express' ? 1 : 3) + km / card.speed_kmh));
      if (p.max_hours && eta > p.max_hours) throw new AoxError('cannot_carry', `не успеем за ${p.max_hours} ч (нужно ${eta} ч)`);
      return { profile: PROFILE, ttlMs: 10 * 60_000, terms: { from: b.from, to: b.to, distance_m: d, service, price: money(price, card.base_price.currency) as unknown as Json, eta_hours: eta, parcel: p as unknown as Json, address_required: data.address_required,
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json } };
    },
    escrow(u) {
      const c = u.change;
      if (c.kind === 'opened') void depositBond(node, u, 'carrier', opts.log);
      if (c.kind === 'fact' && c.fact.event === 'handed_over') opts.log?.(`магазин передал заказ ${u.escrow.id} — можно забирать`);
      if (c.kind === 'payout' && c.to === node.did) opts.log?.(`выплачено нам: ${c.amount}`);
    },
    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (!ctx.roles.includes('carrier')) throw new AoxError('forbidden', 'в этом соглашении мы должны быть перевозчиком');
      const t = offer.terms as Body;
      const q = ctx.myQuotes.find(x => x.id === t.carrier_quote);
      if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
      const qt = q.terms as Body, del = t.delivery as Body;
      checkParcel(offer);
      if (!same(del?.price, qt.price) || !same((del?.from as Body)?.geo, qt.from)) throw new AoxError('forbidden', 'условия доставки не совпадают с котировкой');
      const fee = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      const plan = t.payment as unknown as EscrowPlan;
      if (!plan || !opts.ledgers.includes(plan.ledger)) throw new AoxError('forbidden', 'оплата должна идти через доверенный леджер');
      const goods = t.goods_max_total as unknown as Money, price = del.price as unknown as Money;
      const expect = commercePlan({ ledger: plan.ledger, ledger_url: plan.ledger_url ?? '', currency: price.currency, goods_max: goods.amount, delivery: price.amount, arbiter_fee: fee, insurance: checkInsurance(offer, fee), policy: opts.policy ?? DEFAULT_POLICY });
      if (!samePlan(plan, expect)) throw new AoxError('forbidden', 'план оплаты не соответствует профилю commerce/v0');
      if (!isSealed(t.address)) throw new AoxError('forbidden', 'адрес должен быть запечатан для перевозчика');
      let addr: Body;
      try { addr = await unseal(t.address, node.keys) as Body; } catch { throw new AoxError('forbidden', 'адрес не открывается нашим ключом'); }
      const missing = data.address_required.filter(k => !(k in addr));
      if (missing.length) throw new AoxError('forbidden', `в адресе не хватает: ${missing.join(', ')}`);
    },
  };
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { readFileSync } = await import('node:fs');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, file: { type: 'string' }, ledger: { type: 'string', multiple: true }, accreditor: { type: 'string', multiple: true } } });
  if (!o.ledger?.length || !o.accreditor?.length) { console.error('нужны --ledger <did> и --accreditor <did>=<url> (доверенные)'); process.exit(2); }
  const { TrustFeed } = await import('aox-core');
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const __node = await Node.open(o.data ?? 'data/carrier');
  const node = __node;
  // арбитры — все, кого сейчас аккредитовали доверенные аккредиторы (подписка на их журналы)
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const feed = new TrustFeed(node.keys, accreditors as Record<Did, string>);
  await feed.start();
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const data = JSON.parse(readFileSync(o.file ?? new URL('./carrier.json', import.meta.url).pathname, 'utf8')) as CarrierFile;
  const s = startServer(node, Number(o.port ?? 7500), o.host ?? '127.0.0.1', { behavior: carrierBehavior(node, data, { ledgers: o.ledger as Did[], arbiters, log: console.log }) });
  console.log(`служба доставки ${node.did} на http://${s.hostname}:${s.port}`);
}
