// Сайт Agent Accord Project: английский — основной, русский — /ru/. Стили — Tailwind CSS 4 (плагин Vite).
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  site: 'https://agentaccord.org',
  i18n: { locales: ['en', 'ru'], defaultLocale: 'en', routing: { prefixDefaultLocale: false } },
  vite: { plugins: [tailwindcss()] },
});
