// Пример: правило аптеки для позиций «по рецепту». Ядро и профиль торговли не знают, что такое рецепт: они проверяют
// документ (подписи, владельца, поля, погашение), а аптека решает, чьи подписи принимает (ADR 0014).
import type { Did, PresentedDocument } from 'accord-core';

type Presented = Extract<PresentedDocument, { ok: true }>;

/**
 * Рецепт годен, если первым подписал врач с правом назначать, а поверх — медицинская организация (клиника),
 * и оба паспорта выданы реестрами, которым аптека доверяет медицинские утверждения. Отзыв паспорта врача
 * виден сразу (подписка на журнал реестра) — по такому рецепту аптека больше не продаёт.
 */
export function rxAccept(healthRegistries: Did[]) {
  return (d: Presented): string | null => {
    const [doctor, ...rest] = d.signers;
    const clinic = rest.at(-1);
    if (!doctor || doctor.kind !== 'person' || doctor.claims.may_prescribe !== true || !healthRegistries.includes(doctor.issuer)) return 'первым должен подписать врач с правом назначать (паспорт реестра лицензий)';
    if (!clinic || clinic.kind !== 'organization' || clinic.claims.license_kind !== 'clinic' || !healthRegistries.includes(clinic.issuer)) return 'поверх врача должна подписать клиника с лицензией';
    return null;
  };
}
