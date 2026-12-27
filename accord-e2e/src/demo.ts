// Ручная демонстрация: весь мир Accord на фиксированных портах, данные в ./data.
// Запуск: bun run demo   (остановка — Ctrl+C). ACCORD_DEMO_EXIT=1 — поднять, показать и сразу выйти.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startWorld, REPO, CUR } from './world.ts';
import { Issuer, MemoryAccounts, issuerServe } from '../../accord-issuer/src/index.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';

const dir = new URL('../data/', import.meta.url).pathname;
const w = await startWorld({ dir, second: true, ports: { accreditor: 7100, verifier: 7200, indexer: 7300, indexer2: 7301, shop: 7400, shop2: 7401, carrier: 7500, chain: 7600 } });
// шлюз для внешних ИИ-агентов: своя личность человека, зона и адрес из примера заказа
const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const gw = await Gateway.init(dir + 'gateway', { zone: order.zone, address: order.address });
const gs = await startGateway(gw, { port: 7700, chain: w.chain, extraTools: commerceTools({ chain: w.chain, arbiters: w.buyerArbiters }) });
// эмитент мира — банк (ADR 0102): у людей и организаций счета; недостающее для оплаты банк выпускает со счёта
// в момент сделки, выручку участники выводят на счёт
const accounts = new MemoryAccounts();
const bank = new Issuer(w.issuer, accounts, { currencies: [CUR] });
const bs = issuerServe(bank, 7800, '127.0.0.1', 'Банк-эмитент');
const bankRef = { did: bank.did, url: `http://127.0.0.1:${bs.port}` };
const holders = new Map<string, string>([[w.agent.did, 'покупатель'], [gw.agent.did, 'человек за шлюзом'], [w.shop.node.did, 'магазин'], [w.shop2!.node.did, 'магазин 2'], [w.carrier.node.did, 'служба доставки']]);
accounts.open(w.agent.did, CUR, 5_000_000);
accounts.open(gw.agent.did, CUR, 1_000_000);
for (const d of [w.shop.node.did, w.shop2!.node.did, w.carrier.node.did]) accounts.open(d, CUR);
w.agent.setBankAccount(bankRef);
gw.agent.setBankAccount(bankRef);
accounts.listen((h, c, b) => console.log(`${new Date().toISOString().slice(11, 19)}  банк: счёт «${holders.get(h) ?? h}» — ¤${b / 100} (${c})`));
const rel = (p: string) => p.replace(new URL('../../', import.meta.url).pathname, '../');

console.log(`
Мир Accord поднят. Данные: ${dir}

  аккредитор        ${w.accreditorUrl}   ${w.accreditor.did}
  верификатор       ${w.verifierUrl}   ${w.verifier.did}
  сеть Accord          ${w.chain.url}   ${w.chain.did}   (сеть «${w.chain.chain}», один валидатор)
  индексатор 1      ${w.indexers[0]!.url}   ${w.indexers[0]!.ix.did}
  индексатор 2      ${w.indexers[1]!.url}   ${w.indexers[1]!.ix.did}
  магазин           ${w.shop.url}   ${w.shop.node.did}
  магазин 2         ${w.shop2!.url}   ${w.shop2!.node.did}   (другой город, только у индексатора 1)
  служба доставки   ${w.carrier.url}   ${w.carrier.node.did}
  банк-эмитент      ${bankRef.url}   ${bank.did}   (счета в ${CUR}; в сеть — только выпуск и гашение)
  агент покупателя  ${rel(w.dir)}me   ${w.agent.did}   кошелёк ¤${w.bal(w.agent.party) / 100}, счёт в банке ¤${accounts.balance(w.agent.did, CUR)! / 100}

Оплата — со счёта в банке: не хватает в кошельке — банк в момент блокировки оплаты выпускает недостающее
и списывает со счёта. Кошелёк ИИ-агента за шлюзом пуст: всё оплачивается со счёта человека (¤${accounts.balance(gw.agent.did, CUR)! / 100}).
Движения по счетам банк печатает здесь же, в момент изменения.

ИИ-агент через шлюз — одна ссылка: ${gs.url}
  MCP:                    ${gs.mcpUrl}
  A2A (карточка агента):  ${gs.agentCardUrl}
  обычным текстом:        ${gs.docUrl}
  подтверждения (только для вас, ссылку ИИ не давайте):
                          ${gs.confirmUrl}
  подключить Claude Code: claude mcp add --transport http accord ${gs.mcpUrl}
  и сказать ему, например: «подключись к индексатору ${w.indexers[0]!.url} и купи белой краски литра на 2–3 с доставкой»

Или вручную (в другом терминале):

  cd ../accord-agent
  bun run cli search --data ../accord-e2e/data/me --query examples/queries/paint-large.json
  bun examples/commerce/buy.ts --data ../accord-e2e/data/me --chain ${w.chain.did}=${w.chain.url} --chain-id ${w.chain.chain} --arbiter ${w.arbiters[0]!.a.did}=${w.arbiters[0]!.url} --query examples/queries/paint-large.json --quantity 1
  bun run cli deals --data ../accord-e2e/data/me
  bun run cli watch --data ../accord-e2e/data/me --chain ${w.chain.url} --chain-id ${w.chain.chain}   # в отдельном терминале: события сделок — сразу

  # исполнение (id соглашения — из вывода buy):
  cd ../accord-node
  bun run cli fact <id> handed_over --data ../accord-e2e/data/shop
  bun run cli fact <id> delivered --data ../accord-e2e/data/carrier
  cd ../accord-agent
  bun run cli fact <id> received --data ../accord-e2e/data/me --chain ${w.chain.url} --chain-id ${w.chain.chain}

  # остаток кошелька — на счёт в банке (в сети гашение без имени держателя; банк зачисляет по секрету):
  bun run cli cash-out 10000 --currency ${CUR} --data ../accord-e2e/data/me --chain ${w.chain.url} --chain-id ${w.chain.chain}
  # банк задан демонстрацией; свой задаётся так: bun run cli bank-set ${bank.did}=${bankRef.url} --data …

  # события приходят сами: смотрите вывод watch у покупателя; свои строки стороны забирают сами.
  # Суммы и стороны в сети скрыты: в блоках — только хеши строк и одноразовые ключи сделки.

Остановка — Ctrl+C.
`);

if (process.env.ACCORD_DEMO_EXIT) { gs.stop(true); bs.stop(true); w.stop(); process.exit(0); }
process.on('SIGINT', () => { gs.stop(true); bs.stop(true); w.stop(); console.log('\nостановлено'); process.exit(0); });
