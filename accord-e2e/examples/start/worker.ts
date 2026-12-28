// Your own kind of participant, from scratch: does a job for a fee. bun examples/start/worker.ts
// Here the job is turning a text into capital letters: put your own into work() and price().
import { AccordError, replyTo, type HashId, type Json } from '../../../accord-core/src/index.ts';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { PROFILE, MT_RESULT, plan, same, digest, type QuoteTerms, type Payment } from './profile.ts';
import { network, organization } from './network.ts';

const price = (job: string) => 100 * job.length;            // minor units: 1 ruble per character
const work = async (job: string) => job.toUpperCase();

const net = await network();
const { node, serve } = await organization(net, 'worker', 7460, 'My First Service');
const results = new Map<string, string>();
const quoteOf = (id: string) => node.deals().deal(id as HashId)?.agreement.offer.quotes.find(q => q.issuer === node.did)?.terms as unknown as QuoteTerms | undefined;

serve({
  behavior: {
    // 1. someone asks for a price. deal_key — our one-time key for this deal, pay_to — our hidden address for the payment
    quote: async req => {
      const job = (req.body as { job?: unknown } | null)?.job;
      if (typeof job !== 'string' || !job || job.length > 1000) throw new AccordError('bad_request', '{ job }: a text of up to 1000 characters');
      const terms: QuoteTerms = { job, price: { amount: price(job), currency: net.currency }, deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() };
      return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
    },
    // 2. an agreement arrives for signing. Whatever is not checked here, we have agreed to
    accept: async (offer, { roles, myQuotes }) => {
      const no = (why: string) => new AccordError('forbidden', why);
      const q = myQuotes[0]?.terms as unknown as QuoteTerms | undefined, p = (offer.terms as unknown as { payment?: Payment }).payment;
      if (!q || roles.join() !== 'worker' || Object.keys(offer.roles).sort().join() !== 'customer,worker') throw no('roles must be customer and worker, with our quote');
      if (p?.mode !== 'chain-escrow' || p.chain !== net.chain.did || p.currency !== q.price.currency || !same(p.plan, plan)) throw no('the payment does not follow the profile');
      if (p.keys?.worker !== q.deal_key) throw no('our key must be from our quote');
    },
    // 3. deal events from the network; replay — after a restart we are told again what we missed
    replay: true,
    escrow: async (e: DealEvent) => {
      const q = quoteOf(e.escrow);
      if (!q) return;
      if (e.kind === 'claimed') { await node.party!.idle(); console.log(`paid for ${e.escrow}; in the wallet: ${node.party!.wallet.balance(net.currency) / 100} ${net.currency}`); return; }
      // the amount is visible only to us and the customer: check it before working
      if (e.kind !== 'line' || e.line?.opening?.recipient.owner !== node.payTo().owner || e.line.opening.cap !== q.price.amount) return;
      const result = await work(q.job);
      results.set(e.escrow, result);
      if (node.party!.deal(e.escrow)?.facts.some(f => f.event === 'done')) return;
      const r = await node.fact(e.escrow as HashId, 'done', { digest: digest(result) });
      console.log(r.ok ? `job ${e.escrow} is done` : `"done" was not accepted: ${r.error}`);
    },
  },
  // 4. our own message: the customer collects the result
  extra: {
    [MT_RESULT]: async env => {
      const id = String((env.body as { agreement?: unknown } | null)?.agreement), d = node.deals().deal(id as HashId), result = results.get(id);
      if (!result || d?.agreement.offer.roles.customer !== env.from) throw new AccordError('not_found', 'no such job of yours');
      return replyTo(node.keys, env, { type: MT_RESULT, body: { result } });
    },
  },
});
console.log(`"${node.config().name}" is open: ${node.config().public_url}  ${node.did}`);
