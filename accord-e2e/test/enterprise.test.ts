// An enterprise as one party (ADR 0127, 0128): its people buy in its name with its money by its rules — a buyer alone up to a limit, larger
// sums with one or two signatures; hiring, a new limit, dismissal.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(25_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveParticipant, type PurseMember } from '../../accord-core/src/index.ts';
import { Agent, type PurseQuestion } from '../../accord-agent/src/index.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import type { Node } from '../../accord-node/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { enterpriseCharter, hireBuyer, setLimit, dismiss } from '../../accord-agent/examples/enterprise/enterprise.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8'));
const order = json('examples/commerce/order.json'), bulbs = json('examples/queries/warm-bulbs-near.json');
const DAY = 86_400_000, policy = { confirm_ms: 2000, handover_ms: DAY, pickup_ms: DAY }, m = (amount: number) => ({ amount, currency: CUR });
const names = ['Pim', 'Krit', 'Anan', 'Dao'] as const;                       // a director, an accountant, a buyer, one more buyer
let w: World, company: Node, director: Agent, accountant: Agent, buyer: Agent, second: Agent, id: string, next: string;
const servers = new Map<string, ReturnType<typeof serveParticipant>>();
const member = (name: string, a: Agent): PurseMember => ({ name, did: a.did, url: `http://127.0.0.1:${servers.get(a.did)!.port}` });
const question = (a: Agent, text: string) => a.purses.until(() => a.purses.questions().find(q => q.title.includes(text))) as Promise<PurseQuestion>;
const yes = async (a: Agent, text: string) => { const q = await question(a, text); await a.purses.answer(q.id, true); return q; };
const shopping = (a: Agent, purse: string, title: string) => buy(a, { query: bulbs, quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, fulfillment: 'pickup',
  policy, onBehalf: { purse, title, principal: company.did } });
const booked = (a: Agent, purse: string, title: string) => a.purses.until(() => (a.purses as any).s.purses[purse]?.entries.find((e: { title: string }) => e.title === title));

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/enterprise/', import.meta.url).pathname, policy });
  company = (await w.org('company', { legal_name: 'Andaman Cafes', organization: true }, () => ({}))).node;
  await w.accreditChain(w.verifier.did, ['verifier']);
  const all: Agent[] = [];
  for (const name of names) {
    const a = await Agent.init(join(w.dir, name)); all.push(a);
    await a.applyCredential(w.verifier.did, w.verifierUrl, { name, birth_date: '1985-03-08' });
    const passport = a.awaitCredential(); await w.approveLast(); await passport;
    await a.addIndexer(w.indexers[0]!.ix.did, w.indexers[0]!.url); a.addAccreditor(w.accreditor.did, w.accreditorUrl);
    await a.connectChain(w.chain); await a.enrollPassport();
    const s = serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), log: a.log, port: 0, hostname: '127.0.0.1' });
    servers.set(a.did, s); a.purses.online(`http://127.0.0.1:${s.port}`);
  }
  [director, accountant, buyer, second] = all as [Agent, Agent, Agent, Agent];
  await w.mint(company.party!.address, 1_000_000); await company.party!.wallet.waitBalance(CUR, 1_000_000);
}, 60_000);
afterAll(async () => { for (const s of servers.values()) s.stop(true); for (const a of [director, accountant, buyer, second]) a?.close(); w?.stop(); await shutdownZk(); });

describe('enterprise', () => {
  test('the enterprise puts its money under rules; the buyer buys in its name without asking, the accountant sees the signed deal', async () => {
    director.purses.propose(enterpriseCharter({ name: 'Supplies', directors: [member('Pim', director)], accountants: [member('Krit', accountant)], buyers: [{ member: member('Anan', buyer), alone: m(40_000) }], one_signature: m(100_000) }));
    await Promise.all([accountant, buyer].map(a => yes(a, 'invites you')));
    [id] = await Promise.all([director, accountant, buyer].map(a => a.purses.until(() => a.purses.ids()[0]))) as [string];
    expect((await company.party!.transfer(director.purses.address(id), 800_000, CUR)).error ?? '').toBe('');
    await Promise.all([director, accountant, buyer].map(a => a.party!.purseWallet(id).waitUntil(() => a.purses.balance(id, CUR) === 800_000)));
    await expect(shopping(buyer, id, 'too early')).rejects.toThrow('no valid power of attorney');
    expect(await buyer.acceptPower(company.grantPower(buyer.did, { profiles: ['commerce'], roles: ['buyer'] }, { ttlMs: 365 * DAY }))).toBe(true);
    const r = await shopping(buyer, id, 'lamps for the terrace');
    expect(r.refusals ?? []).toEqual([]);
    expect((await booked(accountant, id, 'lamps for the terrace')).deal).toMatchObject({ parties: { buyer: buyer.did, seller: w.shop.node.did }, in_the_name_of: { buyer: company.did } });
  });

  test('money out: one signature is not enough above the sum, the director and the accountant decide together', async () => {
    const before = company.party!.wallet.balance(CUR);
    const paying = buyer.purses.pay(id, company.party!.address, m(300_000), 'back to the main account');
    const q = await question(accountant, 'back to the main account');
    expect(JSON.stringify(q.details)).toContain('an address outside the purse');
    await accountant.purses.answer(q.id, true);
    expect(await Promise.race([paying.then(() => 'paid'), Bun.sleep(300).then(() => 'waiting')])).toBe('waiting');
    await yes(director, 'back to the main account');
    expect((await paying).error ?? '').toBe('');
    await company.party!.wallet.waitBalance(CUR, before + 300_000);
  });

  test('a new buyer joins the open purse and buys; a lower limit makes the first one ask', async () => {
    const power = hireBuyer(company, director, id, { member: member('Dao', second), alone: m(40_000) }, { profiles: ['commerce'] });
    await yes(second, 'invites you'); await second.acceptPower(power);
    await second.purses.until(() => second.purses.ids().includes(id));
    await booked(second, id, 'lamps for the terrace');                       // the book from the beginning
    await second.party!.purseWallet(id).waitUntil(() => second.purses.balance(id, CUR) === director.purses.balance(id, CUR));
    expect((await shopping(second, id, 'lamps for the office')).refusals ?? []).toEqual([]);
    await setLimit(director, id, { member: member('Anan', buyer), alone: m(1_000) });
    await buyer.purses.until(() => buyer.purses.charter(id).rules.some(r => r.max?.amount === 1_000));
    const buying = shopping(buyer, id, 'lamps for the kitchen');
    const q = await yes(accountant, 'lamps for the kitchen');
    expect(JSON.stringify(q.details)).toContain(company.did);
    expect((await buying).refusals ?? []).toEqual([]);
  });

  test('dismissal: neither the name nor the money of the enterprise, nothing to take; the others go on', async () => {
    const all = director.purses.balance(id, CUR), own = buyer.party!.wallet.balance(CUR);
    next = await dismiss(company, director, id, buyer.did);
    await buyer.purses.until(() => !buyer.purses.ids().length);
    await expect(shopping(buyer, id, 'one last time')).rejects.toThrow('not a member');
    // with a purse of one's own, but in the enterprise's name: the shop asks the network about the power of attorney
    buyer.purses.propose({ name: 'Own', members: [member('Anan', buyer)], rules: [{ name: 'any', of: [buyer.did], votes: 1 }], change: { of: [buyer.did], votes: 1 }, share: 'none' });
    const mine = await buyer.purses.until(() => buyer.purses.ids()[0]);
    await expect(shopping(buyer, mine, 'in their name')).rejects.toThrow('no valid power of attorney');      // their own agent knows it is revoked
    (buyer as unknown as { powersGone: () => string[] }).powersGone = () => [];                              // and one that hides it does not get past the shop
    expect(await shopping(buyer, mine, 'in their name').then(r => JSON.stringify(r.refusals), e => (e as Error).message)).toContain('revoked');
    expect(buyer.party!.wallet.balance(CUR)).toBe(own);
    await second.purses.until(() => second.purses.ids().includes(next));
    await second.party!.purseWallet(next).waitUntil(() => second.purses.balance(next, CUR) === all);
    expect((await shopping(second, next, 'lamps for the hall')).refusals ?? []).toEqual([]);
  });
});
