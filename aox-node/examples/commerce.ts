// Общее для примеров сферы «торговля» (профиль commerce/v0). Не часть фреймворка.
import type { Json } from 'aox-core';

export const PROFILE = 'commerce/v0';
export interface Money { amount: number; currency: string }
export const money = (amount: number, currency: string): Money => ({ amount, currency });
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export type Body = Record<string, Json>;
