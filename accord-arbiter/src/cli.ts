// Командная строка арбитра.
import { parseArgs } from 'node:util';
import { Arbiter } from './arbiter.ts';
import { startServer } from './server.ts';
import type { HashId } from 'accord-core';

const HELP = `accord-arbiter — арбитр Accord

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или ACCORD_DATA (по умолчанию ./data)

  init [--public-url http://127.0.0.1:7800] [--name <название>] [--bracket 100000:2000 --bracket 1000000:15000 --bracket :80000 --currency RUB]
                                           тариф — корзины «до суммы:плата» (в минимальных единицах; пустая сумма —
                                           без границы): плата одна на всю корзину и не выдаёт сумму сделки;
                                           каждая граница — не меньше чем вдвое выше прежней; платит проигравший
  apply-accreditation --accreditor <did>=<url> --stake <сумма> [--currency THB] --name <название>   (депозит — в сети Accord из настроек узла)
                                           депозит в леджере в пользу аккредитора и заявка на аккредитацию
  accreditation-wait                       дождаться решения аккредитора (придёт само)
  serve [--port 7800] [--host 127.0.0.1]   согласие быть арбитром, приём заявлений и доказательств
  cases                                    дела
  keys rotate [--next <файл>] [--after <файл>]   сменить ключи (did тот же): запись о смене — в журнал
  show <id-сделки>                         дело и сделка целиком: условия, факты, заявления, доказательства
  rule <id-сделки> --pay seller=<сумма>,carrier=<сумма> [--forfeit buyer|seller] --reason <текст>
                                           вынести решение: суммы в минимальных единицах (не указанным — 0);
                                           --forfeit — чей залог удержать (проигравший платит арбитру);
                                           остальное вернётся. Леджер выплатит сразу.
`;
const { values: o, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, name: { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, 
  pay: { type: 'string' }, accreditor: { type: 'string' }, ledger: { type: 'string' }, stake: { type: 'string' }, reason: { type: 'string' }, forfeit: { type: 'string' }, bracket: { type: 'string', multiple: true }, currency: { type: 'string' } } });
/** --bracket 100000:2000 → { upto: 100000, fee: 2000 }; --bracket :80000 → { upto: null, fee: 80000 }. */
const bracket = (s: string) => { const [u, f] = s.split(':'); if (f === undefined || !/^\d+$/.test(f) || (u !== '' && !/^\d+$/.test(u!))) throw new Error(`--bracket <до суммы>:<плата>, получено «${s}»`); return { upto: u === '' ? null : Number(u), fee: Number(f) }; };
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
try {
  switch (cmd) {
    case 'init': console.log(`создан арбитр ${(await Arbiter.init(dir, { public_url: o['public-url'] ?? null, ...(o.name ? { name: o.name } : {}), ...(o.bracket?.length ? { tariff: { currency: o.currency ?? 'RUB', brackets: o.bracket.map(bracket) } } : {}) })).did}`); break;
    case 'apply-accreditation': {
      const pair = (s: string | undefined, what: string) => { if (!s?.includes('=')) throw new Error(what); return { did: s.slice(0, s.indexOf('=')) as never, url: s.slice(s.indexOf('=') + 1) }; };
      const acc = pair(o.accreditor, '--accreditor <did>=<url>');
      const a = await Arbiter.open(dir);
      const c = a.node.config().chain;
      if (!c) throw new Error('арбитр не подключён к сети: accord-node chain --url … --id …');
      await a.node.connectChain(c);
      const st = await a.applyForAccreditation({ accreditor: acc.did, url: acc.url, stake: Number(o.stake ?? 0), currency: o.currency ?? 'THB', name: o.name ?? 'Арбитр' });
      a.node.stopWatching();
      console.log(`заявка подана: ${st.application_id}; депозит ${o.stake} ${o.currency ?? 'THB'} заблокирован (операция ${st.stake.id})`);
      process.exit(0);
    }
    case 'accreditation-wait': { console.log('жду решения аккредитора…'); console.log(`решение: ${await (await Arbiter.open(dir)).awaitAccreditation()}`); process.exit(0); }
    case 'serve': {
      const a = await Arbiter.open(dir);
      const c = a.node.config().chain;
      if (c) await a.node.connectChain(c);
      const s = startServer(a, Number(o.port ?? 7800), o.host ?? '127.0.0.1');
      a.onCase(c => console.log(`${new Date().toISOString()}  дело ${c.agreement}: ${c.status}${c.statement ? ' — ' + c.statement : ''}`));
      console.log(`арбитр ${a.did} слушает http://${s.hostname}:${s.port}`);
      break;
    }
    case 'keys': {
      if (arg !== 'rotate') throw new Error('keys rotate [--next <файл>] [--after <файл>]');
      const n = (await Arbiter.open(dir)).node, ch = n.config().chain;
      if (ch) await n.connectChain(ch);
      const r = await n.rotateKeys({ ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}) });
      console.log(`ключи сменены: набор ${r.rotation.n}, did тот же (${n.did}). Новый запасной секрет — унесите с машины.`);
      process.exit(0);
    }
    case 'cases': for (const c of (await Arbiter.open(dir)).cases()) console.log(`${c.agreement}  ${c.status}  ${c.statement ?? '(заявления нет)'}  доказательств: ${c.evidence.length}`); break;
    case 'show': {
      if (!arg) throw new Error('show <id-сделки>');
      const a = await Arbiter.open(dir);
      console.log(JSON.stringify({ case: a.case(arg as HashId), agreement: a.node.deals().deal(arg as HashId)?.agreement.offer }, null, 2));
      break;
    }
    case 'rule': {
      if (!arg || !o.pay || !o.reason) throw new Error('rule <id> --pay seller=…,carrier=… --reason …');
      const amounts = Object.fromEntries(o.pay.split(',').map(kv => { const [k, v] = kv.split('='); return [k!, Number(v)]; }));
      const a = await Arbiter.open(dir);
      const c = a.node.config().chain;
      if (!c) throw new Error('арбитр не подключён к сети: accord-node chain --url … --id …');
      await a.node.connectChain(c);
      const v = await a.rule(arg as HashId, { amounts, reason: o.reason, ...(o.forfeit ? { forfeit: o.forfeit.split(',') } : {}) });
      a.node.stopWatching();
      console.log(`решение вынесено (блок ${v.height}); стороны заберут свои строки сами`);
      process.exit(0);
    }
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
