// The other side: an agent orders a job. bun examples/start/customer.ts "<text>" [address of the worker]
import { HttpChannel, createEnvelope, request, type HashId, type Json } from '../../../accord-core/src/index.ts';
import { shutdownZk, type DealEvent } from '../../../accord-chain/src/index.ts';
import { PROFILE, MT_RESULT, plan, digest, type QuoteTerms } from './profile.ts';
import { network, person } from './network.ts';

const [job = 'hello, accord', url = 'http://127.0.0.1:7460'] = process.argv.slice(2);
const net = await network(), agent = await person(net, 'customer', 'First Customer');
const done = new Map<string, string>(); let wake = () => {};
agent.deals.watch((e: DealEvent) => { const f = e.change.fact as { event?: string; data?: { digest?: string } } | undefined; if (e.kind === 'fact' && f?.event === 'done') { done.set(e.escrow, String(f.data?.digest)); wake(); } });

// who is it? The passport is checked against the accreditors we trust
const worker = await agent.nodes.add(url);
console.log(`found: ${worker.claims.legal_name}, passport valid until ${worker.credential.expires_at.slice(0, 10)}`);

const quote = await agent.deals.requestQuote(worker.did, url, { job }), q = quote.terms as unknown as QuoteTerms;
if (q.job !== job) throw new Error('the quote is for another job');
console.log(`price: ${q.price.amount / 100} ${q.price.currency}`);

// both sign the same terms; the network will carry out the plan
const ref = `job:${quote.id}`;
const deal = await agent.deals.propose({ profile: PROFILE, roles: { customer: agent.did, worker: worker.did }, quotes: [quote], urls: { [worker.did]: url },
  terms: { payment: { mode: 'chain-escrow', chain: net.chain.did, chain_url: net.chain.url, currency: q.price.currency, plan,
    keys: { customer: agent.dealKey(ref), worker: q.deal_key }, pay_to: { customer: agent.payTo(), worker: q.pay_to } } } as unknown as Json });
if (!deal.ok) throw new Error(`refused: ${deal.refusals.map(x => x.reason).join('; ')}`);
agent.party!.bind(ref, deal.id);
const paid = await agent.deals.fund(deal.id, [{ cap: q.price.amount, to: q.pay_to }]);
if (!paid.ok) throw new Error(`the payment was not locked: ${paid.error}`);
console.log(`agreement ${deal.id}: signed by both, the payment is locked in the network`);

if (!done.has(deal.id)) await new Promise<void>(ok => { wake = () => { if (done.has(deal.id)) ok(); }; });
const reply = await request(new HttpChannel(url), agent.keys, createEnvelope(agent.keys, { to: worker.did, type: MT_RESULT, body: { agreement: deal.id } }), MT_RESULT);
const { result } = reply.body as { result: string };
if (digest(result) !== done.get(deal.id)) throw new Error('the result is not the one announced in the network');
console.log(`result: ${result}`);
const f = await agent.deals.fact(deal.id as HashId, 'accepted');
console.log(f.ok ? 'accepted: the worker is paid' : `refused: ${f.error}`);
agent.close(); await shutdownZk();
