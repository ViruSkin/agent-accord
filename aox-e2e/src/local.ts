// Локальная сеть AOX: каждый участник — отдельный процесс из своего репозитория, запущенный его командной строкой.
// Запуск: bun run local   (Ctrl+C — остановить всё). --fresh — начать с чистых данных.
// PID процессов записываются в aox/.pids/local.pids, при остановке файл удаляется.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const repo = (n: string) => join(ROOT, n);
const D = join(repo('aox-e2e'), 'local-data');
const PIDS = join(ROOT, '.pids', 'local.pids');
const fresh = process.argv.includes('--fresh');
const P = { accreditor: 7100, verifier: 7200, indexer: 7300, shop: 7400, carrier: 7500, chain: 7600, gateway: 7700, arbiter: 7800, insurer: 7900 };
const url = (p: number) => `http://127.0.0.1:${p}`;
const did = (dir: string) => (JSON.parse(readFileSync(join(D, dir, 'keys.json'), 'utf8')) as { did: string }).did;

if (fresh) rmSync(D, { recursive: true, force: true });
mkdirSync(join(D, 'logs'), { recursive: true });
mkdirSync(join(ROOT, '.pids'), { recursive: true });
const firstRun = !existsSync(join(D, '.ready'));

/** Разовая команда участника; ждём её окончания. */
async function run(cwd: string, args: string[]): Promise<string> {
  const p = Bun.spawn(['bun', ...args], { cwd: repo(cwd), stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  if (await p.exited !== 0) throw new Error(`${cwd}: bun ${args.join(' ')}\n${out}${err}`);
  return out;
}

const children: { name: string; proc: ReturnType<typeof Bun.spawn> }[] = [];
/** Долгий процесс-служба. Готовность — по строке в его выводе (событие, не опрос). Вывод — в local-data/logs. */
async function start(name: string, cwd: string, args: string[], ready: string): Promise<void> {
  const proc = Bun.spawn(['bun', ...args], { cwd: repo(cwd), stdout: 'pipe', stderr: 'pipe' });
  children.push({ name, proc });
  appendFileSync(PIDS, `${proc.pid} bun ${args.join(' ')} (${cwd}) ${new Date().toISOString()}\n`);
  const log = createWriteStream(join(D, 'logs', `${name}.log`), { flags: 'a' });
  const dec = new TextDecoder();
  let seen = '';
  await new Promise<void>((resolve, reject) => {
    let done = false;
    proc.exited.then(code => { if (!done) reject(new Error(`${name} завершился (код ${code}), см. local-data/logs/${name}.log`)); });
    (async () => { for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) log.write(chunk); })();
    (async () => {
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        log.write(chunk);
        if (!done) { seen += dec.decode(chunk); if (seen.includes(ready)) { done = true; resolve(); } }
      }
    })();
  });
}

function stopAll() {
  for (const c of [...children].reverse()) {
    // останавливаем только свой процесс: проверяем по /proc/<PID>/cmdline
    let cmd = '';
    try { cmd = readFileSync(`/proc/${c.proc.pid}/cmdline`, 'utf8'); } catch { continue; }
    if (cmd.includes('bun')) c.proc.kill();
  }
  rmSync(PIDS, { force: true });
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { stopAll(); console.log('\nвсе участники остановлены'); process.exit(0); });

const log = (s: string) => console.log(s);
try {
  // ---- аккредитор, верификатор, сеть AOX (один валидатор; эмитент ¤RUB) ----
  const CH = join(D, 'chain');
  if (firstRun) {
    await run('aox-accreditor', ['src/cli.ts', 'init', '--data', join(D, 'accreditor')]);
    await run('aox-verifier', ['src/cli.ts', 'init', '--data', join(D, 'verifier')]);
    await run('aox-chain', ['src/cli.ts', 'init', '--dir', CH, '--nodes', '1', '--base-port', String(P.chain), '--chain', 'aox-local']);
  }
  // аккредитор «в роли государства» и верификатор-«нотариус» — примеры из их репозиториев
  await start('accreditor', 'aox-accreditor', ['examples/state/service.ts', '--data', join(D, 'accreditor'), '--port', String(P.accreditor)], 'слушает');
  await start('verifier', 'aox-verifier', ['examples/notary/service.ts', '--data', join(D, 'verifier'), '--port', String(P.verifier)], 'слушает');
  await start('chain', 'aox-chain', ['src/cli.ts', 'node', '--dir', CH, '--node', '1'], 'слушает');
  const [ACC, VER] = [did('accreditor'), did('verifier')];
  const net = JSON.parse(await run('aox-chain', ['src/cli.ts', 'info', '--dir', CH])) as { chain: string; name: string; url: string; validators: string[] };
  const CHAIN = ['--chain', `${net.chain}=${net.url}`, '--chain-id', net.name];
  /** Выпустить ¤RUB в закрытый кошелёк участника (по его файлу ключей) или на открытый счёт. */
  const mint = async (keys: string, amount: number) => {
    const addr = (await run('aox-chain', ['src/cli.ts', 'address', '--keys', keys])).trim();
    await run('aox-chain', ['src/cli.ts', 'mint', '--dir', CH, '--to', addr, '--amount', String(amount)]);
  };
  /** Подключить узел организации к сети (запоминается в его настройках). */
  const joinChain = (dir: string) => run('aox-node', ['src/cli.ts', 'chain', '--data', dir, '--url', net.url, '--id', net.name]);
  if (firstRun) await run('aox-chain', ['src/cli.ts', 'reserve', '--dir', CH, '--amount', '1000000000']);

  if (firstRun) {
    log('аккредитация верификатора…');
    await run('aox-verifier', ['src/cli.ts', 'apply-accreditation', '--data', join(D, 'verifier'), '--accreditor', ACC, '--url', url(P.accreditor),
      '--name', 'Удостоверяющий центр №1', '--public-url', url(P.verifier), '--kinds', 'person,organization', '--contact', 'claims@uc1.example']);
    const appId = (await run('aox-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split(/\s+/)[0]!;
    const wait = run('aox-verifier', ['src/cli.ts', 'accreditation-wait', '--data', join(D, 'verifier')]);
    await run('aox-accreditor', ['src/cli.ts', 'approve', appId, '--data', join(D, 'accreditor')]);
    await wait;
    await run('aox-indexer', ['src/cli.ts', 'init', '--data', join(D, 'indexer'), '--schema', 'examples/goods-indexer/schema.json',
      '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  }
  // арбитр
  if (firstRun) { await run('aox-arbiter', ['src/cli.ts', 'init', '--data', join(D, 'arbiter'), '--public-url', url(P.arbiter), '--name', 'Третейский арбитр №1', '--percent', '2', '--min', '2000', '--max', '200000', '--currency', 'RUB']); await joinChain(join(D, 'arbiter')); }
  await start('arbiter', 'aox-arbiter', ['src/cli.ts', 'serve', '--data', join(D, 'arbiter'), '--port', String(P.arbiter)], 'слушает');
  const ARB = did('arbiter');
  if (firstRun) {
    log('аккредитация арбитра (депозит 5000 ₽ у аккредитора)…');
    await run('aox-accreditor', ['src/cli.ts', 'arbiters', '--data', join(D, 'accreditor'), ...CHAIN, '--min-stake', '500000', '--currency', 'RUB']);
    await run('aox-chain', ['src/cli.ts', 'issue', '--dir', CH, '--to', ARB, '--amount', '500000']);
    await run('aox-arbiter', ['src/cli.ts', 'apply-accreditation', '--data', join(D, 'arbiter'), '--accreditor', `${ACC}=${url(P.accreditor)}`, '--stake', '500000', '--currency', 'RUB', '--name', 'Третейский арбитр №1']);
    const wait = run('aox-arbiter', ['src/cli.ts', 'accreditation-wait', '--data', join(D, 'arbiter')]);
    const apps = (await run('aox-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split('\n');
    await run('aox-accreditor', ['src/cli.ts', 'approve', apps.at(-1)!.split(/\s+/)[0]!, '--data', join(D, 'accreditor')]);
    await wait;
  }

  await start('indexer', 'aox-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'indexer'), '--port', String(P.indexer)], 'слушает');
  const IDX = did('indexer');

  /** Организация: узел, паспорт организации у верификатора, схемы индексатора. */
  // страховщик груза: 1% от покрытия, 10–1000 ₽; капитал 30 000 ₽ на депозиты покрытия
  if (firstRun) {
    await run('aox-insurer', ['src/cli.ts', 'init', '--data', join(D, 'insurer'), '--public-url', url(P.insurer), '--name', 'Страховщик грузов', '--percent', '1', '--min', '1000', '--max', '100000', '--currency', 'RUB', '--max-coverage', '1000000']);
    await joinChain(join(D, 'insurer'));
  }
  await start('insurer', 'aox-insurer', ['src/cli.ts', 'serve', '--data', join(D, 'insurer'), '--port', String(P.insurer)], 'слушает');
  const INS = did('insurer');
  if (firstRun) await mint(join(D, 'insurer', 'keys.json'), 3_000_000);
  void INS;

  async function organization(name: string, port: number, claims: unknown, service: string[], ready: string, publish: string[], disclose: string, extra: string[] = []) {
    const dir = join(D, name);
    if (firstRun) { await run('aox-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(port)]); await joinChain(dir); }
    await start(name, 'aox-node', [...service, '--data', dir, '--port', String(port), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, ...extra], ready);
    if (!firstRun) return;
    writeFileSync(join(dir, 'claims.json'), JSON.stringify(claims));
    await run('aox-node', ['src/cli.ts', 'credential-apply', '--data', dir, '--verifier', `${VER}=${url(P.verifier)}`, '--claims', join(dir, 'claims.json')]);
    const wait = run('aox-node', ['src/cli.ts', 'credential-wait', '--data', dir]);
    const apps = (await run('aox-verifier', ['src/cli.ts', 'applications', '--data', join(D, 'verifier')])).trim().split('\n');
    await run('aox-verifier', ['src/cli.ts', 'approve', apps.at(-1)!.split(/\s+/)[0]!, '--data', join(D, 'verifier')]);
    await wait;
    await run('aox-node', ['src/cli.ts', 'schemas', '--data', dir, '--indexer', `${IDX}=${url(P.indexer)}`]);
    await run('aox-node', [...publish, '--data', dir, '--indexer', IDX]);
    await run('aox-node', ['src/cli.ts', 'register', '--data', dir, '--indexer', IDX, '--disclose', disclose]);
  }
  const shop = JSON.parse(readFileSync(join(repo('aox-node'), 'examples/shop/shop.json'), 'utf8'));
  const carrier = JSON.parse(readFileSync(join(repo('aox-node'), 'examples/carrier/carrier.json'), 'utf8'));
  log('магазин…');
  await organization('shop', P.shop, shop.organization_claims, ['examples/shop/shop-service.ts'], 'принимает', ['examples/shop/publish-catalog.ts'], shop.disclose.join(','), ['--insurer', `${INS}=${url(P.insurer)}`]);
  log('служба доставки…');
  await organization('carrier', P.carrier, carrier.organization_claims, ['examples/carrier/carrier-service.ts'], 'служба доставки', ['examples/carrier/publish-card.ts'], carrier.disclose.join(','));

  // ---- шлюз для ИИ-агентов: личность человека, зона и адрес, деньги ----
  const gwDir = join(D, 'gateway');
  const keyFile = () => existsSync(join(D, 'ai-key')) ? readFileSync(join(D, 'ai-key'), 'utf8').trim() : '';
  if (firstRun) {
    const order = JSON.parse(readFileSync(join(repo('aox-agent'), 'examples/commerce/order.json'), 'utf8'));
    await run('aox-gateway', ['src/cli.ts', 'init', '--data', gwDir]);
    writeFileSync(join(gwDir, 'owner.input.json'), JSON.stringify({ zone: order.zone, address: order.address }));
    await run('aox-gateway', ['src/cli.ts', 'owner', '--data', gwDir, '--file', join(gwDir, 'owner.input.json')]);
    await mint(join(gwDir, 'keys.json'), 1_000_000);
    // ключ подключения для ИИ-агента: шлюз хранит только хеш, сам ключ — здесь, только для вас
    const out = await run('aox-gateway', ['src/cli.ts', 'client', 'add', 'Claude Code', '--data', gwDir]);
    writeFileSync(join(D, 'ai-key'), (out.match(/aox_[A-Za-z0-9_-]+/)?.[0] ?? '') + '\n', { mode: 0o600 });
    // у магазина и доставки — деньги на залоги (плата арбитру, страховой взнос)
    for (const org of ['shop', 'carrier']) await mint(join(D, org, 'keys.json'), 1_000_000);
  }
  await start('gateway', 'aox-gateway', ['src/cli.ts', 'serve', '--data', gwDir, '--port', String(P.gateway), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--indexer', url(P.indexer)], 'шлюз поднят');
  if (firstRun) writeFileSync(join(D, '.ready'), new Date().toISOString());

  const token = readFileSync(join(gwDir, 'owner-token'), 'utf8').trim();
  // для наблюдателя (AOX_TAP_DIR): кто есть кто — по did из ключей участников
  if (process.env.AOX_TAP_DIR) {
    const reg = (id: string, role: string, name: string, port: number) => ({ id, role, name, did: did(id), url: url(port) });
    writeFileSync(join(process.env.AOX_TAP_DIR, 'registry.json'), JSON.stringify({ participants: [
      reg('accreditor', 'accreditor', 'Аккредитор', P.accreditor), reg('verifier', 'verifier', 'Верификатор', P.verifier), reg('indexer', 'indexer', 'Индексатор', P.indexer),
      reg('shop', 'shop', 'Магазин', P.shop), reg('carrier', 'carrier', 'Доставка', P.carrier),
      reg('arbiter', 'arbiter', 'Арбитр', P.arbiter), reg('insurer', 'insurer', 'Страховщик', P.insurer), reg('gateway', 'buyer', 'Покупатель (шлюз)', P.gateway),
    ] }));
  }
  const aiKey = keyFile();
  console.log(`
Локальная сеть AOX поднята: каждый участник — свой процесс (PID в aox/.pids/local.pids, журналы в aox-e2e/local-data/logs).

  аккредитор       ${url(P.accreditor)}
  верификатор      ${url(P.verifier)}
  индексатор       ${url(P.indexer)}   (схема goods)
  магазин          ${url(P.shop)}      «Пример-Хозтовары»
  служба доставки  ${url(P.carrier)}
  сеть AOX         ${url(P.chain)}    у вас в закрытом кошельке ¤10 000 ₽ (ненастоящих); суммы и стороны в сети скрыты
  страховщик       ${url(P.insurer)}    страхует грузы магазина: 1% от покрытия, 10–1000 ₽; возмещение — из его депозита по решению арбитра
  арбитр           ${url(P.arbiter)}    аккредитован (депозит 5000 ₽), тариф 2%, 20–2000 ₽; дела: cd aox-arbiter && bun run cli cases --data ../aox-e2e/local-data/arbiter
  шлюз             ${url(P.gateway)}

Ссылка для ИИ-агента: ${url(P.gateway)}
  ключ ИИ:      ${aiKey}   (отозвать: cd aox-gateway && bun run cli client list / client revoke <id> --data ../aox-e2e/local-data/gateway)
  Claude Code:  claude mcp add --transport http aox ${url(P.gateway)}/mcp --header "Authorization: Bearer ${aiKey}"
  и сказать:    «купи белой краски литра на 2–3 с доставкой»

Подтверждения оплаты — только для вас, ИИ эту ссылку не давайте:
  ${url(P.gateway)}/confirm?token=${token}

Остановить всё — Ctrl+C.
`);
  if (process.env.AOX_LOCAL_EXIT) { stopAll(); process.exit(0); }
} catch (e) {
  console.error('не удалось поднять сеть:', (e as Error).message);
  stopAll();
  process.exit(1);
}
