// Command line of the digital service: a post by the channel's author (through their service — it writes the journal), sales.
//   bun examples/media/media-cli.ts post "text" --data <folder> --url <service address>
//   bun examples/media/media-cli.ts sales --data <folder>
import { parseArgs } from 'node:util';
import { request, createEnvelope, HttpChannel } from 'accord-core';
import { Node } from '../../src/index.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, text] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, url: { type: 'string' } } });
const node = await Node.open(o.data ?? 'data/media');
try {
  switch (cmd) {
    case 'post': {
      const url = o.url ?? node.config().public_url;
      if (!url || !text) throw new Error('post "text" --url <service address>');
      const r = await request(new HttpChannel(url), node.keys, createEnvelope(node.keys, { to: node.did, type: 'media.admin.post', body: { text } }), 'media.admin.post');
      console.log(`post published (#${(r.body as { seq: number }).seq}), subscribers can read it`);
      break;
    }
    case 'sales': for (const d of node.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${JSON.stringify((d.agreement.offer.terms as { what?: unknown }).what)}  ${d.updated_at}`); break;
    default: console.log('commands: post | sales'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
process.exit(0);
