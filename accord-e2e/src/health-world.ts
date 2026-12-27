// Мир «аптека и медкарта» (ADR 0014): мир торговли + реестр медицинских лицензий, клиника, которая выдаёт
// пациентам документы (рецепт, аллергия), врачи со своими ключами и аптека — магазин с позициями «по рецепту».
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, applyForCredential, awaitCredential, selectDisclosures, type Did, type Json, type SchemaBody } from '../../accord-core/src/index.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { healthRegistryPolicy } from '../../accord-verifier/examples/health-registry/policy.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Clinic, type Doctor } from '../../accord-node/examples/clinic/clinic-service.ts';
import { ClinicDesk, type ClinicFile } from '../../accord-node/examples/clinic/visit-service.ts';
import { HealthInsurer } from '../../accord-insurer/examples/health/health-insurer.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { pharmacyBehavior } from '../../accord-node/examples/pharmacy/pharmacy-service.ts';
import { publishCatalog, type ShopFile } from '../../accord-node/examples/shop/publish-catalog.ts';
import type { PlanPolicy } from '../../accord-node/examples/commerce.ts';
import { startWorld, REPO, CUR, type World, type Org } from './world.ts';

type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

export interface HealthWorld extends World {
  registry: Verifier; registryUrl: string;
  clinic: Clinic; clinicUrl: string;
  /** Врач: свой ключ и паспорт реестра лицензий (право назначать). */
  doctor(name: string): Promise<Doctor & { credentialId: string }>;
  pharmacy: Org; pharmacyData: ShopFile;
  /** Картина доверия аптеки: изменения (отзыв лицензии врача) — событием. */
  pharmacyFeed: TrustFeed;
  /** Приёмы в клинике (clinic/v0): ресепшен, расписание, правила; минута в мире — minute_ms. */
  desk: ClinicDesk; clinicData: ClinicFile; minute_ms: number;
  clinicIndexer: { ix: Indexer; url: string };
  healthInsurerOrg: Org; healthInsurer: HealthInsurer;
}

export async function startHealthWorld(o: { dir: string; policy: PlanPolicy; minute_ms?: number }): Promise<HealthWorld> {
  const minute_ms = o.minute_ms ?? 200;
  const w = await startWorld({ dir: o.dir, policy: o.policy, buyerFunds: 3_000_000 });
  const extraStops: Stoppable[] = [];
  const d = (n: string) => join(o.dir, n);

  // реестр медицинских лицензий — аккредитован тем же аккредитором («государством»)
  const registry = await Verifier.init(d('health-registry'), healthRegistryPolicy());
  const rs = verServe(registry, 0); extraStops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(w.accreditorUrl), w.accreditor.did, w.accreditorUrl, { name: 'Реестр медицинских лицензий', kinds: ['person', 'organization'], url: url(rs), contact: 'licenses@health.example' });
  const accDecided = registry.awaitAccreditation();
  await w.accreditor.approve(w.accreditor.applications().find(a => a.verifier === registry.did)!.id);
  await accDecided;
  // в самой сети верификатор мира аккредитован: паспорт аптеки даёт ей лимит организации для погашений
  await w.accreditChain(w.verifier.did, ['verifier']);

  // клиника: паспорт организации из реестра, выдаёт документы по своей схеме медкарты
  const schema = JSON.parse(readFileSync(join(REPO('accord-node'), 'examples/clinic/card-schema.json'), 'utf8')) as SchemaBody;
  const cn = await Node.init(d('clinic'));
  const clinic = new Clinic(cn, schema);
  const clinicData = JSON.parse(readFileSync(join(REPO('accord-node'), 'examples/clinic/clinic.json'), 'utf8')) as ClinicFile;
  clinicData.rules.confirm_hours = 0.02;                      // в мире минута короткая; подтверждение — доли секунды
  const insurers: Did[] = [];
  const desk = new ClinicDesk(clinic, clinicData, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, insurers, minute_ms });
  const cs = nodeServe(cn, 0, '127.0.0.1', { behavior: desk.behavior(), extra: clinic.handlers() }); extraStops.push(cs);
  cn.setConfig({ public_url: url(cs) });
  await cn.applyCredential(registry.did, url(rs), clinicData.organization_claims);
  await cn.awaitCredential();
  await cn.connectChain(w.chain);
  // индексатор клиник: карточка и услуги; свободное время — у самой клиники
  const clinicSchema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/clinic-indexer/schema.json'), 'utf8')) as Json;
  const cix = await Indexer.init(d('clinic-indexer'), [clinicSchema as never], { accreditors: { [w.accreditor.did]: w.accreditorUrl }, required_claims: ['organization', 'legal_name'], chains: w.trustedChains });
  const cis = await ixServe(cix, 0); extraStops.push(cis);
  await cn.fetchSchemas(cix.did, url(cis));
  await desk.publish(cix.did);
  await cn.register(cix.did, clinicData.disclose);
  await w.agent.addIndexer(cix.did, url(cis));

  // аптека: магазин; паспорт организации — у нотариуса мира; рецепты — по паспортам реестра лицензий
  const pharmacyData = JSON.parse(readFileSync(join(REPO('accord-node'), 'examples/pharmacy/pharmacy.json'), 'utf8')) as ShopFile;
  const pharmacyFeed = new TrustFeed(generateKeyPair(), { [w.accreditor.did]: w.accreditorUrl }, { verifiers: true });
  await pharmacyFeed.start();
  const pharmacy = await w.org('pharmacy', pharmacyData.organization_claims, n => ({ behavior: pharmacyBehavior(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, policy: o.policy, feed: pharmacyFeed, healthRegistries: [registry.did] }) }));
  const ix = w.indexers[0]!;
  await pharmacy.node.fetchSchemas(ix.ix.did, ix.url);
  await publishCatalog(pharmacy.node, ix.ix.did, 'goods', pharmacyData);
  await pharmacy.node.register(ix.ix.did, pharmacyData.disclose);
  const bound = await pharmacy.node.bindPassport();
  if (!bound.ok) throw new Error(`паспорт аптеки не привязан в сети: ${bound.error}`);
  await w.mint(pharmacy.node.payTo(), 1_000_000);
  await pharmacy.node.party!.wallet.waitBalance(CUR, 1_000_000);

  // медицинская страховая: полисы, гарантии на приём; паспорт организации — у нотариуса мира
  let healthInsurer!: HealthInsurer;
  const insurer = await w.org('health-insurer', { legal_name: 'АО «Страховая-Пример»', registration_number: '0000000000002', address: 'г. Пример' }, n => {
    healthInsurer = new HealthInsurer(n, { view: pharmacyFeed.view, clinics: [cn.did], chains: [w.chain.did] });
    return { behavior: healthInsurer.behavior(), extra: healthInsurer.handlers() };
  });
  insurers.push(insurer.node.did);
  for (const [p, sum] of [[cn, 1_000_000], [insurer.node, 2_000_000]] as const) await w.mint(p.payTo(), sum);
  await Promise.all([cn.party!.wallet.waitBalance(CUR, 1_000_000), insurer.node.party!.wallet.waitBalance(CUR, 2_000_000)]);

  const stop = w.stop;
  return Object.assign(w, {
    registry, registryUrl: url(rs), clinic, clinicUrl: url(cs), pharmacy, pharmacyData, pharmacyFeed,
    desk, clinicData, minute_ms, clinicIndexer: { ix: cix, url: url(cis) }, healthInsurerOrg: insurer, healthInsurer,
    async doctor(name: string) {
      const keys = generateKeyPair();
      const a = await applyForCredential(new HttpChannel(url(rs)), keys, registry.did, { kind: 'person', claims: { full_name: name, license_number: `ЛВ-${name.length}`, specialty: 'терапевт' } as Record<string, Json> });
      const done = a.credential ? a : await awaitCredential(url(rs), keys, registry.did, a.id);
      if (!done.credential || !done.disclosures) throw new Error(`лицензия не выдана: ${done.reason ?? done.status}`);
      return { keys, credentialId: done.credential.id, passport: { credential: done.credential, disclosures: selectDisclosures(done.disclosures, ['full_name', 'specialty', 'may_prescribe']) } };
    },
    stop: () => { pharmacyFeed.stop(); for (const s of extraStops) s.stop(true); cn.party?.close(); stop(); },
  }) as HealthWorld;
}
