// The person's will (spec 01 §Will, ADR 0133). Making and withdrawing it, and above all the word "I am alive", belong to the person: the AI only asks.
import { z } from 'zod';
import type { Json } from 'accord-core';
import { WILL_WAIT_MS, type WillWish } from '../../accord-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { askHuman, type Tool } from './tools.ts';

const DAY = 86_400_000;
/** The registry has recorded the person's death: the person is asked until they object or the time is over. Nobody else answers for them. */
export function watchWill(gw: Gateway): () => void {
  const party = gw.agent.party!;
  let due: number | null = null, asked = false;
  const ask = () => {
    if (due === null || due <= Date.now() || asked) return;
    asked = true;
    gw.requestConfirmation('The registry has recorded your death. If you are alive, confirm it: your will stops being opened', { objection_until: new Date(due).toISOString() },
      async () => { asked = false; await gw.agent.will.alive(); return { alive: true }; }, () => { asked = false; ask(); });
  };
  const off = party.onWill(e => { due = e.state === 'due' ? e.at : null; gw.push('will.state', { state: e.state, ...(e.at ? { opens_at: new Date(e.at).toISOString() } : {}) }); ask(); });
  const off2 = party.onInherited(will => gw.push('will.inherited', { will }));
  return () => { due = null; off(); off2(); };
}

const person = z.object({ name: z.string(), did: z.string(), url: z.string() });
export function willTools(gw: Gateway): Tool[] {
  const W = gw.agent.will;
  return [{
    name: 'accord_will', title: 'The person\'s will',
    description: 'Who inherits the money of the person\'s own wallet (currencies and securities), in what shares, which registry\'s record of the death counts, and its state: set, due (the registry has recorded a death — the person can still object), open, withdrawn. Joint purses go by their own rules.',
    input: z.object({}),
    async run() { return { will: W.wish(), state: await W.state() } as unknown as Json; },
  }, {
    name: 'accord_will_make', title: 'Make or change the will',
    description: 'heirs — people (name, did, url of their gateway) or a joint purse of the person (name, purse), percent — with up to two decimals, together 100. registry — the civil registry whose record counts. keepers — who keep the key of the letters to the heirs (a notary, a friend); any one of them is enough, they learn nothing. The heirs get nothing and are told nothing before that. The person confirms it.',
    input: z.object({ heirs: z.array(z.union([person.extend({ percent: z.number().positive().max(100) }), z.object({ name: z.string(), purse: z.string(), percent: z.number().positive().max(100) })])).min(1).max(8),
      registry: person, keepers: z.array(person).min(1).max(8), days_to_object: z.number().int().min(1).max(365).optional().describe('30 by default') }),
    async run(x) {
      const heirs = (x.heirs as ({ name: string; percent: number } & Record<string, unknown>)[]).map(({ percent, ...h }) => ({ ...h, bp: Math.round(percent * 100) }));
      if (heirs.reduce((s, h) => s + h.bp, 0) !== 10_000) throw new Error('the shares must make up 100 %');
      const wish = { heirs, registry: x.registry, keepers: x.keepers, wait: x.days_to_object ? Number(x.days_to_object) * DAY : WILL_WAIT_MS } as unknown as WillWish;
      return askHuman(gw, `Your will: ${heirs.map(h => `${String((h as unknown as { name: string }).name)} — ${h.bp / 100} %`).join(', ')}`, { registry: wish.registry.name, keepers: wish.keepers.map(k => k.name), days_to_object: wish.wait / DAY, heirs: heirs as unknown as Json }, async () => { await W.make(wish); return { will: 'set' }; });
    },
  }, {
    name: 'accord_will_withdraw', title: 'Withdraw the will',
    description: 'From then on nobody inherits by it. The person confirms it.',
    input: z.object({}),
    async run() { if (!W.wish()) throw new Error('there is no will'); return askHuman(gw, 'Withdraw your will: nobody will inherit by it', {}, async () => { await W.withdraw(); return { will: 'withdrawn' }; }); },
  }];
}
