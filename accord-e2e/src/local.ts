// Локальная сеть Accord: каждый участник — отдельный процесс из своего репозитория, запущенный его командной строкой.
// Запуск: bun run local   (Ctrl+C — остановить всё). --fresh — начать с чистых данных.
// PID процессов записываются в .pids/local.pids, при остановке файл удаляется.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, createWriteStream } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const repo = (n: string) => join(ROOT, n);
const D = join(repo('accord-e2e'), 'local-data');
const PIDS = join(ROOT, '.pids', 'local.pids');
const fresh = process.argv.includes('--fresh');
const P = { accreditor: 7100, verifier: 7200, registry: 7210, medical: 7220, rentReg: 7230, indexer: 7300, taxi: 7310, rentIdx: 7320, shop: 7400, car1: 7410, car2: 7420, rent1: 7430, rent2: 7440, carrier: 7500, chain: 7600, gateway: 7700, arbiter: 7800, insurer: 7900,
  healthReg: 7240, clinicIdx: 7330, pharmacy: 7450, clinic: 7460, healthIns: 7910, bank: 7920, eventsIdx: 7340, cinema: 7470,
  mediaIdx: 7350, video: 7480, music: 7490, channel: 7495 };
const url = (p: number) => `http://127.0.0.1:${p}`;
const did = (dir: string) => (JSON.parse(readFileSync(join(D, dir, 'keys.json'), 'utf8')) as { did: string }).did;

if (fresh) rmSync(D, { recursive: true, force: true });
mkdirSync(join(D, 'logs'), { recursive: true });
// у каждого процесса своя рабочая папка: относительный путь отвода раскрываем здесь, один на всех
if (process.env.ACCORD_TAP_DIR) { process.env.ACCORD_TAP_DIR = resolvePath(process.env.ACCORD_TAP_DIR); mkdirSync(process.env.ACCORD_TAP_DIR, { recursive: true }); }
const env = { ...process.env };
mkdirSync(join(ROOT, '.pids'), { recursive: true });
const firstRun = !existsSync(join(D, '.ready'));

/** Разовая команда участника; ждём её окончания. */
async function run(cwd: string, args: string[]): Promise<string> {
  const p = Bun.spawn(['bun', ...args], { cwd: repo(cwd), env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  if (await p.exited !== 0) throw new Error(`${cwd}: bun ${args.join(' ')}\n${out}${err}`);
  return out;
}

const children: { name: string; proc: ReturnType<typeof Bun.spawn> }[] = [];
/** Долгий процесс-служба. Готовность — по строке в его выводе (событие, не опрос). Вывод — в local-data/logs. */
async function start(name: string, cwd: string, args: string[], ready: string): Promise<void> {
  const proc = Bun.spawn(['bun', ...args], { cwd: repo(cwd), env, stdout: 'pipe', stderr: 'pipe' });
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
  // ---- аккредитор, верификатор, сеть Accord (один валидатор; эмитент ¤RUB) ----
  const CH = join(D, 'chain');
  if (firstRun) {
    await run('accord-accreditor', ['src/cli.ts', 'init', '--data', join(D, 'accreditor')]);
    await run('accord-verifier', ['src/cli.ts', 'init', '--data', join(D, 'verifier')]);
    await run('accord-chain', ['src/cli.ts', 'init', '--dir', CH, '--nodes', '1', '--base-port', String(P.chain), '--chain', 'accord-local']);
  }
  // аккредитор «в роли государства» и верификатор-«нотариус» — примеры из их репозиториев
  await start('accreditor', 'accord-accreditor', ['examples/state/service.ts', '--data', join(D, 'accreditor'), '--port', String(P.accreditor)], 'слушает');
  await start('verifier', 'accord-verifier', ['examples/notary/service.ts', '--data', join(D, 'verifier'), '--port', String(P.verifier)], 'слушает');
  await start('chain', 'accord-chain', ['src/cli.ts', 'node', '--dir', CH, '--node', '1'], 'слушает');
  const [ACC, VER] = [did('accreditor'), did('verifier')];
  const net = JSON.parse(await run('accord-chain', ['src/cli.ts', 'info', '--dir', CH])) as { chain: string; name: string; url: string; validators: string[] };
  const CHAIN = ['--chain', `${net.chain}=${net.url}`, '--chain-id', net.name];
  /** Выпустить ¤RUB в закрытый кошелёк участника (по его файлу ключей) или на открытый счёт. */
  const mint = async (keys: string, amount: number) => {
    const addr = (await run('accord-chain', ['src/cli.ts', 'address', '--keys', keys])).trim();
    await run('accord-chain', ['src/cli.ts', 'mint', '--dir', CH, '--to', addr, '--amount', String(amount)]);
  };
  /** Подключить узел организации к сети (запоминается в его настройках). */
  const joinChain = (dir: string) => run('accord-node', ['src/cli.ts', 'chain', '--data', dir, '--url', net.url, '--id', net.name]);
  if (firstRun) await run('accord-chain', ['src/cli.ts', 'reserve', '--dir', CH, '--amount', '1000000000']);

  if (firstRun) {
    log('аккредитация верификатора…');
    await run('accord-verifier', ['src/cli.ts', 'apply-accreditation', '--data', join(D, 'verifier'), '--accreditor', ACC, '--url', url(P.accreditor),
      '--name', 'Удостоверяющий центр №1', '--public-url', url(P.verifier), '--kinds', 'person,organization', '--contact', 'claims@uc1.example']);
    const appId = (await run('accord-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split(/\s+/)[0]!;
    const wait = run('accord-verifier', ['src/cli.ts', 'accreditation-wait', '--data', join(D, 'verifier')]);
    await run('accord-accreditor', ['src/cli.ts', 'approve', '--data', join(D, 'accreditor'), '--', appId]);
    await wait;
    // в самой сети верификатор признан аккредитором сети: паспорта его выдачи дают организациям лимит операций
    await run('accord-chain', ['src/cli.ts', 'accredit', '--dir', CH, '--subject', VER, '--roles', 'verifier']);
    await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'indexer'), '--schema', 'examples/goods-indexer/schema.json',
      '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  }
  // арбитр
  if (firstRun) { await run('accord-arbiter', ['src/cli.ts', 'init', '--data', join(D, 'arbiter'), '--public-url', url(P.arbiter), '--name', 'Третейский арбитр №1', '--bracket', '100000:2000', '--bracket', '10000000:20000', '--bracket', ':200000', '--currency', 'RUB']); await joinChain(join(D, 'arbiter')); }
  await start('arbiter', 'accord-arbiter', ['src/cli.ts', 'serve', '--data', join(D, 'arbiter'), '--port', String(P.arbiter)], 'слушает');
  const ARB = did('arbiter');
  if (firstRun) {
    log('аккредитация арбитра (депозит 5000 ₽ у аккредитора)…');
    await run('accord-accreditor', ['src/cli.ts', 'arbiters', '--data', join(D, 'accreditor'), ...CHAIN, '--min-stake', '500000', '--currency', 'RUB']);
    await run('accord-chain', ['src/cli.ts', 'issue', '--dir', CH, '--to', ARB, '--amount', '500000']);
    await run('accord-arbiter', ['src/cli.ts', 'apply-accreditation', '--data', join(D, 'arbiter'), '--accreditor', `${ACC}=${url(P.accreditor)}`, '--stake', '500000', '--currency', 'RUB', '--name', 'Третейский арбитр №1']);
    const wait = run('accord-arbiter', ['src/cli.ts', 'accreditation-wait', '--data', join(D, 'arbiter')]);
    const apps = (await run('accord-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split('\n');
    await run('accord-accreditor', ['src/cli.ts', 'approve', '--data', join(D, 'accreditor'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
    await wait;
  }

  await start('indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'indexer'), '--port', String(P.indexer)], 'слушает');
  const IDX = did('indexer');

  /** Организация: узел, паспорт организации у верификатора, схемы индексатора. */
  // страховщик груза: 1% от покрытия, 10–1000 ₽; капитал 30 000 ₽ на депозиты покрытия
  if (firstRun) {
    await run('accord-insurer', ['src/cli.ts', 'init', '--data', join(D, 'insurer'), '--public-url', url(P.insurer), '--name', 'Страховщик грузов', '--percent', '1', '--min', '1000', '--max', '100000', '--currency', 'RUB', '--max-coverage', '1000000', '--arbiter', ARB]);
    await joinChain(join(D, 'insurer'));
  }
  await start('insurer', 'accord-insurer', ['src/cli.ts', 'serve', '--data', join(D, 'insurer'), '--port', String(P.insurer)], 'слушает');
  const INS = did('insurer');
  if (firstRun) await mint(join(D, 'insurer', 'keys.json'), 3_000_000);
  void INS;

  async function organization(name: string, port: number, claims: unknown, service: string[], ready: string, publish: string[], disclose: string, extra: string[] = []) {
    const dir = join(D, name);
    if (firstRun) { await run('accord-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(port)]); await joinChain(dir); }
    await start(name, 'accord-node', [...service, '--data', dir, '--port', String(port), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, ...extra], ready);
    if (!firstRun) return;
    writeFileSync(join(dir, 'claims.json'), JSON.stringify(claims));
    await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', dir, '--verifier', `${VER}=${url(P.verifier)}`, '--claims', join(dir, 'claims.json')]);
    const wait = run('accord-node', ['src/cli.ts', 'credential-wait', '--data', dir]);
    const apps = (await run('accord-verifier', ['src/cli.ts', 'applications', '--data', join(D, 'verifier')])).trim().split('\n');
    await run('accord-verifier', ['src/cli.ts', 'approve', '--data', join(D, 'verifier'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
    await wait;
    await run('accord-node', ['src/cli.ts', 'schemas', '--data', dir, '--indexer', `${IDX}=${url(P.indexer)}`]);
    await run('accord-node', [...publish, '--data', dir, '--indexer', IDX]);
    await run('accord-node', ['src/cli.ts', 'register', '--data', dir, '--indexer', IDX, '--disclose', disclose]);
  }
  const shop = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/shop/shop.json'), 'utf8'));
  const carrier = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/carrier/carrier.json'), 'utf8'));
  log('магазин…');
  await organization('shop', P.shop, shop.organization_claims, ['examples/shop/shop-service.ts'], 'принимает', ['examples/shop/publish-catalog.ts'], shop.disclose.join(','), ['--insurer', `${INS}=${url(P.insurer)}`, '--pickup']);
  log('служба доставки…');
  await organization('carrier', P.carrier, carrier.organization_claims, ['examples/carrier/carrier-service.ts'], 'служба доставки', ['examples/carrier/publish-card.ts'], carrier.disclose.join(','));

  // ---- такси (ADR 0012): реестр такси и медпункт, индексатор такси, машины с водителями на смене ----
  /** Верификатор такси: правила примера решают сразу, оператор не нужен. */
  async function taxiVerifier(name: string, port: number, kinds: string, title: string, extra: string[] = [], service = 'examples/taxi-registry/service.ts') {
    const dir = join(D, name);
    if (firstRun) await run('accord-verifier', ['src/cli.ts', 'init', '--data', dir]);
    await start(name, 'accord-verifier', [service, '--data', dir, '--port', String(port), ...extra], 'слушает');
    if (firstRun) {
      await run('accord-verifier', ['src/cli.ts', 'apply-accreditation', '--data', dir, '--accreditor', ACC, '--url', url(P.accreditor), '--name', title, '--public-url', url(port), '--kinds', kinds, '--contact', `claims@${name}.example`]);
      const wait = run('accord-verifier', ['src/cli.ts', 'accreditation-wait', '--data', dir]);
      const apps = (await run('accord-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split('\n');
      await run('accord-accreditor', ['src/cli.ts', 'approve', '--data', join(D, 'accreditor'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
      await wait;
    }
    return did(name);
  }
  log('такси: реестр, медпункт, индексатор…');
  const REG = await taxiVerifier('taxi-registry', P.registry, 'person,vehicle', 'Реестр такси');
  const MED = await taxiVerifier('medical', P.medical, 'person', 'Медпункт: предсменный осмотр', ['--medical']);
  await start('taxi-indexer', 'accord-indexer', ['examples/taxi-indexer/service.ts', '--data', join(D, 'taxi-indexer'), '--port', String(P.taxi), '--accreditor', `${ACC}=${url(P.accreditor)}`, '--chain', `${net.chain}=${net.validators.join(',')}`], 'слушает');
  const TAXI = did('taxi-indexer');
  const cars = [
    { name: 'car1', port: P.car1, plate: 'А001АА77', vin: 'XTA21000000000001', model: 'Лада Веста', color: 'белый', at: '55761000,37641000', tariff: '5000,1500,10000', doc: 'RU:7700000001', lic: '77 00 000001', driver: 'Иван' },
    { name: 'car2', port: P.car2, plate: 'В002ВВ77', vin: 'XTA21000000000002', model: 'Шкода Октавия', color: 'серый', at: '55765000,37645000', tariff: '10000,2000,15000', doc: 'RU:7700000002', lic: '77 00 000002', driver: 'Пётр' },
  ];
  for (const c of cars) {
    const dir = join(D, c.name), drv = join(D, `${c.name}-driver`);
    if (firstRun) {
      await run('accord-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(c.port)]);
      await joinChain(dir);
      await mint(join(dir, 'keys.json'), 200_000);
      writeFileSync(join(dir, 'vehicle.json'), JSON.stringify({ vin: c.vin, country: 'RU', plate: c.plate, model: c.model, color: c.color, inspection_until: new Date(Date.now() + 180 * 86_400_000).toISOString() }));
      await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', dir, '--verifier', `${REG}=${url(P.registry)}`, '--claims', join(dir, 'vehicle.json'), '--kind', 'vehicle']);
      await run('accord-node', ['src/cli.ts', 'credential-wait', '--data', dir]);
      await run('accord-agent', ['examples/taxi/driver.ts', 'init', '--data', drv]);
      await run('accord-agent', ['examples/taxi/driver.ts', 'license', '--data', drv, '--registry', `${REG}=${url(P.registry)}`, '--document', c.doc, '--license', c.lic, '--name', c.driver]);
    }
    // медосмотр — каждую смену заново, смена — не дольше медосмотра
    await run('accord-agent', ['examples/taxi/driver.ts', 'medical', '--data', drv, '--medical', `${MED}=${url(P.medical)}`]);
    await run('accord-agent', ['examples/taxi/driver.ts', 'shift', '--data', drv, '--car', did(c.name), '--hours', '8', '--out', join(dir, 'shift.json')]);
    await start(c.name, 'accord-node', ['examples/taxi/car-service.ts', '--data', dir, '--port', String(c.port), ...CHAIN, '--taxi-indexer', `${TAXI}=${url(P.taxi)}`, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--at', c.at, '--tariff', c.tariff], 'на линии');
  }

  // ---- аренда байков и машин (ADR 0013): реестр транспорта, индексатор проката, прокат и частник ----
  log('аренда: реестр транспорта, индексатор проката, арендодатели…');
  const RREG = await taxiVerifier('rental-registry', P.rentReg, 'person,organization,vehicle', 'Реестр транспорта и водителей', [], 'examples/rental-registry/service.ts');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'rental-indexer'), '--schema', 'examples/rental-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--require', 'organization,person', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('rental-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'rental-indexer'), '--port', String(P.rentIdx)], 'слушает');
  const RIX = did('rental-indexer');
  const owners = [
    { name: 'rent1', port: P.rent1, title: 'Phuket Wheels', kind: 'company', claims: { legal_name: 'Phuket Wheels Co., Ltd.' }, disclose: 'organization,legal_name', units: [
      { plate: 'ภก 2001', vin: 'MH3SG3110PK000001', model: 'Yamaha NMAX 155', kind: 'scooter', category: 'A', perDay: 35000, deposit: 400000, at: '55762000,37642000' },
      { plate: 'ภก 3001', vin: 'MR2K29F3000000001', model: 'Toyota Yaris', kind: 'car', category: 'B', perDay: 150000, deposit: 1000000, at: '55762000,37642000' }] },
    { name: 'rent2', port: P.rent2, title: 'Сомчай (частник)', kind: 'private', claims: { name: 'Сомчай', document: { country: 'TH', number: '3100100000001' } }, disclose: 'human', units: [
      { plate: 'ภก 1001', vin: 'MLHJF5810N0000001', model: 'Honda Click 125', kind: 'scooter', category: 'A', perDay: 25000, deposit: 300000, at: '55758000,37638000' }] },
  ];
  for (const ow of owners) {
    const dir = join(D, ow.name);
    if (firstRun) {
      await run('accord-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(ow.port)]);
      await joinChain(dir);
      await mint(join(dir, 'keys.json'), 500_000);
      writeFileSync(join(dir, 'claims.json'), JSON.stringify(ow.claims));
      await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', dir, '--verifier', `${RREG}=${url(P.rentReg)}`, '--claims', join(dir, 'claims.json'), '--kind', ow.kind === 'company' ? 'organization' : 'person']);
      await run('accord-node', ['src/cli.ts', 'credential-wait', '--data', dir]);
      for (const u of ow.units) await run('accord-node', ['examples/rental/owner-cli.ts', 'unit-add', '--data', dir, '--registry', `${RREG}=${url(P.rentReg)}`, '--plate', u.plate, '--vin', u.vin,
        '--model', u.model, '--kind', u.kind, '--category', u.category, '--per-day', String(u.perDay), '--deposit', String(u.deposit), '--at', u.at]);
    }
    // служба — до регистрации: индексатор сам забирает журнал у узла
    await start(ow.name, 'accord-node', ['examples/rental/owner-service.ts', '--data', dir, '--port', String(ow.port), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`], 'принимает брони');
    if (firstRun) {
      await run('accord-node', ['src/cli.ts', 'schemas', '--data', dir, '--indexer', `${RIX}=${url(P.rentIdx)}`]);
      await run('accord-node', ['examples/rental/owner-cli.ts', 'publish', '--data', dir, '--indexer', RIX, '--name', ow.title, '--owner-kind', ow.kind]);
      await run('accord-node', ['src/cli.ts', 'register', '--data', dir, '--indexer', RIX, '--disclose', ow.disclose]);
    }
  }

  // ---- аптека и клиника (ADR 0014, 0015): реестр лицензий, индексатор клиник, страховая, клиника, аптека ----
  log('здоровье: реестр лицензий, страховая, клиника, аптека…');
  const HREG = await taxiVerifier('health-registry', P.healthReg, 'person,organization', 'Реестр медицинских лицензий', [], 'examples/health-registry/service.ts');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'clinic-indexer'), '--schema', 'examples/clinic-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('clinic-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'clinic-indexer'), '--port', String(P.clinicIdx)], 'слушает');
  const CIX = did('clinic-indexer');
  // страховая (ДМС): паспорт организации у нотариуса; полисы и гарантии на приём
  const hinsDir = join(D, 'health-insurer'), clinicDir = join(D, 'clinic');
  if (firstRun) {
    for (const [dir, port] of [[hinsDir, P.healthIns], [clinicDir, P.clinic]] as const) { await run('accord-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(port)]); await joinChain(dir); }
    writeFileSync(join(hinsDir, 'claims.json'), JSON.stringify({ legal_name: 'АО «Страховая-Пример»', registration_number: '0000000000002', address: 'г. Пример' }));
    await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', hinsDir, '--verifier', `${VER}=${url(P.verifier)}`, '--claims', join(hinsDir, 'claims.json')]);
    const wait = run('accord-node', ['src/cli.ts', 'credential-wait', '--data', hinsDir]);
    const apps = (await run('accord-verifier', ['src/cli.ts', 'applications', '--data', join(D, 'verifier')])).trim().split('\n');
    await run('accord-verifier', ['src/cli.ts', 'approve', '--data', join(D, 'verifier'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
    await wait;
    await mint(join(hinsDir, 'keys.json'), 2_000_000);
    // клиника: паспорт медицинской организации, врачи с лицензиями, деньги на неустойки и гарантии арбитру
    const clinicData = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/clinic/clinic.json'), 'utf8'));
    writeFileSync(join(clinicDir, 'claims.json'), JSON.stringify(clinicData.organization_claims));
    await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', clinicDir, '--verifier', `${HREG}=${url(P.healthReg)}`, '--claims', join(clinicDir, 'claims.json')]);
    await run('accord-node', ['src/cli.ts', 'credential-wait', '--data', clinicDir]);
    for (const d of clinicData.doctors as { id: string }[]) await run('accord-node', ['examples/clinic/clinic-cli.ts', 'doctor-add', '--data', clinicDir, '--registry', `${HREG}=${url(P.healthReg)}`, '--id', d.id]);
    await mint(join(clinicDir, 'keys.json'), 1_000_000);
  }
  const HINS = did('health-insurer'), CLINIC = did('clinic');
  await start('health-insurer', 'accord-insurer', ['examples/health/health-insurer.ts', 'serve', '--data', hinsDir, '--port', String(P.healthIns), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--clinic', CLINIC], 'принимает');
  await start('clinic', 'accord-node', ['examples/clinic/visit-service.ts', '--data', clinicDir, '--port', String(P.clinic), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--insurer', HINS], 'принимает записи');
  if (firstRun) {
    await run('accord-node', ['src/cli.ts', 'schemas', '--data', clinicDir, '--indexer', `${CIX}=${url(P.clinicIdx)}`]);
    await run('accord-node', ['examples/clinic/clinic-cli.ts', 'publish', '--data', clinicDir, '--indexer', CIX]);
    await run('accord-node', ['src/cli.ts', 'register', '--data', clinicDir, '--indexer', CIX, '--disclose', 'organization,legal_name']);
  }
  // аптека — магазин: безрецептурное с доставкой и самовывозом, рецептурное — самовывозом по рецепту
  const pharmacyData = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/pharmacy/pharmacy.json'), 'utf8'));
  await organization('pharmacy', P.pharmacy, pharmacyData.organization_claims, ['examples/pharmacy/pharmacy-service.ts'], 'аптека', ['examples/shop/publish-catalog.ts', '--catalog', 'examples/pharmacy/pharmacy.json'], pharmacyData.disclose.join(','), ['--registry', HREG]);
  if (firstRun) { await mint(join(D, 'pharmacy', 'keys.json'), 1_000_000); await run('accord-node', ['src/cli.ts', 'passport-bind', '--data', join(D, 'pharmacy')]); }

  // ---- билеты (ADR 0016): индексатор мероприятий и кинотеатр; лимит в одни руки — по якорю паспорта реестра транспорта ----
  log('кино: индексатор мероприятий, кинотеатр…');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'events-indexer'), '--schema', 'examples/events-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('events-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'events-indexer'), '--port', String(P.eventsIdx)], 'слушает');
  const EIX = did('events-indexer');
  const cinemaDir = join(D, 'cinema');
  if (firstRun) {
    await run('accord-node', ['src/cli.ts', 'init', '--data', cinemaDir, '--public-url', url(P.cinema)]);
    await joinChain(cinemaDir);
    const cinemaData = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/cinema/cinema.json'), 'utf8'));
    writeFileSync(join(cinemaDir, 'claims.json'), JSON.stringify(cinemaData.organization_claims));
    await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', cinemaDir, '--verifier', `${VER}=${url(P.verifier)}`, '--claims', join(cinemaDir, 'claims.json')]);
    const wait = run('accord-node', ['src/cli.ts', 'credential-wait', '--data', cinemaDir]);
    const apps = (await run('accord-verifier', ['src/cli.ts', 'applications', '--data', join(D, 'verifier')])).trim().split('\n');
    await run('accord-verifier', ['src/cli.ts', 'approve', '--data', join(D, 'verifier'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
    await wait;
    await run('accord-node', ['src/cli.ts', 'passport-bind', '--data', cinemaDir]);    // выдача, регистрация и гашение билетов — по лимиту организации
  }
  if (firstRun) await run('accord-node', ['src/cli.ts', 'schemas', '--data', cinemaDir, '--indexer', `${EIX}=${url(P.eventsIdx)}`]);
  // служба сама публикует сеансы при старте (время сеансов — от запуска)
  await start('cinema', 'accord-node', ['examples/cinema/cinema-service.ts', '--data', cinemaDir, '--port', String(P.cinema), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--registry', RREG, '--indexer', EIX], 'продаёт билеты');
  if (firstRun) await run('accord-node', ['src/cli.ts', 'register', '--data', cinemaDir, '--indexer', EIX, '--disclose', 'organization,legal_name']);

  // ---- цифровые подписки (ADR 0017): индексатор и три сервиса на одном фреймворке ----
  log('подписки: онлайн-кино, музыка, канал…');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'media-indexer'), '--schema', 'examples/media-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('media-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'media-indexer'), '--port', String(P.mediaIdx)], 'слушает');
  const MIX = did('media-indexer');
  for (const [k, port] of [['video', P.video], ['music', P.music], ['channel', P.channel]] as const) {
    const dir = join(D, `media-${k}`);
    const file = `examples/media/${k}.json`;
    if (firstRun) {
      await run('accord-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(port)]);
      await joinChain(dir);
      writeFileSync(join(dir, 'claims.json'), JSON.stringify(JSON.parse(readFileSync(join(repo('accord-node'), file), 'utf8')).organization_claims));
      await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', dir, '--verifier', `${VER}=${url(P.verifier)}`, '--claims', join(dir, 'claims.json')]);
      const wait = run('accord-node', ['src/cli.ts', 'credential-wait', '--data', dir]);
      const apps = (await run('accord-verifier', ['src/cli.ts', 'applications', '--data', join(D, 'verifier')])).trim().split('\n');
      await run('accord-verifier', ['src/cli.ts', 'approve', '--data', join(D, 'verifier'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
      await wait;
      await run('accord-node', ['src/cli.ts', 'schemas', '--data', dir, '--indexer', `${MIX}=${url(P.mediaIdx)}`]);
    }
    await start(`media-${k}`, 'accord-node', ['examples/media/media-service.ts', '--data', dir, '--port', String(port), '--file', file, ...CHAIN, ...(firstRun ? ['--indexer', MIX] : [])], 'принимает подписчиков');
    if (firstRun) await run('accord-node', ['src/cli.ts', 'register', '--data', dir, '--indexer', MIX, '--disclose', 'organization,legal_name']);
  }

  // ---- шлюз для ИИ-агентов: личность человека, зона и адрес, деньги ----
  const gwDir = join(D, 'gateway');
  const keyFile = () => existsSync(join(D, 'ai-key')) ? readFileSync(join(D, 'ai-key'), 'utf8').trim() : '';
  if (firstRun) {
    const order = JSON.parse(readFileSync(join(repo('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
    await run('accord-gateway', ['src/cli.ts', 'init', '--data', gwDir]);
    writeFileSync(join(gwDir, 'owner.input.json'), JSON.stringify({ zone: order.zone, address: order.address }));
    await run('accord-gateway', ['src/cli.ts', 'owner', '--data', gwDir, '--file', join(gwDir, 'owner.input.json')]);
    // денег в кошельке нет: человек платит со счёта в банке-эмитенте (ниже), банк выпускает недостающее в момент оплаты
    // паспорт человека в реестре транспорта: права A и B — для аренды байков и машин
    writeFileSync(join(gwDir, 'person.claims.json'), JSON.stringify({ name: 'Тест Тестов', document: { country: 'RU', number: '4500000001' }, licenses: ['A', 'B'] }));
    await run('accord-agent', ['src/cli.ts', 'credential-apply', '--data', gwDir, '--verifier', `${RREG}=${url(P.rentReg)}`, '--claims', join(gwDir, 'person.claims.json')]);
    await run('accord-agent', ['src/cli.ts', 'credential-wait', '--data', gwDir]);
    // полис ДМС человека: терапия и диагностика, без стоматологии, лимит 50 000 ₽, доплата 10%
    await run('accord-insurer', ['examples/health/health-insurer.ts', 'policy', did('gateway'), '--data', hinsDir, '--covers', 'therapy,diagnostics', '--excludes', 'dentistry', '--limit', '5000000', '--copay', '10']);
    // ключ подключения для ИИ-агента: шлюз хранит только хеш, сам ключ — здесь, только для вас
    const out = await run('accord-gateway', ['src/cli.ts', 'client', 'add', 'Claude Code', '--data', gwDir]);
    writeFileSync(join(D, 'ai-key'), (out.match(/accord_[A-Za-z0-9_-]+/)?.[0] ?? '') + '\n', { mode: 0o600 });
    // у магазина и доставки — деньги на залоги (плата арбитру, страховой взнос)
    for (const org of ['shop', 'carrier']) await mint(join(D, org, 'keys.json'), 1_000_000);
  }
  // банк-эмитент (ADR 0102): ключ эмитента сети; счета — у человека за шлюзом, магазина и доставки
  const bankDir = join(D, 'bank'), BANK = (JSON.parse(readFileSync(join(CH, 'issuer.json'), 'utf8')) as { did: string }).did;
  if (firstRun) {
    await run('accord-issuer', ['src/cli.ts', 'open', did('gateway'), '--data', bankDir, '--amount', '1000000']);
    for (const org of ['shop', 'carrier']) await run('accord-issuer', ['src/cli.ts', 'open', did(org), '--data', bankDir]);
  }
  await start('bank', 'accord-issuer', ['src/cli.ts', 'serve', '--data', bankDir, '--keys', join(CH, 'issuer.json'), '--chain', net.url, '--chain-id', net.name, '--port', String(P.bank), '--name', 'Банк-эмитент'], 'слушает');
  if (firstRun) await run('accord-agent', ['src/cli.ts', 'bank-set', `${BANK}=${url(P.bank)}`, '--data', gwDir]);
  await start('gateway', 'accord-gateway', ['src/cli.ts', 'serve', '--data', gwDir, '--port', String(P.gateway), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--indexer', url(P.indexer), '--indexer', url(P.rentIdx), '--taxi-indexer', `${TAXI}=${url(P.taxi)}`, '--rental',
    '--indexer', url(P.clinicIdx), '--clinic', '--insurer', `${HINS}=${url(P.healthIns)}`,
    '--indexer', url(P.eventsIdx), '--tickets', '--indexer', url(P.mediaIdx), '--media'], 'шлюз поднят');
  if (firstRun) writeFileSync(join(D, '.ready'), new Date().toISOString());

  const token = readFileSync(join(gwDir, 'owner-token'), 'utf8').trim();
  // для наблюдателя (ACCORD_TAP_DIR): кто есть кто — по did из ключей участников
  if (process.env.ACCORD_TAP_DIR) {
    const reg = (id: string, role: string, name: string, port: number) => ({ id, role, name, did: did(id), url: url(port) });
    writeFileSync(join(process.env.ACCORD_TAP_DIR, 'registry.json'), JSON.stringify({ world: { name: 'Локальная сеть', center: { lat_e6: 55_750_000, lon_e6: 37_620_000 }, currency: 'RUB' }, participants: [
      reg('accreditor', 'accreditor', 'Аккредитор', P.accreditor), reg('verifier', 'verifier', 'Верификатор', P.verifier), reg('indexer', 'indexer', 'Индексатор', P.indexer),
      reg('shop', 'shop', 'Магазин', P.shop), reg('carrier', 'carrier', 'Доставка', P.carrier),
      reg('taxi-registry', 'verifier', 'Реестр такси', P.registry), reg('medical', 'verifier', 'Медпункт', P.medical), reg('taxi-indexer', 'indexer', 'Индексатор такси', P.taxi),
      reg('car1', 'car', 'Такси А001АА77', P.car1), reg('car2', 'car', 'Такси В002ВВ77', P.car2),
      reg('rental-registry', 'verifier', 'Реестр транспорта', P.rentReg), reg('rental-indexer', 'indexer', 'Индексатор проката', P.rentIdx),
      reg('rent1', 'owner', 'Прокат Phuket Wheels', P.rent1), reg('rent2', 'owner', 'Частник Сомчай', P.rent2),
      reg('health-registry', 'verifier', 'Реестр лицензий', P.healthReg), reg('clinic-indexer', 'indexer', 'Индексатор клиник', P.clinicIdx),
      reg('clinic', 'clinic', 'Клиника', P.clinic), reg('pharmacy', 'shop', 'Аптека', P.pharmacy), reg('health-insurer', 'insurer', 'Страховая ДМС', P.healthIns),
      reg('events-indexer', 'indexer', 'Индексатор мероприятий', P.eventsIdx), reg('cinema', 'organizer', 'Кинотеатр', P.cinema),
      reg('media-indexer', 'indexer', 'Индексатор подписок', P.mediaIdx), reg('media-video', 'provider', 'Онлайн-кино', P.video), reg('media-music', 'provider', 'Музыка', P.music), reg('media-channel', 'provider', 'Канал автора', P.channel),
      reg('arbiter', 'arbiter', 'Арбитр', P.arbiter), { id: 'bank', role: 'issuer', name: 'Банк-эмитент', did: BANK, url: url(P.bank) }, reg('insurer', 'insurer', 'Страховщик', P.insurer), reg('gateway', 'buyer', 'Покупатель (шлюз)', P.gateway),
    ] }));
  }
  const aiKey = keyFile();
  console.log(`
Локальная сеть Accord поднята: каждый участник — свой процесс (PID в .pids/local.pids, журналы в accord-e2e/local-data/logs).

  аккредитор       ${url(P.accreditor)}
  верификатор      ${url(P.verifier)}
  индексатор       ${url(P.indexer)}   (схема goods)
  магазин          ${url(P.shop)}      «Пример-Хозтовары»
  служба доставки  ${url(P.carrier)}
  сеть Accord         ${url(P.chain)}    суммы и стороны в сети скрыты
  банк-эмитент     ${url(P.bank)}    у вас счёт ¤10 000 ₽ (ненастоящих), кошелёк пуст: банк выпускает недостающее в момент оплаты
                   и списывает со счёта; счета: cd accord-issuer && bun run cli accounts --data ../accord-e2e/local-data/bank
  страховщик       ${url(P.insurer)}    страхует грузы магазина: 1% от покрытия, 10–1000 ₽; возмещение — из его депозита по решению арбитра
  арбитр           ${url(P.arbiter)}    аккредитован (депозит 5000 ₽), плата корзинами: до 1000 ₽ — 20 ₽, до 100 000 ₽ — 200 ₽, выше — 2000 ₽; дела: cd accord-arbiter && bun run cli cases --data ../accord-e2e/local-data/arbiter
  реестр такси     ${url(P.registry)}    водители и машины; якорь репутации — по документу и VIN
  медпункт         ${url(P.medical)}    предсменный осмотр на 12 часов
  индексатор такси ${url(P.taxi)}    живое присутствие машин
  такси            ${url(P.car1)}  А001АА77, Лада Веста, белая — 50 ₽ + 15 ₽/км, от 100 ₽
                   ${url(P.car2)}  В002ВВ77, Шкода Октавия, серая — 100 ₽ + 20 ₽/км, от 150 ₽
  реестр транспорта ${url(P.rentReg)}   права A и B, паспорт каждого байка и машины
  индексатор проката ${url(P.rentIdx)} (схема rental)
  прокат           ${url(P.rent1)}  Phuket Wheels: Yamaha NMAX — 350 ₽/сут., залог 4000 ₽; Toyota Yaris — 1500 ₽/сут., залог 10 000 ₽
  частник          ${url(P.rent2)}  Сомчай: Honda Click — 250 ₽/сут., залог 3000 ₽
  реестр лицензий  ${url(P.healthReg)}    врачи, клиники, аптеки
  индексатор клиник ${url(P.clinicIdx)}  (схема clinic)
  клиника          ${url(P.clinic)}  терапевт 3000 ₽, стоматолог 8000 ₽; неявка — 30%, бесплатная отмена за 2 ч
  страховая (ДМС)  ${url(P.healthIns)}  у вас полис: терапия и диагностика, без стоматологии, лимит 50 000 ₽, доплата 10%
  аптека           ${url(P.pharmacy)}  парацетамол без рецепта; амоксициллин и метформин — по рецепту, самовывоз
  индексатор мероприятий ${url(P.eventsIdx)} (схема events)
  кинотеатр        ${url(P.cinema)}  «Комедия выходного дня» через 3 ч — 450 ₽, билеты можно дарить, до 10 в одни руки;
                   премьера через 4 ч — 1200 ₽, именные, 1 в одни руки, деньги кинотеатру сразу
  индексатор подписок ${url(P.mediaIdx)} (схема media)
  онлайн-кино      ${url(P.video)}  подписка 399 ₽/мес.; новинка — напрокат на 48 ч за 299 ₽
  музыка           ${url(P.music)}  подписка 199 ₽/мес. или трек навсегда за 99 ₽
  канал автора     ${url(P.channel)}  подписка 299 ₽/мес.; закрытые посты
  шлюз             ${url(P.gateway)}

Ссылка для ИИ-агента: ${url(P.gateway)}
  ключ ИИ:      ${aiKey}   (отозвать: cd accord-gateway && bun run cli client list / client revoke <id> --data ../accord-e2e/local-data/gateway)
  Claude Code:  claude mcp add --transport http accord ${url(P.gateway)}/mcp --header "Authorization: Bearer ${aiKey}"
  и сказать:    «купи белой краски литра на 2–3 с доставкой»
            или «вызови такси от дома (55.760000, 37.640000) до 55.800000, 37.700000»
            или «найди скутер рядом на 2 дня»
            или «запиши к терапевту на завтра в 10, по страховке»
            или «купи 4 билета на комедию вечером»
            или «подпиши меня на онлайн-кино и включи "Тихую реку"»

Клиника (id — bun examples/clinic/clinic-cli.ts visits --data …):
  cd accord-node && bun examples/clinic/clinic-cli.ts serve <id> --doctor d-ivanova --summary "…" --data ../accord-e2e/local-data/clinic
                 bun examples/clinic/clinic-cli.ts rx <id> --doctor d-ivanova --inn amoxicillin --form capsules --dose "500 mg" --quantity 1 --data …
Аптека: bun examples/pharmacy/pharmacy-cli.ts ready <id> --data ../accord-e2e/local-data/pharmacy
Кинотеатр, контроль на входе — турникет вызывает телефон по ближнему каналу (ADR 0027); из командной строки его нет.
Автор канала публикует пост: cd accord-node && bun examples/media/media-cli.ts post "текст" --data ../accord-e2e/local-data/media-channel

Арендодатель на выдаче и возврате (id — bun examples/rental/owner-cli.ts rentals --data …):
  cd accord-node && bun examples/rental/owner-cli.ts act-handover <id> --data ../accord-e2e/local-data/rent2
                 bun examples/rental/owner-cli.ts act-return <id> …

Встреча (курьер у двери, прилавок, ресепшен, посадка, выдача по акту) — по ближнему каналу между устройствами рядом
(ADR 0026); в локальной сети из процессов её нет. Без неё выплата по сроку не наступает — человек подтверждает
«получил» сам (через ИИ, с подтверждения на своей странице), или по сроку деньги вернутся.

Водитель отмечает поездку (id — в журнале local-data/logs/car1.log или: bun examples/taxi/car-cli.ts rides):
  cd accord-node && bun examples/taxi/car-cli.ts arrived --data ../accord-e2e/local-data/car1 <id>
                 bun examples/taxi/car-cli.ts dropped --data ../accord-e2e/local-data/car1 <id>

Подтверждения оплаты и встреч — только для вас, ИИ эту ссылку не давайте:
  ${url(P.gateway)}/confirm?token=${token}

Остановить всё — Ctrl+C.
`);
  if (process.env.ACCORD_LOCAL_EXIT) { stopAll(); process.exit(0); }
} catch (e) {
  console.error('не удалось поднять сеть:', (e as Error).message);
  stopAll();
  process.exit(1);
}
