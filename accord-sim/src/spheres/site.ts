// What a sphere gets from the world, and what it gives back. A sphere is one file: its registry, its services, its people and the
// stories they live. The world itself knows nothing about them (see index.ts for the list).
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { CallResult, Did, HashId, Json, KeyPair, MessageHandler, TrustFeed, StreamHandler } from 'accord-core';
import type { DealEvent, Party, ReserveTrust } from '../../../accord-chain/src/index.ts';
import type { Verifier, VerifierPolicy } from '../../../accord-verifier/src/index.ts';
import type { Indexer } from '../../../accord-indexer/src/index.ts';
import type { Node, Reserve, startServer } from '../../../accord-node/src/index.ts';
import type { Agent } from '../../../accord-agent/src/index.ts';
import type { ArbiterChoice } from '../../../accord-agent/examples/commerce/buy.ts';
import type { Rand } from '../random.ts';
import type { Participant } from '../world.ts';

export type Serve = Parameters<typeof startServer>[3];
export interface Registry { v: Verifier; url: string }
export interface Member { node: Node; did: Did; url: string }
/** Another money of the world and the shares of its companies. */
export const FOREIGN = 'EUR', SHARES = ['TH0000AAA018', 'TH0000BBB020'];
/** What is in the wallet from the start (the rest comes from the bank account at the moment of payment): a unit and how much. */
export type Cash = Record<string, number>;
export interface Site {
  dir: string; currency: string;
  chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  accreditor: { did: Did; url: string };
  /** Everyone accredited now, live: arbiters for the people, their dids for the services, the whole view of trust. */
  arbiters: ArbiterChoice; accepted: Did[]; feed: TrustFeed;
  /** The last signed price of every share, from the share market if it works in this world. */
  prices: Map<string, CallResult>;
  /** The notary of the world: an ordinary passport of an organization. */
  notary: Registry;
  /** A registry of the sphere, accredited by the state. */
  registry(id: string, name: string, policy: VerifierPolicy, kinds: ('person' | 'organization' | 'vehicle')[]): Promise<Registry>;
  /** The network trusts the passports of this registry: its people can act without showing which of them it is (common purses need it). */
  known(r: Registry): Promise<void>;
  /** An indexer of the sphere by its schema from accord-indexer/examples. */
  indexer(id: string, name: string, example: string, config?: { required_claims?: string[]; require_credential?: string[] },
    /** An indexer that also makes deals (a deposit for a listing): its wallet, and the messages it answers besides the usual ones. */
    extra?: (ix: Indexer, wallet: Party) => Promise<Record<string, MessageHandler>>): Promise<{ ix: Indexer; did: Did; url: string }>;
  /** A service: a node with a passport, on the network, with money for deposits, shown on the screen. */
  member(o: { id: string; role: string; name: string; from: Registry; kind?: 'person' | 'organization' | 'vehicle'; claims: Record<string, Json>; funds?: number; cash?: Cash; /** The service needs the network from its very beginning. */ connected?: true; serve(n: Node): Serve; where?: Pick<Participant, 'places' | 'zone' | 'profile'> }): Promise<Member>;
  /** A person with an agent, a passport of the sphere and money in the bank. */
  person(o: { id: string; name: string; from: Registry; claims?: Record<string, Json>; area: string; funds?: number; cash?: Cash; indexers?: { did: Did; url: string }[] }): Promise<Agent>;
  /** The regulator of those who owe to many people at once (ADR 0169): their stake is in its favor under judges, and the people check it by trust. */
  supervision: { trust: ReserveTrust; back(r: Reserve, amount: number): Promise<void> };
  add(p: Participant, keys?: KeyPair): Participant;
  /** Tell the screen who lives here now (it is told by itself when a sphere is ready). */
  introduce(): void;
  /** The name of a participant by the beginning of its key. */
  who(key: string): string | undefined;
  onStop(fn: () => void): void;
}
/** Tools of a story: a random choice, a human pause, a line in the log. */
export interface Tell { r: Rand; pause(min: number, max: number): Promise<unknown>; log(s: string): void; /** How much longer a group has to gather: a calm world runs on a slow server, where three payments take more than a minute. */ patience?: number }
export interface Sphere { id: string; /** One story from a wish to the money paid out. */ story(t: Tell): Promise<void> }
export type StartSphere = (s: Site) => Promise<Sphere>;

export const REPO = (name: string) => new URL(`../../../${name}/`, import.meta.url).pathname;
export const readJson = <T>(repo: string, path: string) => JSON.parse(readFileSync(join(REPO(repo), path), 'utf8')) as T;
export const DAY = 86_400_000, MINUTE = 60_000;
export type { StreamHandler };

/** Wait until something is true of the deal: by its events, never by asking again and again. */
export const until = (p: Party, id: HashId, ok: (d: NonNullable<ReturnType<Party['deal']>>) => boolean) => new Promise<void>(res => {
  let off = () => {};
  const look = (e?: DealEvent) => { if (e && e.escrow !== id) return; const d = p.deal(id); if (d && ok(d)) { off(); res(); } };
  off = p.on(look); look();
});
export const closed = (p: Party, id: HashId) => until(p, id, d => !!d.closed);
/** The role has put its own money into the deal. */
export const deposited = (p: Party, id: HashId, role: string) => until(p, id, d => d.lines.some(l => l?.funder === role));
/** Publish inside a story and wait for the indexer's receipt: a record is found only after the indexer has taken it in. */
export async function listed<T>(ix: Indexer, n: Node, publish: () => Promise<T>): Promise<T> {
  let seq = -1, last = -1, done = () => {};
  const taken = new Promise<void>(r => { done = r; });
  const off = ix.onReceipt(r => { if (r.author !== n.did) return; seq = Math.max(seq, r.seq); if (last >= 0 && seq >= last) done(); });
  try {
    const out = await publish();
    last = (await n.log.head())!.seq;
    if (seq < last) await taken;
    return out;
  } finally { off(); }
}
export const must = (r: { ok: boolean; error?: string | null }, what: string) => { if (!r.ok) throw new Error(`${what}: ${r.error}`); };
/** Fingerprints of the photos in an act. */
export const photos = (r: Rand, n = 4) => Array.from({ length: n }, () => 'sha256:' + Array.from({ length: 64 }, () => r.int(0, 15).toString(16)).join(''));
