// Пример: такси для ИИ-агентов через шлюз (профиль taxi/v0, ADR 0012). ИИ заказывает и выбирает машину,
// но платит, подтверждает поездку и показывает код встречи только человек: код — на его личной странице шлюза,
// ИИ его не видит (иначе код можно было бы переслать водителю, не встретившись).
import { z } from 'zod';
import { distanceM, type Json, type Did, type HashId } from 'aox-core';
import { orderRide, quoteRide, bookRide, meetingQr, carReputation, driverReputation, disputeRide, trackCar, type RideBid, type ChainRef, type ArbiterChoice } from '../../../aox-agent/examples/taxi/ride.ts';
import { PROFILE, type TaxiPolicy, type Geo } from '../../../aox-agent/examples/taxi/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Tool } from '../../src/tools.ts';

export interface TaxiOptions { chain: ChainRef; indexer: { did: Did; url: string }; policy?: TaxiPolicy; /** Арбитры человека — «суд» для споров; выбор — жребием из общих с машиной. */ arbiters?: ArbiterChoice }

const geo = z.object({ lat_e6: z.number().int(), lon_e6: z.number().int() }).describe('точка: градусы × 10⁶, целые');

export function taxiTools(o: TaxiOptions) {
  // состояние — на всю службу шлюза: инструменты создаются заново на каждый запрос MCP
  const bids = new Map<string, { bid: RideBid; pickup: Geo; dropoff: Geo; route: { distance_m: number; duration_s: number } }>();
  let n = 0;
  let open: { close(): void } | null = null;
  return (gw: Gateway, _book: HitBook): Tool[] => {
    return [{
      name: 'taxi_order', title: 'Заказать такси',
      description: 'Заказ такси: откуда и куда. Индексатор такси разошлёт заказ свободным машинам рядом (ему уходят только грубые точки). Ответы машин придут событиями taxi.bid (номер b1, b2…, цена, время подачи) — жди их через aox_next_event. mode: tariff — каждая машина называет цену по своему тарифу; bid — человек называет свою цену (offer), машины соглашаются или называют свою.',
      input: z.object({ pickup: geo, dropoff: geo, mode: z.enum(['tariff', 'bid']).default('tariff'), offer: z.number().int().positive().optional().describe('при торге: цена человека в минимальных единицах'), class: z.string().optional(), seats: z.number().int().positive().optional() }),
      async run(x) {
        const pickup = x.pickup as Geo, dropoff = x.dropoff as Geo;
        // маршрут в v0 — оценка по прямой с поправкой на дороги; его же видят машины
        const distance_m = Math.round(distanceM(pickup, dropoff) * 1.3), route = { distance_m, duration_s: Math.round(distance_m / 8) };
        open?.close();
        const ord = orderRide(gw.agent, { indexer: o.indexer, pickup, dropoff, route, mode: x.mode as 'tariff' | 'bid', ...(x.offer ? { offer: { amount: Number(x.offer), currency: 'RUB' } } : {}), ...(x.class ? { class: String(x.class) } : {}), ...(x.seats ? { seats: Number(x.seats) } : {}) },
          b => { const id = `b${++n}`; bids.set(id, { bid: b, pickup, dropoff, route }); gw.push('taxi.bid', { bid: id, price: b.price as unknown as Json, eta_min: Math.ceil(b.eta_s / 60), car: b.car }); });
        open = ord;
        const r = await ord.ready;
        return { order: r.id, cars_nearby: r.cars, route_m: distance_m, next: 'Ответы машин придут событиями taxi.bid. Покажи человеку цены и время подачи; выбранный ответ — taxi_book.' } as unknown as Json;
      },
    }, {
      name: 'taxi_book', title: 'Поехать на выбранной машине',
      description: 'По ответу машины (b1…): шлюз берёт котировку, сам проверяет паспорт машины и смену водителя (допуск, медосмотр), считает репутацию машины по её якорю (новый аккаунт историю не обнуляет) и просит человека подтвердить оплату. После подтверждения — соглашение, оплата и залог неявки. Код встречи для посадки человек увидит на своей странице шлюза; тебе он не нужен.',
      input: z.object({ bid: z.string() }),
      async run(x) {
        const b = bids.get(String(x.bid));
        if (!b) throw new Error(`нет ответа ${String(x.bid)} — сначала taxi_order`);
        const checked = await quoteRide(gw.agent, b.bid, o.arbiters ?? { trusted: [] });
        const rep = await carReputation(gw.agent, checked, gw.trustedChains).catch(() => null);
        const drv = await driverReputation(gw.agent, checked, gw.trustedChains).catch(() => null);
        const details = { price: b.bid.price, eta_min: Math.ceil(b.bid.eta_s / 60), plate: checked.vehicle.plate!, model: checked.vehicle.model ?? null, color: checked.vehicle.color ?? null,
          autonomous: checked.vehicle.autonomous === true, car_reviews: rep ? { deals: rep.reviewed_deals, rating: rep.rating } : null,
          driver_reviews: drv ? { deals: drv.reviewed_deals, rating: drv.rating } : null,
          arbiter: checked.arbiter?.did ?? null, arbiter_fee_if_dispute: checked.arbiter?.fee ?? null } as unknown as Json;
        return askHuman(gw, `Поехать: ${String(checked.vehicle.plate)} за ${b.bid.price.amount / 100} ${b.bid.price.currency}, подача ~${Math.ceil(b.bid.eta_s / 60)} мин`, details, async () => {
          open?.close(); open = null;
          const id = await bookRide(gw.agent, checked, { chain: o.chain, pickup: b.pickup, dropoff: b.dropoff, route: b.route, ...(o.policy ? { policy: o.policy } : {}) });
          // где машина — событиями в момент движения, пока поездка не закрыта
          const t = trackCar(gw.agent, id, g => gw.push('taxi.car_position', { agreement: id, to_pickup_m: Math.round(distanceM(g, b.pickup)) }));
          const off = gw.agent.party!.on(e => { if (e.escrow === id && e.kind === 'closed') { t.close(); off(); } });
          return { agreement: id, next: 'Машина едет. Факт «arrived» придёт событием escrow.fact — скажи человеку выйти и показать водителю код со своей страницы шлюза.' } as unknown as Json;
        });
      },
    }, {
      name: 'taxi_report', title: 'Сообщить о поездке',
      description: 'ok — доехали, всё хорошо (выплата водителю сразу); not_here — машина «подала», а её нет (всем всё назад); cancel — отменить до подачи (бесплатно); disputed — спор после поездки: если в поездке есть арбитр, шлюз вносит залог (плату арбитру — её платит проигравший) и отправляет ему заявление, решение придёт событием. Двигает деньги — подтверждает человек.',
      input: z.object({ agreement: z.string(), event: z.enum(['ok', 'not_here', 'cancel', 'disputed']), reason: z.string().optional() }),
      async run(x) {
        const id = String(x.agreement) as HashId, ev = String(x.event);
        if (!gw.agent.deals.agreement(id)) throw new Error('нет такой поездки');
        const titles: Record<string, string> = { ok: 'Доехали — заплатить водителю', not_here: 'Машины на месте нет — вернуть деньги', cancel: 'Отменить поездку', disputed: 'Открыть спор по поездке' };
        return askHuman(gw, titles[ev]!, { agreement: id, event: ev }, async () => {
          if (ev === 'disputed' && gw.agent.deals.agreement(id)!.offer.roles.arbiter) {
            const c = await disputeRide(gw.agent, id, String(x.reason ?? 'спор по поездке'));
            return { case: c.status, next: 'Решение арбитра придёт событием (escrow.fact ruling, затем выплаты).' } as unknown as Json;
          }
          const r = await gw.agent.deals.fact(id, ev, x.reason ? { reason: String(x.reason) } : {});
          if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
          return { ok: true } as unknown as Json;
        });
      },
    }];
  };
}

/** Раздел личной страницы человека: код встречи по каждой текущей поездке. Код свежий при каждом открытии страницы. */
export function taxiOwnerSection(gw: Gateway): string {
  const p = gw.agent.party;
  if (!p) return '';
  const rides = gw.agent.deals.agreements().filter(d => d.agreement.offer.profile === PROFILE && d.agreement.offer.roles.passenger === gw.agent.did && p.deal(d.id) && !p.deal(d.id)!.closed);
  if (!rides.length) return '';
  return `<h2>Поездки</h2><p>Покажите код водителю при посадке. Никому больше его не передавайте.</p><ul>${rides.map(d => `<li>${d.id.slice(0, 18)}…<pre style="white-space:pre-wrap;word-break:break-all">${meetingQr(gw.agent, d.id)}</pre></li>`).join('')}</ul>`;
}
