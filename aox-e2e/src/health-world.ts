// Мир «аптека и медкарта» (ADR 0014): мир торговли + реестр медицинских лицензий, клиника, которая выдаёт
// пациентам документы (рецепт, аллергия), врачи со своими ключами и аптека — магазин с позициями «по рецепту».
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, TrustFeed, generateKeyPair, applyForCredential, awaitCredential, selectDisclosures, type Did, type Json, type SchemaBody } from '../../aox-core/src/index.ts';
import { Verifier } from '../../aox-verifier/src/verifier.ts';
import { startServer as verServe } from '../../aox-verifier/src/server.ts';
import { healthRegistryPolicy } from '../../aox-verifier/examples/health-registry/policy.ts';
import { Node, startServer as nodeServe } from '../../aox-node/src/index.ts';
import { Clinic, type Doctor } from '../../aox-node/examples/clinic/clinic-service.ts';
import { pharmacyBehavior } from '../../aox-node/examples/pharmacy/pharmacy-service.ts';
import { publishCatalog, type ShopFile } from '../../aox-node/examples/shop/publish-catalog.ts';
import type { PlanPolicy } from '../../aox-node/examples/commerce.ts';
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
}

export async function startHealthWorld(o: { dir: string; policy: PlanPolicy }): Promise<HealthWorld> {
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
  const schema = JSON.parse(readFileSync(join(REPO('aox-node'), 'examples/clinic/card-schema.json'), 'utf8')) as SchemaBody;
  const cn = await Node.init(d('clinic'));
  const clinic = new Clinic(cn, schema);
  const cs = nodeServe(cn, 0, '127.0.0.1', { extra: clinic.handlers() }); extraStops.push(cs);
  cn.setConfig({ public_url: url(cs) });
  await cn.applyCredential(registry.did, url(rs), { legal_name: 'ГБУЗ «Клиника-Пример»', license_number: 'ЛО-00-0001', license_kind: 'clinic' });
  await cn.awaitCredential();

  // аптека: магазин; паспорт организации — у нотариуса мира; рецепты — по паспортам реестра лицензий
  const pharmacyData = JSON.parse(readFileSync(join(REPO('aox-node'), 'examples/pharmacy/pharmacy.json'), 'utf8')) as ShopFile;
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

  const stop = w.stop;
  return Object.assign(w, {
    registry, registryUrl: url(rs), clinic, clinicUrl: url(cs), pharmacy, pharmacyData, pharmacyFeed,
    async doctor(name: string) {
      const keys = generateKeyPair();
      const a = await applyForCredential(new HttpChannel(url(rs)), keys, registry.did, { kind: 'person', claims: { full_name: name, license_number: `ЛВ-${name.length}`, specialty: 'терапевт' } as Record<string, Json> });
      const done = a.credential ? a : await awaitCredential(url(rs), keys, registry.did, a.id);
      if (!done.credential || !done.disclosures) throw new Error(`лицензия не выдана: ${done.reason ?? done.status}`);
      return { keys, credentialId: done.credential.id, passport: { credential: done.credential, disclosures: selectDisclosures(done.disclosures, ['full_name', 'specialty', 'may_prescribe']) } };
    },
    stop: () => { pharmacyFeed.stop(); for (const s of extraStops) s.stop(true); stop(); },
  }) as HealthWorld;
}
