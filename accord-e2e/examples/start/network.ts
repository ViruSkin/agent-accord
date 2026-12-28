// Joining the running demo network (bun run demo). The demo writes the addresses of its participants to data/network.json; in a real
// network these are the participants you yourself choose to trust.
import { existsSync, readFileSync } from 'node:fs';
import type { Did } from '../../../accord-core/src/index.ts';
import { Node, startServer } from '../../../accord-node/src/index.ts';
import { Agent } from '../../../accord-agent/src/index.ts';

type Peer = { did: Did; url: string };
export interface Network { currency: string; chain: Peer & { chain: string }; accreditor: Peer; verifier: Peer; indexer: Peer; bank: Peer }

const DATA = new URL('../../data/', import.meta.url).pathname;
export async function network(): Promise<Network> {
  const net = existsSync(DATA + 'network.json') ? JSON.parse(readFileSync(DATA + 'network.json', 'utf8')) as Network : null;
  if (net && await fetch(net.chain.url).then(() => true, () => false)) return net;
  console.error('The demo network is not running. Start it in another terminal: bun run demo');
  process.exit(1);
}

/**
 * An organization: keys, a passport from the verifier, a connection to the settlement network. serve() opens it to others.
 * The keys stay in data/start/<folder>: the same folder is the same participant. A restart of the demo erases them.
 */
export async function organization(net: Network, folder: string, port: number, legalName: string) {
  const dir = `${DATA}start/${folder}`, node = existsSync(dir) ? await Node.open(dir) : await Node.init(dir);
  node.setConfig({ name: legalName, public_url: `http://127.0.0.1:${port}` });
  await node.connectChain(net.chain);
  if (!node.credentialState()?.credential) {
    await node.applyCredential(net.verifier.did, net.verifier.url, { legal_name: legalName });
    await node.awaitCredential();
  }
  return { node, serve: (o: Parameters<typeof startServer>[3]) => startServer(node, port, '127.0.0.1', o) };
}

/** A person's agent: keys, a passport, a bank account to pay from, whose passports to trust. */
export async function person(net: Network, folder: string, name: string): Promise<Agent> {
  const dir = `${DATA}start/${folder}`, agent = existsSync(dir) ? await Agent.open(dir) : await Agent.init(dir);
  if (!agent.credentialState()?.credential) {
    await agent.applyCredential(net.verifier.did, net.verifier.url, { name, birth_date: '1990-01-01' });
    await agent.awaitCredential();
  }
  agent.addAccreditor(net.accreditor.did, net.accreditor.url);
  agent.setBankAccount({ did: net.bank.did, url: net.bank.url });
  await agent.connectChain(net.chain);
  return agent;
}
