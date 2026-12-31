// The spheres of the demonstration world. To add one: a file next to this one and a line here.
import type { Sphere, StartSphere, Tell } from './site.ts';
import { taxi } from './taxi.ts';
import { food } from './food.ts';
import { appointment } from './appointment.ts';
import { rental } from './rental.ts';
import { tickets } from './tickets.ts';
import { stay } from './stay.ts';
import { clinic } from './clinic.ts';
import { parcel } from './parcel.ts';
import { travel } from './travel.ts';
import { works } from './works.ts';
import { transit } from './transit.ts';
import { media } from './media.ts';
import { utility } from './utility.ts';
import { board } from './board.ts';
import { lease } from './lease.ts';
import { telecom } from './telecom.ts';
import { gov } from './gov.ts';
import { tours } from './tours.ts';
import { fund } from './fund.ts';
import { property } from './property.ts';
import { credit } from './credit.ts';
import { exchange } from './exchange.ts';
import { stocks } from './stocks.ts';
import { payroll } from './payroll.ts';
import { benefits } from './benefits.ts';
import { supply } from './supply.ts';
import { hire } from './hire.ts';
import { pharmacy } from './pharmacy.ts';
import { house } from './house.ts';
import { family } from './family.ts';
import { news } from './news.ts';
import { insurance } from './insurance.ts';
import { savings } from './savings.ts';
import { childcare } from './childcare.ts';

export const SPHERES: Record<string, StartSphere> = { taxi, food, appointment, rental, tickets, stay, clinic, parcel, travel, works, transit, media, utility, board, lease, telecom, gov, tours, fund, property, credit, exchange, stocks, payroll, benefits, supply, hire, pharmacy, house, family, news, insurance, savings, childcare };

/** One story at a time, the spheres in turn: the load on the computer does not depend on how many spheres there are. */
export class SpheresLife {
  private running = true;
  constructor(private readonly spheres: Sphere[], private readonly t: Tell, private readonly calm = 1, /** They may join later: until the first one there is nothing to play. */ private readonly first: Promise<void> = Promise.resolve()) {}
  stop() { this.running = false; }
  async run() {
    await this.first;
    while (this.running && this.spheres.length) for (const s of this.t.r.picks(this.spheres, this.spheres.length, this.spheres.length)) {
      await this.t.pause(4 * this.calm, 10 * this.calm);
      if (!this.running) return;
      await s.story(this.t).catch(e => { if (this.running) this.t.log(`${s.id}: ${(e as Error).message}`); });
    }
  }
}
