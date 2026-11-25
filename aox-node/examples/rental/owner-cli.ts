// Командная строка арендодателя (профиль rental/v0): парк, акты, выдача и приём, претензия.
//   bun examples/rental/owner-cli.ts unit-add --data <папка> --registry <did>=<url> --plate "ภก 1001" --vin … --model "Honda Click 125"
//        --kind scooter --category A --per-day 25000 --deposit 300000 --at 7891000,98301000 [--currency RUB]
//   bun examples/rental/owner-cli.ts publish  --data <папка> --indexer <did> --name "…" --owner-kind company|private
//   bun examples/rental/owner-cli.ts rentals  --data <папка>
//   bun examples/rental/owner-cli.ts act-handover <id> --data <папка> [--odometer 12340 --fuel 100 --photos h1,h2]
//   bun examples/rental/owner-cli.ts hand <id> <код арендатора> --data <папка>
//   bun examples/rental/owner-cli.ts act-return <id> --data <папка> [--odometer … --fuel …]
//   bun examples/rental/owner-cli.ts take <id> <код арендатора> --data <папка>
//   bun examples/rental/owner-cli.ts damage <id> --text "…" --data <папка>
import { parseArgs } from 'node:util';
import { HttpChannel, applyForCredential, awaitCredential, selectDisclosures, generateKeyPair, hashId, type Did, type HashId } from 'aox-core';
import { Node } from '../../src/index.ts';
import { RentalOwner, loadUnits, saveUnit, publishFleet } from './owner-service.ts';
import { PROFILE, type Act } from './profile.ts';

const { values: o, positionals: [cmd, id, code] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, registry: { type: 'string' }, plate: { type: 'string' }, vin: { type: 'string' }, model: { type: 'string' }, kind: { type: 'string' },
  category: { type: 'string' }, 'per-day': { type: 'string' }, deposit: { type: 'string' }, at: { type: 'string' }, currency: { type: 'string' },
  indexer: { type: 'string' }, name: { type: 'string' }, 'owner-kind': { type: 'string' }, odometer: { type: 'string' }, fuel: { type: 'string' }, photos: { type: 'string' }, text: { type: 'string' }, 'day-ms': { type: 'string' } } });
const dir = o.data ?? 'data/rental-owner';
const node = await Node.open(dir);
const owner = new RentalOwner(node, { chains: [], arbiters: [], ...(o['day-ms'] ? { day_ms: Number(o['day-ms']) } : {}) });
for (const u of loadUnits(dir)) owner.addUnit(u);
const photos = () => (o.photos ? o.photos.split(',') : [1, 2, 3, 4].map(i => hashId({ photo: i, at: Date.now(), id })));
const chain = async () => { const c = node.config().chain; if (!c) throw new Error('узел не подключён к сети'); await node.connectChain(c); };
const show = (a: Act) => console.log(JSON.stringify(a, null, 2));
try {
  switch (cmd) {
    case 'unit-add': {
      const [rd, ru] = [o.registry!.slice(0, o.registry!.indexOf('=')) as Did, o.registry!.slice(o.registry!.indexOf('=') + 1)];
      const keys = generateKeyPair();
      const app = await applyForCredential(new HttpChannel(ru), keys, rd, { kind: 'vehicle', claims: { vin: o.vin!, country: 'TH', plate: o.plate!, model: o.model!, category: o.category!, keeper: node.did,
        inspection_until: new Date(Date.now() + 180 * 86_400_000).toISOString() } });
      const r = app.credential ? app : await awaitCredential(ru, keys, rd, app.id);
      if (!r.credential || !r.disclosures) throw new Error(`паспорт транспорта не выдан: ${r.reason ?? r.status}`);
      const [lat, lon] = o.at!.split(',').map(Number);
      const cur = o.currency ?? 'RUB';
      saveUnit(dir, { plate: o.plate!, keys, bundle: { credential: r.credential, disclosures: selectDisclosures(r.disclosures, ['vehicle', 'plate', 'model', 'category', 'inspection_until', 'keeper', 'anchor']) },
        kind: o.kind as 'scooter', category: o.category as 'A', model: o.model!, per_day: { amount: Number(o['per-day']), currency: cur }, deposit: { amount: Number(o.deposit), currency: cur }, location: { lat_e6: lat!, lon_e6: lon! } });
      console.log(`в парке: ${o.plate}, паспорт до ${r.credential.expires_at}`);
      break;
    }
    case 'publish': await publishFleet(owner, o.indexer as Did, { name: o.name ?? 'Прокат', kind: (o['owner-kind'] ?? 'company') as 'company' }); node.stopIndexers(); console.log(`опубликовано: ${owner.units.size} ед.`); break;
    case 'rentals': for (const d of node.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${d.updated_at}`); break;
    case 'act-handover': show(owner.handoverAct(id as HashId, { photos: photos(), odometer_km: Number(o.odometer ?? 10_000), fuel_pct: Number(o.fuel ?? 100) })); break;
    case 'act-return': show(owner.returnAct(id as HashId, { photos: photos(), odometer_km: Number(o.odometer ?? 10_100), fuel_pct: Number(o.fuel ?? 80) })); break;
    case 'hand': case 'take': {
      const act = owner.pending(id as HashId);
      if (!act) throw new Error('нет составленного акта — сначала act-handover / act-return');
      await chain();
      const r = cmd === 'hand' ? await owner.handOver(id as HashId, act, code ?? '') : await owner.takeBack(id as HashId, act, code ?? '');
      console.log(r.ok ? `«${cmd === 'hand' ? 'выдано' : 'принято'}» в блоке ${r.height}` : `отказ: ${r.error}`);
      process.exit(r.ok ? 0 : 1);
    }
    case 'damage': { await chain(); const r = await owner.claimDamage(id as HashId, o.text ?? 'повреждение', photos()); console.log(r.ok ? `претензия в блоке ${r.height}` : `отказ: ${r.error}`); process.exit(r.ok ? 0 : 1); }
    default: console.log('команды: unit-add | publish | rentals | act-handover | hand | act-return | take | damage'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
process.exit(0);
