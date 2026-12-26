// Карта сайта для поисковиков: страницы на обоих языках.
import type { APIRoute } from 'astro';
import { LANGS, href } from '../i18n';

const PAGES = ['', 'capabilities/', 'examples/', 'roadmap/', 'whitepaper/'];
export const GET: APIRoute = ({ site }) => new Response(
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
    LANGS.flatMap(l => PAGES.map(p => `  <url><loc>${new URL(href(l, p), site).href}</loc></url>`)).join('\n')}\n</urlset>\n`,
  { headers: { 'content-type': 'application/xml' } });
