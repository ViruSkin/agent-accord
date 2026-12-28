// Agent Accord Project website. Styles: Tailwind CSS 4 (Vite plugin).
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// The site used to have a Russian version under /ru/: old links lead to the same English page.
const old = Object.fromEntries(['', 'capabilities', 'examples', 'roadmap', 'whitepaper'].map(p => [p ? `/ru/${p}` : '/ru', `/${p}`]));

export default defineConfig({
  site: 'https://agentaccord.org',
  redirects: old,
  vite: { plugins: [tailwindcss()] },
});
