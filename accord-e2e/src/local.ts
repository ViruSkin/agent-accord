// Local Accord network: each participant is a separate process from its own repository, started by its own command line.
// Run: bun run local   (Ctrl+C stops everything). --fresh — start with clean data.
// Process PIDs are written to .pids/local.pids; the file is deleted on stop.
import { ownerLink } from '../../accord-gateway/src/owner.ts';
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
// each process has its own working folder: the relative tap path is expanded here, one for all
if (process.env.ACCORD_TAP_DIR) { process.env.ACCORD_TAP_DIR = resolvePath(process.env.ACCORD_TAP_DIR); mkdirSync(process.env.ACCORD_TAP_DIR, { recursive: true }); }
const env = { ...process.env };
mkdirSync(join(ROOT, '.pids'), { recursive: true });
const firstRun = !existsSync(join(D, '.ready'));

/** A one-off participant command; we wait for it to finish. */
async function run(cwd: string, args: string[]): Promise<string> {
  const p = Bun.spawn(['bun', ...args], { cwd: repo(cwd), env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  if (await p.exited !== 0) throw new Error(`${cwd}: bun ${args.join(' ')}\n${out}${err}`);
  return out;
}

const children: { name: string; proc: ReturnType<typeof Bun.spawn> }[] = [];
/** A long-running service process. Readiness is a line in its output (an event, not polling). Output goes to local-data/logs. */
async function start(name: string, cwd: string, args: string[], ready: string): Promise<void> {
  const proc = Bun.spawn(['bun', ...args], { cwd: repo(cwd), env, stdout: 'pipe', stderr: 'pipe' });
  children.push({ name, proc });
  appendFileSync(PIDS, `${proc.pid} bun ${args.join(' ')} (${cwd}) ${new Date().toISOString()}\n`);
  const log = createWriteStream(join(D, 'logs', `${name}.log`), { flags: 'a' });
  const dec = new TextDecoder();
  let seen = '';
  await new Promise<void>((resolve, reject) => {
    let done = false;
    proc.exited.then(code => { if (!done) reject(new Error(`${name} exited (code ${code}), see local-data/logs/${name}.log`)); });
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
    // stop only our own process: check via /proc/<PID>/cmdline
    let cmd = '';
    try { cmd = readFileSync(`/proc/${c.proc.pid}/cmdline`, 'utf8'); } catch { continue; }
    if (cmd.includes('bun')) c.proc.kill();
  }
  rmSync(PIDS, { force: true });
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { stopAll(); console.log('\nall participants stopped'); process.exit(0); });

const log = (s: string) => console.log(s);
try {
  // ---- accreditor, verifier, Accord network (one validator; issuer of ¤RUB) ----
  const CH = join(D, 'chain');
  if (firstRun) {
    await run('accord-accreditor', ['src/cli.ts', 'init', '--data', join(D, 'accreditor')]);
    await run('accord-verifier', ['src/cli.ts', 'init', '--data', join(D, 'verifier')]);
    await run('accord-chain', ['src/cli.ts', 'init', '--dir', CH, '--nodes', '1', '--base-port', String(P.chain), '--chain', 'accord-local']);
  }
  // the accreditor "in the role of the state" and the "notary" verifier are examples from their repositories
  await start('accreditor', 'accord-accreditor', ['examples/state/service.ts', '--data', join(D, 'accreditor'), '--port', String(P.accreditor)], 'listening');
  await start('verifier', 'accord-verifier', ['examples/notary/service.ts', '--data', join(D, 'verifier'), '--port', String(P.verifier)], 'listening');
  await start('chain', 'accord-chain', ['src/cli.ts', 'node', '--dir', CH, '--node', '1'], 'listening');
  const [ACC, VER] = [did('accreditor'), did('verifier')];
  const net = JSON.parse(await run('accord-chain', ['src/cli.ts', 'info', '--dir', CH])) as { chain: string; name: string; url: string; validators: string[] };
  const CHAIN = ['--chain', `${net.chain}=${net.url}`, '--chain-id', net.name];
  /** Issue ¤RUB to a participant's shielded wallet (by its key file) or to an open account. */
  const mint = async (keys: string, amount: number) => {
    const addr = (await run('accord-chain', ['src/cli.ts', 'address', '--keys', keys])).trim();
    await run('accord-chain', ['src/cli.ts', 'mint', '--dir', CH, '--to', addr, '--amount', String(amount)]);
  };
  /** Connect an organization's node to the network (remembered in its settings). */
  const joinChain = (dir: string) => run('accord-node', ['src/cli.ts', 'chain', '--data', dir, '--url', net.url, '--id', net.name]);
  if (firstRun) await run('accord-chain', ['src/cli.ts', 'reserve', '--dir', CH, '--amount', '1000000000']);

  if (firstRun) {
    log('accrediting the verifier…');
    await run('accord-verifier', ['src/cli.ts', 'apply-accreditation', '--data', join(D, 'verifier'), '--accreditor', ACC, '--url', url(P.accreditor),
      '--name', 'Verification Center No. 1', '--public-url', url(P.verifier), '--kinds', 'person,organization', '--contact', 'claims@uc1.example']);
    const appId = (await run('accord-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split(/\s+/)[0]!;
    const wait = run('accord-verifier', ['src/cli.ts', 'accreditation-wait', '--data', join(D, 'verifier')]);
    await run('accord-accreditor', ['src/cli.ts', 'approve', '--data', join(D, 'accreditor'), '--', appId]);
    await wait;
    // in the network itself the verifier is recognized by the network's accreditor: passports it issues give organizations a transaction limit
    await run('accord-chain', ['src/cli.ts', 'accredit', '--dir', CH, '--subject', VER, '--roles', 'verifier']);
    await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'indexer'), '--schema', 'examples/goods-indexer/schema.json',
      '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  }
  // the arbiter
  if (firstRun) { await run('accord-arbiter', ['src/cli.ts', 'init', '--data', join(D, 'arbiter'), '--public-url', url(P.arbiter), '--name', 'Arbiter No. 1', '--bracket', '100000:2000', '--bracket', '10000000:20000', '--bracket', ':200000', '--currency', 'RUB']); await joinChain(join(D, 'arbiter')); }
  await start('arbiter', 'accord-arbiter', ['src/cli.ts', 'serve', '--data', join(D, 'arbiter'), '--port', String(P.arbiter)], 'listening');
  const ARB = did('arbiter');
  if (firstRun) {
    log('accrediting the arbiter (stake of 5000 ₽ with the accreditor)…');
    await run('accord-accreditor', ['src/cli.ts', 'arbiters', '--data', join(D, 'accreditor'), ...CHAIN, '--min-stake', '500000', '--currency', 'RUB']);
    await run('accord-chain', ['src/cli.ts', 'issue', '--dir', CH, '--to', ARB, '--amount', '500000']);
    await run('accord-arbiter', ['src/cli.ts', 'apply-accreditation', '--data', join(D, 'arbiter'), '--accreditor', `${ACC}=${url(P.accreditor)}`, '--stake', '500000', '--currency', 'RUB', '--name', 'Arbiter No. 1']);
    const wait = run('accord-arbiter', ['src/cli.ts', 'accreditation-wait', '--data', join(D, 'arbiter')]);
    const apps = (await run('accord-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split('\n');
    await run('accord-accreditor', ['src/cli.ts', 'approve', '--data', join(D, 'accreditor'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
    await wait;
  }

  await start('indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'indexer'), '--port', String(P.indexer)], 'listening');
  const IDX = did('indexer');

  /** An organization: a node, an organization passport from the verifier, the indexer's schemas. */
  // the cargo insurer: 1% of coverage, 10–1000 ₽; capital of 30,000 ₽ for coverage deposits
  if (firstRun) {
    await run('accord-insurer', ['src/cli.ts', 'init', '--data', join(D, 'insurer'), '--public-url', url(P.insurer), '--name', 'Cargo Insurer', '--percent', '1', '--min', '1000', '--max', '100000', '--currency', 'RUB', '--max-coverage', '1000000', '--arbiter', ARB]);
    await joinChain(join(D, 'insurer'));
  }
  await start('insurer', 'accord-insurer', ['src/cli.ts', 'serve', '--data', join(D, 'insurer'), '--port', String(P.insurer)], 'listening');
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
  log('shop…');
  await organization('shop', P.shop, shop.organization_claims, ['examples/shop/shop-service.ts'], 'accepts', ['examples/shop/publish-catalog.ts'], shop.disclose.join(','), ['--insurer', `${INS}=${url(P.insurer)}`, '--pickup']);
  log('delivery service…');
  await organization('carrier', P.carrier, carrier.organization_claims, ['examples/carrier/carrier-service.ts'], 'delivery service', ['examples/carrier/publish-card.ts'], carrier.disclose.join(','));

  // ---- taxi (ADR 0012): taxi registry and medical station, taxi indexer, cars with drivers on shift ----
  /** A taxi verifier: the example's rules decide immediately, no operator needed. */
  async function taxiVerifier(name: string, port: number, kinds: string, title: string, extra: string[] = [], service = 'examples/taxi-registry/service.ts') {
    const dir = join(D, name);
    if (firstRun) await run('accord-verifier', ['src/cli.ts', 'init', '--data', dir]);
    await start(name, 'accord-verifier', [service, '--data', dir, '--port', String(port), ...extra], 'listening');
    if (firstRun) {
      await run('accord-verifier', ['src/cli.ts', 'apply-accreditation', '--data', dir, '--accreditor', ACC, '--url', url(P.accreditor), '--name', title, '--public-url', url(port), '--kinds', kinds, '--contact', `claims@${name}.example`]);
      const wait = run('accord-verifier', ['src/cli.ts', 'accreditation-wait', '--data', dir]);
      const apps = (await run('accord-accreditor', ['src/cli.ts', 'applications', '--data', join(D, 'accreditor')])).trim().split('\n');
      await run('accord-accreditor', ['src/cli.ts', 'approve', '--data', join(D, 'accreditor'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
      await wait;
    }
    return did(name);
  }
  log('taxi: registry, medical station, indexer…');
  const REG = await taxiVerifier('taxi-registry', P.registry, 'person,vehicle', 'Taxi registry');
  const MED = await taxiVerifier('medical', P.medical, 'person', 'Medical station: pre-shift check', ['--medical']);
  await start('taxi-indexer', 'accord-indexer', ['examples/taxi-indexer/service.ts', '--data', join(D, 'taxi-indexer'), '--port', String(P.taxi), '--accreditor', `${ACC}=${url(P.accreditor)}`, '--chain', `${net.chain}=${net.validators.join(',')}`], 'listening');
  const TAXI = did('taxi-indexer');
  const cars = [
    { name: 'car1', port: P.car1, plate: 'A001AA77', vin: 'XTA21000000000001', model: 'Lada Vesta', color: 'white', at: '55761000,37641000', tariff: '5000,1500,10000', doc: 'RU:7700000001', lic: '77 00 000001', driver: 'Ivan' },
    { name: 'car2', port: P.car2, plate: 'B002BB77', vin: 'XTA21000000000002', model: 'Skoda Octavia', color: 'gray', at: '55765000,37645000', tariff: '10000,2000,15000', doc: 'RU:7700000002', lic: '77 00 000002', driver: 'Pyotr' },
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
    // the medical check is redone every shift, a shift lasts no longer than the medical check
    await run('accord-agent', ['examples/taxi/driver.ts', 'medical', '--data', drv, '--medical', `${MED}=${url(P.medical)}`]);
    await run('accord-agent', ['examples/taxi/driver.ts', 'shift', '--data', drv, '--car', did(c.name), '--hours', '8', '--out', join(dir, 'shift.json')]);
    await start(c.name, 'accord-node', ['examples/taxi/car-service.ts', '--data', dir, '--port', String(c.port), ...CHAIN, '--taxi-indexer', `${TAXI}=${url(P.taxi)}`, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--at', c.at, '--tariff', c.tariff], 'http://');
  }

  // ---- bike and car rental (ADR 0013): vehicle registry, rental indexer, a rental company and a private owner ----
  log('rental: vehicle registry, rental indexer, owners…');
  const RREG = await taxiVerifier('rental-registry', P.rentReg, 'person,organization,vehicle', 'Registry of vehicles and drivers', [], 'examples/rental-registry/service.ts');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'rental-indexer'), '--schema', 'examples/rental-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--require', 'organization,person', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('rental-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'rental-indexer'), '--port', String(P.rentIdx)], 'listening');
  const RIX = did('rental-indexer');
  const owners = [
    { name: 'rent1', port: P.rent1, title: 'Phuket Wheels', kind: 'company', claims: { legal_name: 'Phuket Wheels Co., Ltd.' }, disclose: 'organization,legal_name', units: [
      { plate: 'ภก 2001', vin: 'MH3SG3110PK000001', model: 'Yamaha NMAX 155', kind: 'scooter', category: 'A', perDay: 35000, deposit: 400000, at: '55762000,37642000' },
      { plate: 'ภก 3001', vin: 'MR2K29F3000000001', model: 'Toyota Yaris', kind: 'car', category: 'B', perDay: 150000, deposit: 1000000, at: '55762000,37642000' }] },
    { name: 'rent2', port: P.rent2, title: 'Somchai (private owner)', kind: 'private', claims: { name: 'Somchai', document: { country: 'TH', number: '3100100000001' } }, disclose: 'human', units: [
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
    // the service comes before registration: the indexer itself fetches the journal from the node
    await start(ow.name, 'accord-node', ['examples/rental/owner-service.ts', '--data', dir, '--port', String(ow.port), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`], 'http://');
    if (firstRun) {
      await run('accord-node', ['src/cli.ts', 'schemas', '--data', dir, '--indexer', `${RIX}=${url(P.rentIdx)}`]);
      await run('accord-node', ['examples/rental/owner-cli.ts', 'publish', '--data', dir, '--indexer', RIX, '--name', ow.title, '--owner-kind', ow.kind]);
      await run('accord-node', ['src/cli.ts', 'register', '--data', dir, '--indexer', RIX, '--disclose', ow.disclose]);
    }
  }

  // ---- pharmacy and clinic (ADR 0014, 0015): license registry, clinic indexer, health insurer, clinic, pharmacy ----
  log('health: license registry, health insurer, clinic, pharmacy…');
  const HREG = await taxiVerifier('health-registry', P.healthReg, 'person,organization', 'Registry of medical licenses', [], 'examples/health-registry/service.ts');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'clinic-indexer'), '--schema', 'examples/clinic-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('clinic-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'clinic-indexer'), '--port', String(P.clinicIdx)], 'listening');
  const CIX = did('clinic-indexer');
  // the health insurer (voluntary health insurance): an organization passport from the notary; policies and guarantees for a visit
  const hinsDir = join(D, 'health-insurer'), clinicDir = join(D, 'clinic');
  if (firstRun) {
    for (const [dir, port] of [[hinsDir, P.healthIns], [clinicDir, P.clinic]] as const) { await run('accord-node', ['src/cli.ts', 'init', '--data', dir, '--public-url', url(port)]); await joinChain(dir); }
    writeFileSync(join(hinsDir, 'claims.json'), JSON.stringify({ legal_name: 'Example Insurance JSC', registration_number: '0000000000002', address: 'Exampleville' }));
    await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', hinsDir, '--verifier', `${VER}=${url(P.verifier)}`, '--claims', join(hinsDir, 'claims.json')]);
    const wait = run('accord-node', ['src/cli.ts', 'credential-wait', '--data', hinsDir]);
    const apps = (await run('accord-verifier', ['src/cli.ts', 'applications', '--data', join(D, 'verifier')])).trim().split('\n');
    await run('accord-verifier', ['src/cli.ts', 'approve', '--data', join(D, 'verifier'), '--', apps.at(-1)!.split(/\s+/)[0]!]);
    await wait;
    await mint(join(hinsDir, 'keys.json'), 2_000_000);
    // the clinic: a medical organization passport, licensed doctors, money for penalties and guarantees to the arbiter
    const clinicData = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/clinic/clinic.json'), 'utf8'));
    writeFileSync(join(clinicDir, 'claims.json'), JSON.stringify(clinicData.organization_claims));
    await run('accord-node', ['src/cli.ts', 'credential-apply', '--data', clinicDir, '--verifier', `${HREG}=${url(P.healthReg)}`, '--claims', join(clinicDir, 'claims.json')]);
    await run('accord-node', ['src/cli.ts', 'credential-wait', '--data', clinicDir]);
    for (const d of clinicData.doctors as { id: string }[]) await run('accord-node', ['examples/clinic/clinic-cli.ts', 'doctor-add', '--data', clinicDir, '--registry', `${HREG}=${url(P.healthReg)}`, '--id', d.id]);
    await mint(join(clinicDir, 'keys.json'), 1_000_000);
  }
  const HINS = did('health-insurer'), CLINIC = did('clinic');
  await start('health-insurer', 'accord-insurer', ['examples/health/health-insurer.ts', 'serve', '--data', hinsDir, '--port', String(P.healthIns), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--clinic', CLINIC], 'accepting');
  await start('clinic', 'accord-node', ['examples/clinic/visit-service.ts', '--data', clinicDir, '--port', String(P.clinic), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--insurer', HINS], 'accepts appointments');
  if (firstRun) {
    await run('accord-node', ['src/cli.ts', 'schemas', '--data', clinicDir, '--indexer', `${CIX}=${url(P.clinicIdx)}`]);
    await run('accord-node', ['examples/clinic/clinic-cli.ts', 'publish', '--data', clinicDir, '--indexer', CIX]);
    await run('accord-node', ['src/cli.ts', 'register', '--data', clinicDir, '--indexer', CIX, '--disclose', 'organization,legal_name']);
  }
  // the pharmacy is a shop: over-the-counter items with delivery and pickup, prescription items — pickup by prescription
  const pharmacyData = JSON.parse(readFileSync(join(repo('accord-node'), 'examples/pharmacy/pharmacy.json'), 'utf8'));
  await organization('pharmacy', P.pharmacy, pharmacyData.organization_claims, ['examples/pharmacy/pharmacy-service.ts'], 'pharmacy', ['examples/shop/publish-catalog.ts', '--catalog', 'examples/pharmacy/pharmacy.json'], pharmacyData.disclose.join(','), ['--registry', HREG]);
  if (firstRun) { await mint(join(D, 'pharmacy', 'keys.json'), 1_000_000); await run('accord-node', ['src/cli.ts', 'passport-bind', '--data', join(D, 'pharmacy')]); }

  // ---- tickets (ADR 0016): events indexer and a cinema; the per-person limit goes by the anchor of the vehicle registry passport ----
  log('cinema: events indexer, cinema…');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'events-indexer'), '--schema', 'examples/events-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('events-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'events-indexer'), '--port', String(P.eventsIdx)], 'listening');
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
    await run('accord-node', ['src/cli.ts', 'passport-bind', '--data', cinemaDir]);    // issuing, registering and using tickets — within the organization's limit
  }
  if (firstRun) await run('accord-node', ['src/cli.ts', 'schemas', '--data', cinemaDir, '--indexer', `${EIX}=${url(P.eventsIdx)}`]);
  // the service itself publishes sessions at startup (session times count from the launch)
  await start('cinema', 'accord-node', ['examples/cinema/cinema-service.ts', '--data', cinemaDir, '--port', String(P.cinema), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--registry', RREG, '--indexer', EIX], 'sells tickets');
  if (firstRun) await run('accord-node', ['src/cli.ts', 'register', '--data', cinemaDir, '--indexer', EIX, '--disclose', 'organization,legal_name']);

  // ---- digital subscriptions (ADR 0017): an indexer and three services on one framework ----
  log('subscriptions: online cinema, music, channel…');
  if (firstRun) await run('accord-indexer', ['src/cli.ts', 'init', '--data', join(D, 'media-indexer'), '--schema', 'examples/media-indexer/schema.json',
    '--accreditor', `${ACC}=${url(P.accreditor)}`, '--claims', 'organization,legal_name', '--chain', `${net.chain}=${net.validators.join(',')}`]);
  await start('media-indexer', 'accord-indexer', ['src/cli.ts', 'serve', '--data', join(D, 'media-indexer'), '--port', String(P.mediaIdx)], 'listening');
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
    await start(`media-${k}`, 'accord-node', ['examples/media/media-service.ts', '--data', dir, '--port', String(port), '--file', file, ...CHAIN, ...(firstRun ? ['--indexer', MIX] : [])], 'accepts subscribers');
    if (firstRun) await run('accord-node', ['src/cli.ts', 'register', '--data', dir, '--indexer', MIX, '--disclose', 'organization,legal_name']);
  }

  // ---- gateway for AI agents: the person's identity, zone and address, money ----
  const gwDir = join(D, 'gateway');
  const keyFile = () => existsSync(join(D, 'ai-key')) ? readFileSync(join(D, 'ai-key'), 'utf8').trim() : '';
  if (firstRun) {
    const order = JSON.parse(readFileSync(join(repo('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
    await run('accord-gateway', ['src/cli.ts', 'init', '--data', gwDir]);
    writeFileSync(join(gwDir, 'owner.input.json'), JSON.stringify({ zone: order.zone, address: order.address }));
    await run('accord-gateway', ['src/cli.ts', 'owner', '--data', gwDir, '--file', join(gwDir, 'owner.input.json')]);
    // there is no money in the wallet: the person pays from an account at the issuing bank (below), the bank issues what is missing at the moment of payment
    // the person's passport in the vehicle registry: licenses A and B — for renting bikes and cars
    writeFileSync(join(gwDir, 'person.claims.json'), JSON.stringify({ name: 'Test Testov', document: { country: 'RU', number: '4500000001' }, licenses: ['A', 'B'] }));
    await run('accord-agent', ['src/cli.ts', 'credential-apply', '--data', gwDir, '--verifier', `${RREG}=${url(P.rentReg)}`, '--claims', join(gwDir, 'person.claims.json')]);
    await run('accord-agent', ['src/cli.ts', 'credential-wait', '--data', gwDir]);
    // the person's health insurance policy: therapy and diagnostics, no dentistry, limit 50,000 ₽, co-payment 10%
    await run('accord-insurer', ['examples/health/health-insurer.ts', 'policy', did('gateway'), '--data', hinsDir, '--covers', 'therapy,diagnostics', '--excludes', 'dentistry', '--limit', '5000000', '--copay', '10']);
    // the connection key for the AI agent: the gateway stores only the hash, the key itself is here, only for you
    const out = await run('accord-gateway', ['src/cli.ts', 'client', 'add', 'Claude Code', '--data', gwDir]);
    writeFileSync(join(D, 'ai-key'), (out.match(/accord_[A-Za-z0-9_-]+/)?.[0] ?? '') + '\n', { mode: 0o600 });
    // the shop and the carrier have money for deposits (the arbiter's fee, the insurance premium)
    for (const org of ['shop', 'carrier']) await mint(join(D, org, 'keys.json'), 1_000_000);
  }
  // the issuing bank (ADR 0102): the network issuer's key; the person behind the gateway, the shop and the carrier have accounts
  const bankDir = join(D, 'bank'), BANK = (JSON.parse(readFileSync(join(CH, 'issuer.json'), 'utf8')) as { did: string }).did;
  if (firstRun) {
    await run('accord-issuer', ['src/cli.ts', 'open', did('gateway'), '--data', bankDir, '--amount', '1000000']);
    for (const org of ['shop', 'carrier']) await run('accord-issuer', ['src/cli.ts', 'open', did(org), '--data', bankDir]);
  }
  await start('bank', 'accord-issuer', ['src/cli.ts', 'serve', '--data', bankDir, '--keys', join(CH, 'issuer.json'), '--chain', net.url, '--chain-id', net.name, '--port', String(P.bank), '--name', 'Issuing Bank'], 'listening');
  if (firstRun) await run('accord-agent', ['src/cli.ts', 'bank-set', `${BANK}=${url(P.bank)}`, '--data', gwDir]);
  await start('gateway', 'accord-gateway', ['src/cli.ts', 'serve', '--data', gwDir, '--port', String(P.gateway), ...CHAIN, '--accreditor', `${ACC}=${url(P.accreditor)}`, '--indexer', url(P.indexer), '--indexer', url(P.rentIdx), '--taxi-indexer', `${TAXI}=${url(P.taxi)}`, '--rental',
    '--indexer', url(P.clinicIdx), '--clinic', '--insurer', `${HINS}=${url(P.healthIns)}`,
    '--indexer', url(P.eventsIdx), '--tickets', '--indexer', url(P.mediaIdx), '--media'], 'gateway is up');
  if (firstRun) writeFileSync(join(D, '.ready'), new Date().toISOString());

  const token = readFileSync(join(gwDir, 'owner-token'), 'utf8').trim();
  // for the observer (ACCORD_TAP_DIR): who is who — by the did from the participants' keys
  if (process.env.ACCORD_TAP_DIR) {
    const reg = (id: string, role: string, name: string, port: number) => ({ id, role, name, did: did(id), url: url(port) });
    writeFileSync(join(process.env.ACCORD_TAP_DIR, 'registry.json'), JSON.stringify({ world: { name: 'Local network', center: { lat_e6: 55_750_000, lon_e6: 37_620_000 }, currency: 'RUB' }, participants: [
      reg('accreditor', 'accreditor', 'Accreditor', P.accreditor), reg('verifier', 'verifier', 'Verifier', P.verifier), reg('indexer', 'indexer', 'Indexer', P.indexer),
      reg('shop', 'shop', 'Shop', P.shop), reg('carrier', 'carrier', 'Delivery', P.carrier),
      reg('taxi-registry', 'verifier', 'Taxi registry', P.registry), reg('medical', 'verifier', 'Medical station', P.medical), reg('taxi-indexer', 'indexer', 'Taxi indexer', P.taxi),
      reg('car1', 'car', 'Taxi A001AA77', P.car1), reg('car2', 'car', 'Taxi B002BB77', P.car2),
      reg('rental-registry', 'verifier', 'Vehicle registry', P.rentReg), reg('rental-indexer', 'indexer', 'Rental indexer', P.rentIdx),
      reg('rent1', 'owner', 'Phuket Wheels Rental', P.rent1), reg('rent2', 'owner', 'Private owner Somchai', P.rent2),
      reg('health-registry', 'verifier', 'License registry', P.healthReg), reg('clinic-indexer', 'indexer', 'Clinic indexer', P.clinicIdx),
      reg('clinic', 'clinic', 'Clinic', P.clinic), reg('pharmacy', 'shop', 'Pharmacy', P.pharmacy), reg('health-insurer', 'insurer', 'Health insurer', P.healthIns),
      reg('events-indexer', 'indexer', 'Events indexer', P.eventsIdx), reg('cinema', 'organizer', 'Cinema', P.cinema),
      reg('media-indexer', 'indexer', 'Subscription indexer', P.mediaIdx), reg('media-video', 'provider', 'Online cinema', P.video), reg('media-music', 'provider', 'Music', P.music), reg('media-channel', 'provider', "Author's channel", P.channel),
      reg('arbiter', 'arbiter', 'Arbiter', P.arbiter), { id: 'bank', role: 'issuer', name: 'Issuing Bank', did: BANK, url: url(P.bank) }, reg('insurer', 'insurer', 'Insurer', P.insurer), reg('gateway', 'buyer', 'Buyer (gateway)', P.gateway),
    ] }));
  }
  const aiKey = keyFile();
  console.log(`
The local Accord network is up: each participant is its own process (PIDs in .pids/local.pids, logs in accord-e2e/local-data/logs).

  accreditor       ${url(P.accreditor)}
  verifier         ${url(P.verifier)}
  indexer          ${url(P.indexer)}   (schema goods)
  shop             ${url(P.shop)}      "Example Hardware"
  delivery service ${url(P.carrier)}
  Accord network   ${url(P.chain)}    amounts and parties are hidden in the network
  issuing bank     ${url(P.bank)}    you have an account with ¤10,000 ₽ (not real money), the wallet is empty: the bank issues what is missing at the moment of payment
                   and debits the account; accounts: cd accord-issuer && bun run cli accounts --data ../accord-e2e/local-data/bank
  insurer          ${url(P.insurer)}    insures the shop's cargo: 1% of coverage, 10–1000 ₽; indemnity comes from its deposit by the arbiter's ruling
  arbiter          ${url(P.arbiter)}    accredited (stake 5000 ₽), fee by brackets: up to 1000 ₽ — 20 ₽, up to 100,000 ₽ — 200 ₽, above — 2000 ₽; cases: cd accord-arbiter && bun run cli cases --data ../accord-e2e/local-data/arbiter
  taxi registry    ${url(P.registry)}    drivers and cars; the reputation anchor goes by document and VIN
  medical station  ${url(P.medical)}    pre-shift check for 12 hours
  taxi indexer     ${url(P.taxi)}    live presence of cars
  taxi             ${url(P.car1)}  A001AA77, Lada Vesta, white — 50 ₽ + 15 ₽/km, from 100 ₽
                   ${url(P.car2)}  B002BB77, Skoda Octavia, gray — 100 ₽ + 20 ₽/km, from 150 ₽
  vehicle registry ${url(P.rentReg)}   licenses A and B, a passport for every bike and car
  rental indexer   ${url(P.rentIdx)} (schema rental)
  rental company   ${url(P.rent1)}  Phuket Wheels: Yamaha NMAX — 350 ₽/day, deposit 4000 ₽; Toyota Yaris — 1500 ₽/day, deposit 10,000 ₽
  private owner    ${url(P.rent2)}  Somchai: Honda Click — 250 ₽/day, deposit 3000 ₽
  license registry ${url(P.healthReg)}    doctors, clinics, pharmacies
  clinic indexer   ${url(P.clinicIdx)}  (schema clinic)
  clinic           ${url(P.clinic)}  general practitioner 3000 ₽, dentist 8000 ₽; no-show — 30%, free cancellation 2 h ahead
  health insurer   ${url(P.healthIns)}  you have a policy: therapy and diagnostics, no dentistry, limit 50,000 ₽, co-payment 10%
  pharmacy         ${url(P.pharmacy)}  paracetamol without a prescription; amoxicillin and metformin — by prescription, pickup
  events indexer   ${url(P.eventsIdx)} (schema events)
  cinema           ${url(P.cinema)}  "Weekend Comedy" in 3 h — 450 ₽, tickets can be given away, up to 10 per person;
                   premiere in 4 h — 1200 ₽, named tickets, 1 per person, the money goes to the cinema at once
  subscription indexer ${url(P.mediaIdx)} (schema media)
  online cinema    ${url(P.video)}  subscription 399 ₽/month; new release — 48 h rental for 299 ₽
  music            ${url(P.music)}  subscription 199 ₽/month or a track forever for 99 ₽
  author's channel ${url(P.channel)}  subscription 299 ₽/month; subscriber-only posts
  gateway          ${url(P.gateway)}

Link for the AI agent: ${url(P.gateway)}
  AI key:       ${aiKey}   (revoke: cd accord-gateway && bun run cli client list / client revoke <id> --data ../accord-e2e/local-data/gateway)
  Claude Code:  claude mcp add --transport http accord ${url(P.gateway)}/mcp --header "Authorization: Bearer ${aiKey}"
  and say:      "buy 2–3 liters of white paint with delivery"
            or  "call a taxi from home (55.760000, 37.640000) to 55.800000, 37.700000"
            or  "find a scooter nearby for 2 days"
            or  "book a general practitioner for tomorrow at 10, on insurance"
            or  "buy 4 tickets to a comedy tonight"
            or  "subscribe me to the online cinema and play 'Quiet River'"

Clinic (id — bun examples/clinic/clinic-cli.ts visits --data …):
  cd accord-node && bun examples/clinic/clinic-cli.ts serve <id> --doctor d-ivanova --summary "…" --data ../accord-e2e/local-data/clinic
                 bun examples/clinic/clinic-cli.ts rx <id> --doctor d-ivanova --inn amoxicillin --form capsules --dose "500 mg" --quantity 1 --data …
Pharmacy: bun examples/pharmacy/pharmacy-cli.ts ready <id> --data ../accord-e2e/local-data/pharmacy
Cinema, entry control — the turnstile challenges the phone over the near channel (ADR 0027); not available from the command line.
The channel's author publishes a post: cd accord-node && bun examples/media/media-cli.ts post "text" --data ../accord-e2e/local-data/media-channel

The owner at handover and return (id — bun examples/rental/owner-cli.ts rentals --data …):
  cd accord-node && bun examples/rental/owner-cli.ts act-handover <id> --data ../accord-e2e/local-data/rent2
                 bun examples/rental/owner-cli.ts act-return <id> …

A meeting (courier at the door, counter, reception, boarding, handover under an act) goes over the near channel between devices side by side
(ADR 0026); it is not available in the local network of processes. Without it the payout by deadline does not happen — the person confirms
"received" themselves (through the AI, with a confirmation on their page), or the money comes back at the deadline.

The driver marks the ride (id — in the log local-data/logs/car1.log or: bun examples/taxi/car-cli.ts rides):
  cd accord-node && bun examples/taxi/car-cli.ts arrived --data ../accord-e2e/local-data/car1 <id>
                 bun examples/taxi/car-cli.ts dropped --data ../accord-e2e/local-data/car1 <id>

Confirmations of payments and meetings are for you only, don't give this link to the AI:
  ${ownerLink(url(P.gateway), token)}
  (the link works once, for 15 minutes; a new one: cd accord-gateway && bun run cli link --data ../accord-e2e/local-data/gateway --port ${P.gateway})

Stop everything with Ctrl+C.
`);
  if (process.env.ACCORD_LOCAL_EXIT) { stopAll(); process.exit(0); }
} catch (e) {
  console.error('could not bring up the network:', (e as Error).message);
  stopAll();
  process.exit(1);
}
