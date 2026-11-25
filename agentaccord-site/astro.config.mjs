// Сайт Agent Accord Project: английский — основной, русский — /ru/.
import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://agentaccord.org',
  i18n: { locales: ['en', 'ru'], defaultLocale: 'en', routing: { prefixDefaultLocale: false } },
});
