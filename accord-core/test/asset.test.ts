import { expect, test } from 'bun:test';
import { isIsin, isAssetCode, issuerRoleOf } from '../src/index.ts';

test('код актива: валюта ISO 4217 или ISIN с верной контрольной цифрой (ADR 0091)', () => {
  expect(isIsin('US0378331005')).toBe(true);
  expect(isIsin('US0378331004')).toBe(false);
  expect(isIsin('THB')).toBe(false);
  expect(isAssetCode('THB')).toBe(true);
  expect(isAssetCode('US0378331005')).toBe(true);
  expect(isAssetCode('thb')).toBe(false);
  expect(issuerRoleOf('THB')).toBe('issuer');
  expect(issuerRoleOf('US0378331005')).toBe('depository');
});
