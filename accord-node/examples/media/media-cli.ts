// Командная строка цифрового сервиса: пост автора канала (через свою службу — журнал пишет она), продажи.
//   bun examples/media/media-cli.ts post "текст" --data <папка> --url <адрес службы>
//   bun examples/media/media-cli.ts sales --data <папка>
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
      if (!url || !text) throw new Error('post "текст" --url <адрес службы>');
      const r = await request(new HttpChannel(url), node.keys, createEnvelope(node.keys, { to: node.did, type: 'media.admin.post', body: { text } }), 'media.admin.post');
      console.log(`пост опубликован (#${(r.body as { seq: number }).seq}), прочитают подписчики`);
      break;
    }
    case 'sales': for (const d of node.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${JSON.stringify((d.agreement.offer.terms as { what?: unknown }).what)}  ${d.updated_at}`); break;
    default: console.log('команды: post | sales'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
process.exit(0);
