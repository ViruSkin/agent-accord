// Booking a master (ADR 0125): free times, a booking under the salon's penalty, a visit begins with a meeting of two devices.
import { proximityPair, type HashId } from 'accord-core';
import { stayRegistryPolicy } from '../../../accord-verifier/examples/stay-registry/policy.ts';
import { Salon } from '../../../accord-node/examples/appointment/salon-service.ts';
import { arrive, book, cancelBooking, confirm, freeSlots, quoteBooking } from '../../../accord-agent/examples/appointment/booking.ts';
import { closed, DAY, deposited, MINUTE, must, type StartSphere } from './site.ts';

const HOUR = 60 * MINUTE;
export const appointment: StartSphere = async s => {
  const registry = await s.registry('service-registry', 'Civil Registry', stayRegistryPolicy(), ['person', 'organization']);
  const day = Math.ceil(Date.now() / HOUR) * HOUR, shift = [{ from: day, to: day + 7 * DAY }];
  let salon!: Salon;
  const m = await s.member({ id: 'salon', role: 'salon', name: 'Mango Salon', from: registry, claims: { legal_name: 'Mango Salon Co., Ltd.' }, where: { profile: { description: 'Haircuts, coloring, massage; masters Noi and Som' } },
    serve: n => { salon = new Salon(n, { chains: [s.chain.did], arbiters: s.accepted, currency: s.currency,
      services: [{ code: 'cut', title: 'Haircut', price: 500_00, duration_ms: HOUR, masters: ['Noi', 'Som'] }, { code: 'color', title: 'Coloring', price: 1_500_00, duration_ms: 2 * HOUR, masters: ['Noi'] }, { code: 'massage', title: 'Thai massage', price: 400_00, duration_ms: HOUR, masters: ['Som'] }],
      shifts: { Noi: shift, Som: shift }, no_show_pct: 20, penalty: 100_00, free_cancel_before_ms: HOUR, late_grace_ms: 15 * MINUTE, confirm_ms: 20_000, step_ms: 30 * MINUTE }); return { behavior: salon.behavior(), extra: salon.handlers() }; } });
  const place = { did: salon.did, url: m.url };
  const me = await s.person({ id: 'client', name: 'Olga Petrova', from: registry, area: 'Rawai' }), phone = me.party!, desk = salon.node.party!;

  return { id: 'appointment', async story(t) {
    const services = t.r.pick([['cut'], ['massage'], ['cut', 'color']]);
    const slots = await freeSlots(me, place, { services, from: new Date(Date.now() + 2 * HOUR), to: new Date(Date.now() + 2 * DAY) });
    const at = t.r.pick(slots.slice(0, 6)).at;
    const id: HashId = await book(me, await quoteBooking(me, place, { services, at, arbiters: s.arbiters }), { chain: s.chain });
    t.log(`salon: ${services.join(' and ')} booked for ${at}`);
    await deposited(desk, id, 'salon');
    await t.pause(4, 8);
    if (t.r.chance(0.2)) { must(await cancelBooking(me, id), 'cancelled in time'); t.log('salon: cancelled in time, free of charge'); return closed(phone, id); }
    const [door, hand] = proximityPair();
    const [met] = await Promise.all([salon.checkIn(id, door), arrive(me, id, hand)]);
    must(met, 'the client came');
    await t.pause(6, 12);
    must(await salon.served(id), 'served');
    if (t.r.chance(0.8)) { await t.pause(2, 5); must(await confirm(me, id), 'confirmed'); }
    await closed(phone, id);
  } };
};
