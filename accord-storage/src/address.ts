// Addresses received from others (a participant's node, a journal mirror): the service itself connects there, so an address inside its own
// network would let a stranger reach what is closed from outside.
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

// two lists: one common list would apply the rule for mapped addresses to all of IPv4
const inner4 = new BlockList(), inner6 = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) inner4.addSubnet(net, bits, 'ipv4');
// IPv4 inside IPv6 (mapped, compatible, NAT64, 6to4) has no use in a participant's address
for (const [net, bits] of [['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) inner6.addSubnet(net, bits, 'ipv6');

export const isInnerIp = (ip: string): boolean => { const v = isIP(ip); return v === 4 ? inner4.check(ip, 'ipv4') : v === 6 ? inner6.check(ip, 'ipv6') : true; };
/** The service listens only on this machine (a local demonstration, tests): its participants are here too. */
export const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || /^127\./.test(host);

/**
 * http(s) and not an inner address; a name is resolved, and none of its addresses may be inner. Check before every connection, not only
 * once: a name can later start pointing elsewhere. local — inner addresses are allowed (the service's explicit setting).
 */
export async function outerUrl(raw: unknown, local: boolean): Promise<string> {
  let u: URL;
  try { u = new URL(String(raw)); } catch { throw new Error('not an address'); }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) throw new Error('only http(s), without a name and password');
  if (local) return u.toString();
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => { throw new Error('the name is not found'); })).map(a => a.address);
  if (!ips.length || ips.some(isInnerIp)) throw new Error('an address inside a private network');
  return u.toString();
}
