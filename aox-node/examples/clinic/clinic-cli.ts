// Командная строка клиники (clinic/v0, ADR 0015): врачи, каталог, ресепшен, приём, рецепт, отмена.
//   bun examples/clinic/clinic-cli.ts doctor-add --data <папка> --registry <did>=<url> --id d-ivanova [--file clinic.json]
//   bun examples/clinic/clinic-cli.ts publish    --data <папка> --indexer <did>
//   bun examples/clinic/clinic-cli.ts visits     --data <папка>
//   bun examples/clinic/clinic-cli.ts checkin <id> <код пациента> --data <папка>
//   bun examples/clinic/clinic-cli.ts serve   <id> --doctor d-ivanova --summary "…" [--diagnosis "…"] --data <папка>
//   bun examples/clinic/clinic-cli.ts rx      <id> --doctor d-ivanova --inn amoxicillin --form capsules --dose "500 mg" --quantity 1 [--fills 1 --interval-days 0] --data <папка>
//   bun examples/clinic/clinic-cli.ts cancel  <id> --reason "…" --data <папка>
import { parseArgs } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, applyForCredential, awaitCredential, selectDisclosures, generateKeyPair, toHex, type Did, type HashId, type Json } from 'aox-core';
import { Node } from '../../src/index.ts';
import { Clinic } from './clinic-service.ts';
import { ClinicDesk, loadDoctor, type ClinicFile } from './visit-service.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, id, code] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, registry: { type: 'string' }, id: { type: 'string' }, file: { type: 'string' }, indexer: { type: 'string' }, doctor: { type: 'string' },
  summary: { type: 'string' }, diagnosis: { type: 'string' }, inn: { type: 'string' }, form: { type: 'string' }, dose: { type: 'string' }, quantity: { type: 'string' },
  fills: { type: 'string' }, 'interval-days': { type: 'string' }, reason: { type: 'string' } } });
const dir = o.data ?? 'data/clinic';
const node = await Node.open(dir);
const data = JSON.parse(readFileSync(o.file ?? new URL('./clinic.json', import.meta.url).pathname, 'utf8')) as ClinicFile;
const clinic = new Clinic(node, JSON.parse(readFileSync(new URL('./card-schema.json', import.meta.url).pathname, 'utf8')));
const desk = new ClinicDesk(clinic, data, { chains: [], arbiters: [], insurers: [] });
const chain = async () => { const c = node.config().chain; if (!c) throw new Error('узел не подключён к сети'); await node.connectChain(c); };
const patientOf = (x: string) => node.deals().deal(x as HashId)?.agreement.offer.roles.patient ?? (() => { throw new Error('нет такой записи'); })();
try {
  switch (cmd) {
    case 'doctor-add': {
      const doc = data.doctors.find(d => d.id === o.id);
      if (!doc || !o.registry?.includes('=')) throw new Error('--id <врач из clinic.json> --registry <did>=<url>');
      const [rd, ru] = [o.registry.slice(0, o.registry.indexOf('=')) as Did, o.registry.slice(o.registry.indexOf('=') + 1)];
      const keys = generateKeyPair();
      const app = await applyForCredential(new HttpChannel(ru), keys, rd, { kind: 'person', claims: { full_name: doc.name, license_number: `ЛВ-${doc.id}`, specialty: doc.specialty } as Record<string, Json> });
      const r = app.credential ? app : await awaitCredential(ru, keys, rd, app.id);
      if (!r.credential || !r.disclosures) throw new Error(`лицензия не выдана: ${r.reason ?? r.status}`);
      mkdirSync(join(dir, 'doctors'), { recursive: true });
      writeFileSync(join(dir, 'doctors', `${doc.id}.json`), JSON.stringify({ seed_hex: toHex(keys.secretKey), passport: { credential: r.credential, disclosures: selectDisclosures(r.disclosures, ['full_name', 'specialty', 'may_prescribe']) } }), { mode: 0o600 });
      console.log(`врач ${doc.name}: лицензия до ${r.credential.expires_at}`);
      break;
    }
    case 'publish': await desk.publish(o.indexer as Did); node.stopIndexers(); console.log(`опубликовано: карточка и ${data.services.length} услуг`); break;
    case 'visits': for (const d of node.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${String((d.agreement.offer.terms as { at?: string }).at)}  ${d.updated_at}`); break;
    case 'checkin': { await chain(); const r = await desk.checkIn(id as HashId, code ?? ''); console.log(r.ok ? `«пришёл» в блоке ${r.height}` : `отказ: ${r.error}`); process.exit(r.ok ? 0 : 1); }
    case 'serve': {
      await chain();
      const r = await desk.serve(id as HashId, { doctor: loadDoctor(dir, o.doctor ?? 'd-ivanova'), summary: o.summary ?? 'приём', ...(o.diagnosis ? { diagnosis: o.diagnosis } : {}) });
      console.log(r.ok ? `«принят» в блоке ${r.height}; запись о приёме — в медкарте пациента` : `отказ: ${r.error}`);
      process.exit(r.ok ? 0 : 1);
    }
    case 'rx': {
      const fills = Number(o.fills ?? 1), days = Number(o['interval-days'] ?? 0);
      const h = clinic.issue({ doctor: loadDoctor(dir, o.doctor ?? 'd-ivanova'), holder: patientOf(id!), type: 'health.rx', ttlMs: 30 * 86_400_000, uses: { count: fills, interval_ms: days * 86_400_000 },
        fields: { inn: o.inn!, form: o.form!, dose: o.dose!, quantity: Number(o.quantity ?? 1), ...(o.diagnosis ? { diagnosis: o.diagnosis } : {}) } });
      console.log(`рецепт выписан: ${o.inn} ${o.dose}, выдач ${fills}; пациент заберёт его сам (документ ${h.document.id})`);
      break;
    }
    case 'cancel': { await chain(); const r = await desk.cancel(id as HashId, o.reason ?? 'клиника отменила'); console.log(r.ok ? 'отменено' : `отказ: ${r.error}`); process.exit(r.ok ? 0 : 1); }
    default: console.log('команды: doctor-add | publish | visits | checkin | serve | rx | cancel'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
process.exit(0);
