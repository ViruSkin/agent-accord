// Gateway tools for AI agents — general ones, with no knowledge of spheres. Spheres add their own (examples/).
import { z } from 'zod';
import { isDid, type Json, type Did, type MessageHandler } from 'accord-core';
import type { VoteProxy } from '../../accord-chain/src/index.ts';
import { describeHit, type Hit, type QueryTemplate } from '../../accord-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { ap2Tools } from './ap2/ap2.ts';
import { deviceTools } from './devices.ts';
import { purseTools } from './purses.ts';
import { willTools } from './will.ts';
import { claimTools } from './claims.ts';
import { onBehalfTools } from './on-behalf.ts';
import type { PaymentRequest } from './ap2/mandates.ts';

export interface Tool {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  run(args: Record<string, unknown>): Promise<Json>;
}

/**
 * A sphere is a set of tools from the examples (the second layer: purchases, rides, subscriptions…). The gateway core knows nothing about spheres;
 * the AI gets a sphere's tools only when it is needed, so the descriptions of all spheres do not fill its context at once.
 */
export interface Sphere {
  name: string;
  title: string;
  /** One line for the AI: what can be done in this sphere. */
  about: string;
  /** Indexer schemas: a search with such a schema opens the sphere automatically. */
  schemas?: string[];
  /** Open from the start (for example, the person's documents are needed in several spheres). */
  always?: boolean;
  /** Started together with the gateway, whether the sphere is open or not (for example, one-shot triggers for renewing subscriptions). */
  start?(gw: Gateway): void;
  /** Messages the gateway accepts from other participants for this sphere (for example, quotes when the person is selling). */
  handlers?(gw: Gateway): Record<string, MessageHandler>;
  tools(gw: Gateway, book: HitBook): Tool[];
}

/** Spheres of one AI connection: which are open, open one. */
export interface SphereControl {
  list(): { name: string; title: string; about: string; open: boolean; schemas: string[] }[];
  /** Open a sphere and return its tools. */
  open(name: string): Tool[];
  /** Open the spheres of this schema; the names of those that have just opened. */
  openForSchema(schema: string): string[];
  /** Tools of the open spheres. */
  tools(): Tool[];
}

const toolCard = (t: Tool) => ({ name: t.name, title: t.title, description: t.description, input: z.toJSONSchema(t.input) as unknown as Json });

/** Finds kept; the oldest are dropped (the AI searches again). */
const MAX_HITS = 5000;
/** Finds are remembered under short numbers so that the AI can refer to a listing. */
export class HitBook {
  private hits = new Map<string, Hit>();
  private n = 0;
  put(h: Hit): string { const id = `h${++this.n}`; this.hits.set(id, h); if (this.hits.size > MAX_HITS) this.hits.delete(this.hits.keys().next().value!); return id; }
  get(id: string): Hit { const h = this.hits.get(id); if (!h) throw new Error(`no find ${id} — call accord_search first`); return h; }
}

const filterSchema = z.object({
  path: z.string().describe('path to a field in the schema, dot-separated; for variant attributes: variants.attributes.<name>'),
  op: z.enum(['eq', 'in', 'range']),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  values: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  min: z.union([z.number(), z.string()]).optional(),
  max: z.union([z.number(), z.string()]).optional(),
  currency: z.string().optional(),
});

/** An address from the AI: only http(s); the person sees it whole before the gateway goes there. */
function httpUrl(x: unknown): string {
  let u: URL;
  try { u = new URL(String(x)); } catch { throw new Error('url: a link is expected, for example https://…'); }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) throw new Error('url: http(s) without a name and password');
  return u.toString();
}

export function coreTools(gw: Gateway, book: HitBook, spheres?: SphereControl): Tool[] {
  const a = gw.agent;
  return [
    {
      name: 'accord_whoami', title: 'Who I am in Accord',
      description: 'The person\'s identity (did), passport, connected indexers and nodes, and whether their area (approximate location) and address are set. Call this first.',
      input: z.object({}),
      async run() {
        const c = a.credentialState(), o = gw.owner();
        return { did: a.did, passport: c ? c.status : 'none', indexers: a.indexers().map(i => ({ did: i.did, url: i.url, schemas: i.schemas.map(s => s.name) })),
          own_nodes: a.nodes.list().filter(n => !n.dropped).map(n => ({ did: n.did, url: n.url, name: String(n.claims.legal_name ?? n.name) })),
          zone_set: !!o.zone, address_set: !!o.address, payments_need_human_confirmation: true } as unknown as Json;
      },
    },
    {
      name: 'accord_add_indexer', title: 'Connect an indexer',
      description: 'Connect an indexer by link. The gateway finds out its did and data schemas by itself. The person confirms it: from then on their searches go there.',
      input: z.object({ url: z.string().describe('link to the indexer, for example http://127.0.0.1:7300') }),
      async run(x) {
        const url = httpUrl(x.url);
        return askHuman(gw, `Search through the indexer ${url}`, { url }, async () => { const e = await a.addIndexer(url); return { did: e.did, schemas: e.schemas.map(s => ({ name: s.name, version: s.version, record_types: Object.keys(s.body.record_types) })) } as unknown as Json; });
      },
    },
    {
      name: 'accord_add_node', title: 'Add a node to the person\'s own list',
      description: 'Add an organisation\'s node by link to the person\'s own list, without an indexer. The gateway checks the organisation\'s passport against the person\'s trusted accreditors, fetches its schemas and records and subscribes to changes. accord_search also searches this list. The person confirms it.',
      input: z.object({ url: z.string().describe('link to the node, for example http://127.0.0.1:7400') }),
      async run(x) {
        const url = httpUrl(x.url);
        return askHuman(gw, `Add the node ${url} to your own list`, { url }, async () => { const n = await a.nodes.add(url); return { did: n.did, name: String(n.claims.legal_name ?? n.name), passport_until: n.credential.expires_at } as unknown as Json; });
      },
    },
    {
      name: 'accord_schemas', title: 'Indexers\' data schemas',
      description: 'Schemas of the connected indexers: record types, fields, which fields can be filtered (filter) or searched as text (search), variant axes. You need them to build an accord_search query.',
      input: z.object({ name: z.string().optional().describe('schema name; without it — all schemas') }),
      async run(x) {
        const out: Record<string, Json> = {};
        for (const s of a.nodes.schemas()) if (!x.name || s.name === x.name) out[s.name] = s.body as unknown as Json;
        for (const ix of a.indexers()) for (const s of ix.schemas) if (!x.name || s.name === x.name) out[s.name] = s.body as unknown as Json;
        return out;
      },
    },
    {
      name: 'accord_search', title: 'Search',
      description: 'Search the connected indexers and the person\'s own node list using a schema. Answers are verified (signatures, match with the query). Finds come with short numbers (h1, h2…) for the next steps and with the reputation of the record\'s author. near_me — within a radius of the person\'s area. A search with a sphere\'s schema opens that sphere\'s tools.',
      input: z.object({
        schema: z.string().describe('schema name from accord_schemas'),
        type: z.string().describe('record type from the schema'),
        filters: z.array(filterSchema).optional(),
        text: z.string().optional().describe('all words must occur in the text fields'),
        near_me_radius_m: z.number().int().positive().optional(),
        group: z.enum(['object', 'variant']).optional().describe('variant — one row for each matching variant'),
        sort: z.array(z.union([z.object({ by: z.literal('distance') }), z.object({ path: z.string(), dir: z.enum(['asc', 'desc']).optional(), currency: z.string().optional() })])).min(1).max(3).optional()
          .describe('order of results: fields with a filter (money — with currency) or { by: "distance" } together with near_me_radius_m; ties are ordered by id. The indexer\'s order is checked against the records themselves'),
      }),
      async run(x) {
        const t: QueryTemplate = { schema: String(x.schema), type: String(x.type) };
        if (x.filters) t.filters = x.filters as QueryTemplate['filters'];
        if (x.text) t.text = String(x.text);
        if (x.group) t.group = x.group as 'object' | 'variant';
        if (x.sort) t.sort = x.sort as QueryTemplate['sort'];
        if (x.near_me_radius_m) {
          const z0 = gw.owner().zone;
          if (!z0) throw new Error('the person\'s area is not set — searching nearby is not possible');
          t.near = { ...z0, radius_m: Number(x.near_me_radius_m) };
        }
        const { outcomes, hits } = await a.searchEverywhere(t);
        // we compute the reputation of record authors ourselves: from reviews held by indexers, only with certificates of trusted networks
        const reps = new Map<string, unknown>();
        for (const h of hits) if (!reps.has(h.author)) {
          const r = await a.reputation(h.author, gw.trustedChains);
          reps.set(h.author, { reviewed_deals: r.reviewed_deals, rating: r.rating, disputed: r.disputed, refunded: r.refunded });
        }
        for (const h of hits) gw.learnName(h.author, h.claims);
        const opened = spheres?.openForSchema(t.schema) ?? [];
        return {
          indexers: outcomes.map(o => ({ indexer: o.indexer, found: o.total, problems: o.errors })),
          hits: hits.map(h => ({ id: book.put(h), summary: describeHit(h), author: h.author, author_claims: h.claims, author_reputation: reps.get(h.author), variants: h.variants, distance_m: h.distance_m, record: h.record.body })),
          ...(opened.length ? { spheres_opened: opened, note: 'sphere tools have been opened and the list of tools updated (if your client has not refreshed it, accord_open_sphere shows them and accord_call calls them)' } : {}),
        } as unknown as Json;
      },
    },
    {
      name: 'accord_deals', title: 'Deals',
      description: 'Agreements the person has concluded: id, profile, parties; standing — a ruling has been made and the money waits for an appeal (accord_appeal) until this time, by — who has appealed.',
      input: z.object({}),
      async run() { return a.deals.agreements().map(d => ({ ...(a.party?.deal(d.id)?.standing ? { standing: { ...a.party!.deal(d.id)!.standing!, until: new Date(a.party!.deal(d.id)!.standing!.until).toISOString() } } : {}), id: d.id, profile: d.agreement.offer.profile, roles: d.agreement.offer.roles, terms: d.agreement.offer.terms })) as unknown as Json; },
    },
    {
      name: 'accord_report', title: 'Report a fact about a deal',
      description: 'A fulfilment fact in the person\'s name about their deal, or one a representative or a device has made for them (accord_purchases_for_me; e.g. cancel, received); the vocabulary of events is set by the deal\'s profile (accord_deals). A fact can release a payout immediately. The person confirms it.',
      input: z.object({ agreement: z.string(), event: z.string(), data: z.record(z.string(), z.any()).optional() }),
      async run(x) {
        const id = String(x.agreement), event = String(x.event), data = (x.data ?? {}) as Record<string, Json>;
        a.agreementOf(id);
        return askHuman(gw, `Report "${event}" on deal ${id.slice(0, 18)}…`, { agreement: id, event, data }, async () => {
          const r = await a.deals.fact(id as never, event, data);
          if (!r.ok) throw new Error(r.error ?? 'the network did not accept the fact');
          return { accepted_in_block: r.height } as unknown as Json;
        });
      },
    },
    {
      name: 'accord_find_arbiters', title: 'Find arbiters',
      description: 'Arbiters listed at the person\'s indexers that their accreditors have accredited: fees, what they judge, languages. For choosing whom to trust with a dispute; an indexer cannot add an arbiter nobody has accredited.',
      input: z.object({ currency: z.string(), amount: z.number().int().positive().optional().describe('deal amount in minor units: the fee for it'), profile: z.string().optional().describe('profile of the deal, e.g. commerce/v1'), language: z.string().optional(), country: z.string().optional(), text: z.string().optional() }),
      async run(x) { return await a.findArbiters(x as unknown as Parameters<typeof a.findArbiters>[0]) as unknown as Json; },
    },
    {
      name: 'accord_appeal', title: 'Appeal an arbiter\'s ruling',
      description: 'The arbiter has ruled and the person disagrees: another arbiter, drawn by the network from the same list, judges the case anew, and its ruling is final. Possible only while the ruling waits (accord_deals: standing.until); the money does not move meanwhile. The person pays the second arbiter\'s fee, and it does not come back whatever the outcome — say so. If the other side has appealed (standing.by), call this too: it hands the person\'s words to the new arbiter, free of charge.',
      input: z.object({ agreement: z.string(), reason: z.string().min(1).describe('what is wrong with the ruling, in the person\'s words') }),
      async run(x) {
        const id = String(x.agreement), reason = String(x.reason), st = a.party?.deal(id)?.standing, seat = a.arbiterSeat(id);
        if (!st || !seat) throw new Error('there is no ruling that can be appealed now');
        const pay = st.by === undefined, until = new Date(st.until).toISOString();
        return askHuman(gw, pay ? `Appeal the ruling on deal ${id.slice(0, 18)}…: another arbiter for ${seat.fee.amount / 100} ${seat.fee.currency}, not returned` : `Give your side to the arbiter of the appeal on deal ${id.slice(0, 18)}…`,
          { agreement: id, reason, ...(pay ? { fee: seat.fee.amount, currency: seat.fee.currency, appeal_before: until } : { ruling_before: until }) }, async () => {
            const c = await (pay ? a.appeal(id, reason) : a.openDispute(id, reason));
            return { case: c.status, arbiter: (await a.drawnArbiter(id)).did, next: 'The ruling on the appeal arrives as an event and is final. If this arbiter is silent, the first ruling stands and the fee comes back.' } as unknown as Json;
          });
      },
    },
    {
      name: 'accord_show_arbiter', title: 'Show the arbiter sealed parts of a deal',
      description: 'In an open dispute: the arbiter does not see the sealed terms of the deal (goods, prices, an address…) until a party shows them. parts — their names in the terms (accord_deals) or in the quotes; only what the dispute is about. Nobody else sees them, and the arbiter can check that this is what everybody has signed. The person confirms it.',
      input: z.object({ agreement: z.string(), parts: z.array(z.string()).min(1).max(20), text: z.string().describe('what this shows, in the person\'s words') }),
      async run(x) {
        const id = String(x.agreement), parts = (x.parts as string[]).map(String), text = String(x.text);
        a.agreementOf(id);
        return askHuman(gw, `Show the arbiter of deal ${id.slice(0, 18)}…: ${parts.join(', ')}`, { agreement: id, parts, text }, async () => {
          const c = await a.showArbiter(id, parts, text);
          return { case: c.status, shown: parts } as unknown as Json;
        });
      },
    },
    {
      name: 'accord_review', title: 'Review a party to a deal',
      description: 'After a deal closes: the person\'s review of a party to the deal (role — the role from the agreement), a rating of 1–5 and a text. The review is tied to the deal by the network\'s certificate; without a deal it cannot be left. It is published in the person\'s name, so the person confirms it.',
      input: z.object({ agreement: z.string(), role: z.string(), rating: z.number().int().min(1).max(5), text: z.string() }),
      async run(x) {
        const input = { agreement: String(x.agreement), role: String(x.role), rating: Number(x.rating), text: String(x.text) };
        if (!a.party?.deal(input.agreement)?.closed) throw new Error('the deal is not closed on the network yet');
        return askHuman(gw, `Review ${input.rating}★ of role ${input.role}`, input as unknown as Json, async () => {
          const r = await a.review(input);
          return { written: r.record.seq, sent_to_indexers: r.sent.length } as unknown as Json;
        });
      },
    },
    {
      name: 'accord_reputation', title: 'A participant\'s reputation',
      description: 'A participant\'s reputation, computed here from verified reviews held by indexers: the number of reviewed deals, the average rating, the shares of disputes, returns and arbiter rulings. For an arbiter — how much its rulings favour the contractor (1 — always for the contractor, 0 — always for the person).',
      input: z.object({ subject: z.string().describe('did of the participant') }),
      async run(x) { return (await a.reputation(String(x.subject) as Did, gw.trustedChains)) as unknown as Json; },
    },
    {
      name: 'accord_next_event', title: 'Wait for an event',
      description: 'Wait for the next event after number after: the person\'s decision, a deal, a payment, facts from other parties, payouts, sphere events. Returns as soon as the event happens. If your client supports subscriptions, the resource accord://events is more convenient.',
      input: z.object({ after: z.number().int().min(0).optional().describe('number of the last event you received; 0 — from the beginning') }),
      async run(x) { return (await gw.nextEvent(Number(x.after ?? 0), gw.client())) as unknown as Json; },
    },
    ...powerTools(gw),
    ...moneyTools(gw),
    ...voteTools(gw),
    ...ap2Tools(gw),
    ...deviceTools(gw),
    ...purseTools(gw), ...willTools(gw), ...claimTools(gw), ...onBehalfTools(gw),
    ...(spheres ? sphereTools(spheres) : []),
  ];
}

/**
 * Powers of attorney and allowances (spec 04 §Deal by power of attorney, spec 12 §Spending by power of attorney): grant,
 * accept, revoke; open an allowance, accept it, close it. Everything that speaks in the person's name or moves money needs
 * their confirmation. Deals for a principal go through sphere tools (the for_principal parameter).
 */
function powerTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  const day = 86_400_000;
  return [{
    name: 'accord_powers', title: 'Powers of attorney and allowances',
    description: 'Powers of attorney the person holds (as a representative: from whom, for which spheres and roles, until what date, whether any purchase keys are left), those the person has granted, and allowances: opened for them (how much is left) and opened by them.',
    input: z.object({}),
    async run() {
      return { held: a.powersHeld(), granted: a.powersGranted().map(h => ({ id: h.document.id, representative: h.document.holder, expires_at: h.document.expires_at })),
        allowances_held: a.allowancesHeld(), allowances_opened: a.allowancesOpened() } as unknown as Json;
    },
  }, {
    name: 'accord_power_grant', title: 'Grant a power of attorney',
    description: 'A power of attorney from the person to a representative (did): spheres (profiles, names without a version, "*" — any), roles (for example buyer, seller), term in days. The person signs it with their passport. The result is a bundle (the power of attorney, a payout address, keys for purchases): pass it to the representative, who uses accord_power_accept.',
    input: z.object({ representative: z.string(), profiles: z.array(z.string()).min(1), roles: z.array(z.string()).min(1), days: z.number().int().positive().max(366) }),
    async run(x) {
      const rep = String(x.representative) as Did, scope = { profiles: (x.profiles as string[]), roles: (x.roles as string[]) };
      return askHuman(gw, `Power of attorney for ${gw.who(rep)} for ${scope.profiles.join(', ')} in the roles ${scope.roles.join(', ')}, ${Number(x.days)} days`, { representative: rep, ...scope, days: Number(x.days) } as unknown as Json,
        async () => ({ kit: a.grantPowerKit(rep, scope, { ttlMs: Number(x.days) * day }) }) as unknown as Json);
    },
  }, {
    name: 'accord_power_accept', title: 'Accept a power of attorney',
    description: 'Accept a power of attorney bundle sent by the principal (the result of their accord_power_grant). Only one granted to this person is accepted.',
    input: z.object({ kit: z.record(z.string(), z.any()) }),
    async run(x) {
      if (!await a.acceptPower(x.kit as never)) throw new Error('this is not a power of attorney for this person');
      return { held: a.powersHeld() } as unknown as Json;
    },
  }, {
    name: 'accord_power_revoke', title: 'Revoke a power of attorney',
    description: 'Revoke a power of attorney the person has granted (id from accord_powers): this is a network transaction, and parties learn of it when they check; allowances under it close automatically. The person confirms it.',
    input: z.object({ id: z.string() }),
    async run(x) {
      const id = String(x.id);
      if (!a.powersGranted().some(h => h.document.id === id)) throw new Error('the person has not granted such a power of attorney');
      return askHuman(gw, `Revoke power of attorney ${id.slice(0, 16)}…`, { id } as unknown as Json, async () => {
        const r = await a.revokePower(id);
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept the revocation');
        return { revoked: id } as unknown as Json;
      });
    },
  }, {
    name: 'accord_allowance_key', title: 'Key for an allowance',
    description: 'For the representative: the key and address the principal will open the allowance for (ref — any name, for example the principal\'s name). Pass them to the principal.',
    input: z.object({ ref: z.string() }),
    async run(x) { return a.allowanceKey(String(x.ref)) as unknown as Json; },
  }, {
    name: 'accord_allowance_open', title: 'Open an allowance',
    description: 'For the principal: put an amount on the network in the representative\'s name (key and pay_to come from their accord_allowance_key). They can spend it only on deals for the person, not move it to their own wallet; refunds and the remainder go to the person. power — the id of a granted power of attorney: revoking it closes the allowance automatically. The person confirms it.',
    input: z.object({ key: z.string(), pay_to: z.record(z.string(), z.any()), amount: z.number().int().positive(), currency: z.string(), power: z.string().optional() }),
    async run(x) {
      const power = x.power ? a.powersGranted().find(h => h.document.id === x.power) : undefined;
      if (x.power && !power) throw new Error('the person has not granted such a power of attorney');
      return askHuman(gw, `Allowance: ${Number(x.amount) / 100} ${String(x.currency)} in the representative's name`, { amount: Number(x.amount), currency: String(x.currency),
        // the money goes to whoever holds this key: the person compares it with what the representative told them
        recipient: power ? gw.who(power.document.holder) : 'not tied to a power of attorney: check the key with the representative', key: String(x.key), pay_to: x.pay_to as Json, power: power?.document.id ?? null } as unknown as Json, async () => {
        const escrow = await a.openAllowance({ key: String(x.key) as Did, pay_to: x.pay_to as never }, { amount: Number(x.amount), currency: String(x.currency), ...(power ? { power } : {}) });
        return { allowance: escrow, note: 'pass the id to the representative: they use accord_allowance_accept' } as unknown as Json;
      });
    },
  }, {
    name: 'accord_allowance_accept', title: 'Accept an allowance',
    description: 'For the representative: accept an allowance (id from the principal, ref — the same as in accord_allowance_key, principal — the principal\'s did).',
    input: z.object({ allowance: z.string(), ref: z.string(), principal: z.string().optional() }),
    async run(x) { a.acceptAllowance(String(x.allowance), String(x.ref), x.principal as Did | undefined); return { allowances_held: a.allowancesHeld() } as unknown as Json; },
  }, {
    name: 'accord_allowance_close', title: 'Close an allowance',
    description: 'For the principal: close an allowance. The remainder returns to the person immediately; purchases already made stay. The person confirms it.',
    input: z.object({ allowance: z.string() }),
    async run(x) {
      const id = String(x.allowance);
      if (!a.allowancesOpened().some(y => y.escrow === id)) throw new Error('this allowance was not opened by this person');
      return askHuman(gw, `Close allowance ${id.slice(0, 16)}…`, { allowance: id } as unknown as Json, async () => {
        const r = await a.closeAllowance(id);
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
        return { closed: id } as unknown as Json;
      });
    },
  }];
}

/**
 * The person's money: the shielded wallet and the account at an issuing bank (spec 12 §Issuer account, ADR 0102). The agent pays
 * from the account by itself when the wallet does not have enough for a payment — the payment itself is confirmed by the person anyway. Choosing the
 * bank, topping up the wallet and cashing out to the account need the person's confirmation.
 */
function moneyTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  const party = () => { if (!a.party) throw new Error('the agent is not connected to the Accord network'); return a.party; };
  return [{
    name: 'accord_money', title: 'Money',
    description: 'How much money is in the person\'s shielded wallet by currency (in hundredths) and whether their account at an issuing bank is set. If it is, the bank automatically mints whatever is missing for a payment from the account.',
    input: z.object({}),
    async run() { return { wallet: party().wallet.balances(), bank: a.bankAccount() } as unknown as Json; },
  }, {
    name: 'accord_bank_set', title: 'Bank account',
    description: 'Set the issuing bank where the person has an account (the bank\'s did and address). From then on, whatever the wallet lacks for a payment is minted by the bank from the account at the moment of payment. The person confirms it.',
    input: z.object({ did: z.string(), url: z.string() }),
    async run(x) {
      const bank = { did: String(x.did) as Did, url: String(x.url) };
      return askHuman(gw, `Pay from the account at bank ${gw.who(bank.did)}, ${bank.url}`, bank as unknown as Json, async () => { a.setBankAccount(bank); return { bank } as unknown as Json; });
    },
  }, {
    name: 'accord_bank_fund', title: 'Top up the wallet from the account',
    description: 'Move an amount (in hundredths) from the person\'s bank account to their shielded wallet. Usually not needed for a payment: whatever is missing is minted automatically. The person confirms it.',
    input: z.object({ amount: z.number().int().positive(), currency: z.string() }),
    async run(x) {
      const amount = Number(x.amount), currency = String(x.currency);
      if (!a.bankAccount()) throw new Error('the bank account is not set — call accord_bank_set first');
      return askHuman(gw, `Top up the wallet from the account: ${amount / 100} ${currency}`, { amount, currency } as unknown as Json, async () => (await a.fundFromBank(amount, currency)) as unknown as Json);
    },
  }, {
    name: 'accord_cash_out', title: 'Cash out to the account',
    description: 'Cash out an amount (in hundredths) from the person\'s shielded wallet to their bank account. The network does not name the holder; the bank credits the account on the redemption secret. The person confirms it.',
    input: z.object({ amount: z.number().int().positive(), currency: z.string() }),
    async run(x) {
      const amount = Number(x.amount), currency = String(x.currency);
      if (!a.bankAccount()) throw new Error('the bank account is not set — call accord_bank_set first');
      if (party().wallet.balance(currency) < amount) throw new Error(`the wallet has less: ${party().wallet.balance(currency) / 100} ${currency}`);
      return askHuman(gw, `Cash out to the bank account: ${amount / 100} ${currency}`, { amount, currency } as unknown as Json, async () => (await a.cashOut(amount, currency)) as unknown as Json);
    },
  }];
}

/** How many units vote: needed exactly when securities vote. */
const votes = (b: { asset: string | null }, units: unknown): number | undefined => {
  if ((b.asset !== null) !== (units !== undefined)) throw new Error(b.asset !== null ? `units: how many of ${b.asset} vote` : 'people vote in this ballot: units are not needed');
  return units === undefined ? undefined : Number(units);
};
/** Secret ballot (spec 12 §Secret ballot): open, vote, see the result. A vote needs the person's confirmation. */
function voteTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  return [{
    name: 'accord_ballot_open', title: 'Open a ballot',
    description: 'Open a secret ballot on the network: a question, 2–20 options, a duration in hours. Every person with a passport in the network\'s membership list can vote, one vote each; nobody can see who voted how. hidden_hours — the votes are hidden until the end and then revealed by the voters\' agents during these hours (an agent that is off all that time loses its vote). circle — only these people vote: their cards (accord_voter_card) and what a passport claim must say; who may vote is visible to everyone, who has voted is not. asset — securities vote instead of people (their ISIN), one unit — one vote. The person confirms it. The result is the ballot id: send it to the voters.',
    input: z.object({ title: z.string(), options: z.array(z.string()).min(2).max(20), hours: z.number().positive().max(24 * 90), hidden_hours: z.number().positive().max(24 * 30).optional(),
      circle: z.object({ cards: z.array(z.record(z.string(), z.any())).min(3).max(5000), claim: z.string(), value: z.union([z.string(), z.number(), z.boolean()]) }).optional(), asset: z.string().optional() }),
    async run(x) {
      const o = { title: String(x.title), options: x.options as string[], ...(x.asset ? { asset: String(x.asset) } : {}), closeAt: Date.now() + Number(x.hours) * 3_600_000, ...(x.hidden_hours ? { revealMs: Math.round(Number(x.hidden_hours) * 3_600_000) } : {}) };
      const c = x.circle as { cards: never[]; claim: string; value: Json } | undefined;
      return askHuman(gw, `Ballot "${o.title}": ${o.options.join(' / ')}, until ${new Date(o.closeAt).toISOString().slice(0, 16)}${o.revealMs ? ', votes hidden until then' : ''}${c ? `, only for ${c.cards.length} people whose passport says ${c.claim}: ${c.value}` : ''}${o.asset ? `, by units of ${o.asset}` : ''}`,
        { ...o, ...(c ? { circle: { people: c.cards.length, claim: c.claim, value: c.value } } : {}) } as unknown as Json,
        async () => ({ ballot: await a.openBallot({ ...o, ...(c ? { circle: { cards: c.cards, fits: claims => claims[c.claim] === c.value } } : {}) }) }) as unknown as Json);
    },
  }, {
    name: 'accord_voter_card', title: 'Card for a ballot',
    description: 'For a ballot that is only for a circle of people (residents of a district, members of a club): the person\'s passport with only the claims the organizer asks for. Send the result to the organizer. The person confirms it.',
    input: z.object({ claims: z.array(z.string()).min(1).max(5) }),
    async run(x) {
      const claims = x.claims as string[];
      return askHuman(gw, `Show the organizer of a ballot from your passport: ${claims.join(', ')}`, { claims } as unknown as Json, async () => ({ card: await a.voterCard(claims) }) as unknown as Json);
    },
  }, {
    name: 'accord_ballot', title: 'Ballot',
    description: 'The question, the options, how many people have voted and the votes for each option; whether it is closed (the result is final). hidden — the votes are not visible until the end; unrevealed — how many hidden votes are not known. circle — how many people may vote, null — anyone with a passport. asset — not people but these securities vote, one unit — one vote; the tally is then in units.',
    input: z.object({ ballot: z.string() }),
    async run(x) { const b = await a.ballot(String(x.ballot)); if (!b) throw new Error('no such ballot'); return b as unknown as Json; },
  }, {
    name: 'accord_vote', title: 'Vote',
    description: 'The person\'s vote for an option (number from accord_ballot). The vote is secret: it is sent from a one-time key with a passport tag; voting a second time is not possible, but if the person has given the vote to somebody else, their own vote takes its place. In a ballot of securities (asset) units is needed: so many of the person\'s units stand still until the end of the ballot and then come back. The person confirms it.',
    input: z.object({ ballot: z.string(), choice: z.number().int().min(0), units: z.number().int().positive().optional() }),
    async run(x) {
      const b = await a.ballot(String(x.ballot));
      if (!b) throw new Error('no such ballot');
      if (b.closed) throw new Error('the ballot is closed');
      const opt = b.options[Number(x.choice)];
      if (opt === undefined) throw new Error(`options: ${b.options.map((o, i) => `${i} — ${o}`).join(', ')}`);
      const units = votes(b, x.units);
      return askHuman(gw, `Vote in "${b.title}": ${opt}${units ? ` — ${units} × ${b.asset}, locked until ${new Date(b.close_at).toISOString().slice(0, 16)}` : ''}`, { ballot: String(x.ballot), choice: Number(x.choice), option: opt, ...(units ? { units } : {}) } as unknown as Json, async () => {
        const r = await (units ? a.voteShares(String(x.ballot), Number(x.choice), units) : a.vote(String(x.ballot), Number(x.choice)));
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept the vote');
        return { voted: opt } as unknown as Json;
      });
    },
  }, {
    name: 'accord_vote_key', title: 'Key for somebody else\'s vote',
    description: 'Somebody wants the person to vote for them in a ballot: a one-time key to send to them (their agent calls accord_vote_give with it). from — any name for whoever gives the vote; the same one is needed later in accord_vote_for.',
    input: z.object({ ballot: z.string(), from: z.string().min(1) }),
    async run(x) { return { key: a.voteKey(String(x.ballot), String(x.from)) } as unknown as Json; },
  }, {
    name: 'accord_vote_give', title: 'Give the vote to somebody else',
    description: 'Give the person\'s vote in one ballot to whoever they trust: key — from that person\'s agent (accord_vote_key). They choose the option, not the person; the person can still vote themselves until the end, and then only their own vote counts. units — in a ballot of securities. Send the result to whoever gets the vote. The person confirms it.',
    input: z.object({ ballot: z.string(), key: z.string(), who: z.string().min(1).describe('who gets the vote, in the person\'s words'), units: z.number().int().positive().optional() }),
    async run(x) {
      const b = await a.ballot(String(x.ballot));
      if (!b || b.closed) throw new Error(b ? 'the ballot is closed' : 'no such ballot');
      if (!isDid(x.key)) throw new Error('key: from accord_vote_key of whoever gets the vote');
      const units = votes(b, x.units);
      return askHuman(gw, `Give your vote in "${b.title}" to ${String(x.who)}${units ? `: ${units} × ${b.asset}` : ''}. They will choose`, { ballot: String(x.ballot), who: String(x.who), options: b.options, ...(units ? { units } : {}) } as unknown as Json,
        async () => ({ given: await a.giveVote(String(x.ballot), x.key as Did, units) }) as unknown as Json);
    },
  }, {
    name: 'accord_vote_for', title: 'Vote for somebody else',
    description: 'Cast a vote somebody has given to the person: given — what they sent, from — the name used in accord_vote_key. The person confirms the choice.',
    input: z.object({ from: z.string().min(1), given: z.record(z.string(), z.any()), choice: z.number().int().min(0) }),
    async run(x) {
      const given = x.given as unknown as VoteProxy, b = await a.ballot(String(given.ballot)), opt = b?.options[Number(x.choice)];
      if (!b || b.closed) throw new Error(b ? 'the ballot is closed' : 'no such ballot');
      if (opt === undefined) throw new Error(`options: ${b.options.map((o, i) => `${i} — ${o}`).join(', ')}`);
      return askHuman(gw, `Vote for ${String(x.from)} in "${b.title}": ${opt}`, { ballot: given.ballot, from: String(x.from), option: opt } as unknown as Json, async () => {
        const r = await a.voteFor(String(x.from), given, Number(x.choice));
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept the vote');
        return { voted: opt, for: String(x.from) } as unknown as Json;
      });
    },
  }];
}

/** Spheres: list them, open one, call a tool of an open sphere (for clients that do not refresh the list). */
function sphereTools(sp: SphereControl): Tool[] {
  return [{
    name: 'accord_spheres', title: 'Spheres',
    description: 'Sets of tools for different kinds of deals. Open ones are already in the list of tools; open a closed one with accord_open_sphere when you need it. A search with a sphere\'s schema opens it automatically.',
    input: z.object({}),
    async run() { return sp.list() as unknown as Json; },
  }, {
    name: 'accord_open_sphere', title: 'Open a sphere',
    description: 'Open a sphere: its tools will appear in the list (the client receives tools/list_changed). Returns their descriptions; if your client has not refreshed the list, call them through accord_call.',
    input: z.object({ name: z.string().describe('sphere name from accord_spheres') }),
    async run(x) { return { opened: String(x.name), tools: sp.open(String(x.name)).map(toolCard) } as unknown as Json; },
  }, {
    name: 'accord_call', title: 'Call a sphere tool',
    description: 'Call a tool of an open sphere by name, if your client does not show the new tools after accord_open_sphere.',
    input: z.object({ tool: z.string(), arguments: z.record(z.string(), z.any()).optional() }),
    async run(x) {
      const t = sp.tools().find(y => y.name === x.tool);
      if (!t) throw new Error(`no tool ${String(x.tool)} in the open spheres — call accord_open_sphere first`);
      const args = t.input.safeParse(x.arguments ?? {});
      if (!args.success) throw new Error(`invalid arguments: ${args.error.message}`);
      return t.run(args.data as Record<string, unknown>);
    },
  }];
}

/** Payee for AP2: the did of the find's author and their name from the passport. */
export function payeeOf(h: Hit): { id: string; name: string } {
  const c = (h.claims ?? {}) as Record<string, unknown>;
  return { id: h.author, name: String(c.legal_name ?? c.name ?? h.author) };
}

/**
 * An action that moves money or speaks in the person's name runs only after they confirm it
 * in the gateway. The AI gets a confirmation number; the result arrives as an action.done event.
 */
export function askHuman(gw: Gateway, title: string, details: Json, action: () => Promise<Json>, payment?: PaymentRequest): Json {
  const c = gw.requestConfirmation(title, details, action, undefined, payment);
  return { confirmation: c.id, status: 'waiting for the person\'s confirmation', summary: details,
    next: 'Ask the person to confirm in the gateway. Then call accord_next_event: confirmation.confirmed, declined or expired will arrive, then action.done with the result.'
      + (payment ? ' This is a payment: if the person has granted open AP2 mandates, it can be paid without them (ap2_checkout, then ap2_pay).' : '') } as unknown as Json;
}

export type { Did };
