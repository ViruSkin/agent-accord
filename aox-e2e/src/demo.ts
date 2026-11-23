// Ручная демонстрация: весь мир AOX на фиксированных портах, данные в ./data.
// Запуск: bun run demo   (остановка — Ctrl+C). AOX_DEMO_EXIT=1 — поднять, показать и сразу выйти.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startWorld, REPO } from './world.ts';
import { Gateway, startGateway } from '../../aox-gateway/src/index.ts';
import { commerceTools } from '../../aox-gateway/examples/commerce/purchase.ts';

const dir = new URL('../data/', import.meta.url).pathname;
const w = await startWorld({ dir, second: true, ports: { accreditor: 7100, verifier: 7200, indexer: 7300, indexer2: 7301, shop: 7400, shop2: 7401, carrier: 7500, ledger: 7600 } });
// шлюз для внешних ИИ-агентов: своя личность человека, зона и адрес из примера заказа
const order = JSON.parse(readFileSync(join(REPO('aox-agent'), 'examples/commerce/order.json'), 'utf8'));
const gw = await Gateway.init(dir + 'gateway', { zone: order.zone, address: order.address });
w.ledger.mint(gw.did, 1_000_000, 'RUB');
const ledger = { did: w.ledger.did, url: w.ledgerUrl };
const gs = await startGateway(gw, { port: 7700, ledgers: [ledger], extraTools: commerceTools({ ledger, arbiters: { trusted: w.arbiters.map(x => ({ did: x.a.did, url: x.url })) } }) });
const rel = (p: string) => p.replace(new URL('../../', import.meta.url).pathname, '../');

console.log(`
Мир AOX поднят. Данные: ${dir}

  аккредитор        ${w.accreditorUrl}   ${w.accreditor.did}
  верификатор       ${w.verifierUrl}   ${w.verifier.did}
  леджер            ${w.ledgerUrl}   ${w.ledger.did}
  индексатор 1      ${w.indexers[0]!.url}   ${w.indexers[0]!.ix.did}
  индексатор 2      ${w.indexers[1]!.url}   ${w.indexers[1]!.ix.did}
  магазин           ${w.shop.url}   ${w.shop.node.did}
  магазин 2         ${w.shop2!.url}   ${w.shop2!.node.did}   (другой город, только у индексатора 1)
  служба доставки   ${w.carrier.url}   ${w.carrier.node.did}
  агент покупателя  ${rel(w.dir)}me   ${w.agent.did}   баланс ${w.rub(w.agent.did) / 100} ₽

ИИ-агент через шлюз — одна ссылка: ${gs.url}
  MCP:                    ${gs.mcpUrl}
  A2A (карточка агента):  ${gs.agentCardUrl}
  обычным текстом:        ${gs.docUrl}
  подтверждения (только для вас, ссылку ИИ не давайте):
                          ${gs.confirmUrl}
  подключить Claude Code: claude mcp add --transport http aox ${gs.mcpUrl}
  и сказать ему, например: «подключись к индексатору ${w.indexers[0]!.url} и купи белой краски литра на 2–3 с доставкой»

Или вручную (в другом терминале):

  cd ../aox-agent
  bun run cli search --data ../aox-e2e/data/me --query examples/queries/paint-large.json
  bun examples/commerce/buy.ts --data ../aox-e2e/data/me --ledger ${w.ledger.did}=${w.ledgerUrl} --query examples/queries/paint-large.json --quantity 1
  bun run cli deals --data ../aox-e2e/data/me
  bun run cli watch --data ../aox-e2e/data/me     # в отдельном терминале: оплата и факты по сделкам — сразу

  # исполнение (id соглашения — из вывода buy):
  cd ../aox-node
  bun run cli fact <id> picked --payload '{"amount": 149000}' --data ../aox-e2e/data/shop
  bun run cli fact <id> handed_over --data ../aox-e2e/data/shop
  bun run cli fact <id> delivered --data ../aox-e2e/data/carrier
  cd ../aox-agent
  bun run cli fact <id> received --data ../aox-e2e/data/me

  # изменения оплаты и балансы приходят сами: смотрите вывод watch у покупателя;
  # оператор леджера видит свои книги: cd ../aox-ledger && bun run cli escrows --data ../aox-e2e/data/ledger

Остановка — Ctrl+C.
`);

if (process.env.AOX_DEMO_EXIT) { gs.stop(true); w.stop(); process.exit(0); }
process.on('SIGINT', () => { gs.stop(true); w.stop(); console.log('\nостановлено'); process.exit(0); });
