// Example: a carrier — profile, quotes by distance, acceptance with an address check, payment through the network.
// The carrier seals the delivery price for the buyer; it does not see the contents and prices of the goods.
import { AccordError, distanceM, unseal, isSealed, type Json, type Offer, type Quote, type Did, type HashId, type ProximityLink, type TrustView } from 'accord-core';
import { seatOf, type DealEvent } from '../../../accord-chain/src/index.ts';
import { Node, startServer, type DealBehavior } from '../../src/index.ts';
import { PROFILE, RETURN_COURIER_PROFILE, checkCourierReturn, type CourierReturnRules, PAYOUT, money, same, checkArbiter, checkInsurance, checkParcel, checkPayment, openPart, sealFor, type Parcel, DEFAULT_POLICY, DEFAULT_FEE_CAP, type Body, type Money, type PlanPolicy, type ChainPayment } from '../commerce.ts';
import type { ArbiterFeeCap } from 'accord-core';

export interface CarrierOptions {
  /** Carry for representatives by power of attorney (ADR 0096): whose passports we trust. */
  trust?: () => TrustView; chains: Did[]; arbiters: Did[]; require_arbiter?: boolean; arbiter_fee_cap?: ArbiterFeeCap; policy?: PlanPolicy;
  /** Returns to a shop (ADR 0159): the least time we need for the carriage; by default — the time from our quote. */ min_carry_ms?: number; log?: (s: string) => void }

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
  const checkAddress = async (t: Body) => {
    if (!isSealed(t.address)) throw new AccordError('forbidden', 'the address must be sealed for the carrier');
    let addr: Body;
    try { addr = await unseal(t.address, node.keys) as Body; } catch { throw new AccordError('forbidden', 'the address does not open with our key'); }
    const missing = data.address_required.filter(k => !(k in addr));
    if (missing.length) throw new AccordError('forbidden', `missing in the address: ${missing.join(', ')}`);
  };
  return {
    ...(opts.trust ? { powers: node.powerCheck(opts.trust) } : {}),
    async quote(req) {
      const b = req.body as { from?: Geo; to?: Geo; service?: string; parcel?: Parcel; to_shop?: boolean };
      if (!b?.from || !b?.to || !b.parcel) throw new AccordError('bad_request', '{ from: geo, to: geo, parcel, service? } — the shop calculates the parcel in its quote');
      const p = b.parcel;
      if (![p.weight_g, p.volume_cm3, p.max_side_mm].every(n => Number.isSafeInteger(n) && n > 0)) throw new AccordError('bad_request', 'parcel: weight, volume, side — integers > 0');
      // what we can carry: weight, dimensions, fragile, storage
      if (p.weight_g > card.max_weight_g) throw new AccordError('cannot_carry', `heavier than ${card.max_weight_g / 1000} kg`);
      if (p.max_side_mm > card.max_side_mm) throw new AccordError('cannot_carry', `side longer than ${card.max_side_mm} mm`);
      if (p.fragile && !card.fragile) throw new AccordError('cannot_carry', 'we do not carry fragile goods');
      if (p.storage !== 'ambient' && !(card.storage ?? ['ambient']).includes(p.storage)) throw new AccordError('cannot_carry', `no storage mode ${p.storage}`);
      for (const [p, name] of [[b.from, 'from'], [b.to, 'to']] as const)
        if (distanceM(card.zone.center, p) > card.zone.radius_m) throw new AccordError('out_of_zone', `point "${name}" is outside the service zone`);
      const service = b.service ?? 'standard';
      if (!card.services.includes(service)) throw new AccordError('bad_request', `no service ${service}`);
      const d = distanceM(b.from, b.to);
      const km = Math.ceil(d / 1000);
      // price: base fee + kilometres (express — double) + each started kilogram
      const price = card.base_price.amount + card.per_km.amount * km * (service === 'express' ? 2 : 1) + (card.per_kg?.amount ?? 0) * Math.ceil(p.weight_g / 1000);
      const eta = Math.max(1, Math.ceil((service === 'express' ? 1 : 3) + km / card.speed_kmh));
      if (p.max_hours && eta > p.max_hours) throw new AccordError('cannot_carry', `cannot make it in ${p.max_hours} h (${eta} h needed)`);
      // the price is only for the buyer (and us)
      const sealedPrice = await sealFor({ price: money(price, card.base_price.currency) } as unknown as Json, [req.from, node.did]);
      return { profile: b.to_shop === true ? RETURN_COURIER_PROFILE : PROFILE, ttlMs: 10 * 60_000, terms: { from: b.from, to: b.to, distance_m: d, service, price: sealedPrice, eta_hours: eta, parcel: p as unknown as Json, address_required: data.address_required,
        deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json,
        arbiters: opts.arbiters as unknown as Json, require_arbiter: opts.require_arbiter ?? false, arbiter_fee_cap: (opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as Json } };
    },
    replay: true,
    async escrow(e: DealEvent) {
      // opening of our line: check it against the price in the quote and make the guarantee deposit (the arbiter's fee)
      if (e.kind !== 'line' || !e.line?.opening || e.line.payout !== PAYOUT.carrier || !node.paysUs(e.line.opening.recipient.owner)) return;
      const d = node.deals().deal(e.escrow as HashId);
      if (!d) return;
      const offer = d.agreement.offer, t = offer.terms as Body, p = t.payment as unknown as ChainPayment;
      const price = await openPart<{ price: Money }>((t.delivery as Body).price, node.keys);
      if (!price || e.line.opening.cap !== price.price.amount) { opts.log?.(`the payment line for ${e.escrow} is wrong — not picking up`); return; }
      opts.log?.(`the delivery payment for ${e.escrow} is locked for us — can pick up when the shop hands over`);
      const seat = seatOf(offer);
      if (seat && !node.hasLine(e.escrow, PAYOUT.arbiter, 'carrier')) {
        const r = await node.deposit(e.escrow as HashId, 'carrier', p.currency, [{ payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }]).catch(err => ({ ok: false, error: (err as Error).message }));
        opts.log?.(r.ok ? `guarantee deposit made: ${seat.fee.amount}` : `failed to make the guarantee deposit: ${r.error}`);
      }
    },
    async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
      if (!ctx.roles.includes('carrier')) throw new AccordError('forbidden', 'we must be the carrier in this agreement');
      const t = offer.terms as Body;
      const q = ctx.myQuotes.find(x => x.id === t.carrier_quote);
      if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
      const qt = q.terms as Body, del = t.delivery as Body;
      checkParcel(offer);
      const mine = await openPart<{ price: Money }>(qt.price, node.keys), theirs = await openPart<{ price: Money }>(del?.price, node.keys);
      if (!mine || !theirs || !same(theirs.price, mine.price) || !same((del?.from as Body)?.geo, qt.from)) throw new AccordError('forbidden', 'the delivery terms do not match the quote');
      // the price was for this point and this service: the agreement promises the buyer no other
      if (!same(del.to_zone, qt.to) || del.service !== qt.service || del.eta_hours !== qt.eta_hours) throw new AccordError('forbidden', 'the destination, service or time are not the ones in our quote');
      if (offer.profile === RETURN_COURIER_PROFILE) {
        const p = checkCourierReturn(offer, { role: 'carrier', quote: q, chains: opts.chains, arbiters: opts.arbiters }), rules = (offer.quotes.find(x => x.id === t.seller_quote)!.terms as Body);
        if (!same((rules.at as Body).geo, qt.to)) throw new AccordError('forbidden', 'the goods go to another place than in our quote');
        if ((rules.courier as unknown as CourierReturnRules).carry_ms < (opts.min_carry_ms ?? (qt.eta_hours as number) * 3_600_000)) throw new AccordError('forbidden', 'we cannot carry it in time');
        if (p.currency !== mine.price.currency || !same(p.pay_to.carrier, qt.pay_to)) throw new AccordError('forbidden', 'the currency and the address must be from our quote');
        await checkAddress(t);
        return;
      }
      if (offer.profile !== PROFILE) throw new AccordError('forbidden', `profile: ${PROFILE} or ${RETURN_COURIER_PROFILE}`);
      const seat = checkArbiter(offer, { arbiters: opts.arbiters, require_arbiter: opts.require_arbiter ?? false });
      // the courier checks insurance only by its participants: its terms are not open to the courier and not needed
      await checkInsurance(offer, !!seat, null, null);
      const p = checkPayment(offer, { role: 'carrier', quote: q, chains: opts.chains, policy: opts.policy ?? DEFAULT_POLICY, arbiter: !!seat, insurance: !!offer.roles.insurer });
      if (p.currency !== mine.price.currency) throw new AccordError('forbidden', 'wrong payment currency');
      await checkAddress(t);
    },
  };
}

// ---------- a return to the shop (commerce/return-courier/v1, ADR 0159) ----------

/** At the buyer's door: the buyer's phone calls the meeting, we sign that the goods are with us. Not before the carriage is locked for us. looked — we have looked at the parcel. */
export function collectReturn(node: Node, id: HashId, link: ProximityLink, looked: () => boolean = () => true) {
  if (!node.party?.myLines(id).some(l => l.payout === PAYOUT.carrier && l.state === 'locked' && l.opening && node.paysUs(l.opening.recipient.owner))) throw new Error('the carriage is not locked for us');
  return node.answerMeeting(link, r => r.escrow === id && r.peerRole === 'buyer' && looked());
}
/** At the shop: its terminal signs that the goods are there. */
export async function deliverReturn(node: Node, id: HashId, link: ProximityLink) {
  const cosign = await node.meet(id, link, { with: 'seller', role: 'carrier' }) as unknown as Json;
  return node.fact(id, 'delivered', { cosign }, 'carrier');
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { readFileSync } = await import('node:fs');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, file: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length) { console.error('required: --chain <network did>=<node url> --chain-id <network name> and --accreditor <did>=<url> (trusted)'); process.exit(2); }
  const { TrustFeed } = await import('accord-core');
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const __node = await Node.open(o.data ?? 'data/carrier');
  const node = __node;
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  // arbiters — everyone currently accredited by trusted accreditors (a subscription to their journals)
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const feed = new TrustFeed(node.keys, accreditors as Record<Did, string>, { verifiers: true });
  await feed.start();
  node.arbiterUrl = d => feed.view.arbiterUrl(d);
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const data = JSON.parse(readFileSync(o.file ?? new URL('./carrier.json', import.meta.url).pathname, 'utf8')) as CarrierFile;
  const s = startServer(node, Number(o.port ?? 7500), o.host ?? '127.0.0.1', { behavior: carrierBehavior(node, data, { chains: [chainDid], arbiters, trust: () => feed.view, log: console.log }) });
  console.log(`carrier ${node.did} at http://${s.hostname}:${s.port}`);
}
