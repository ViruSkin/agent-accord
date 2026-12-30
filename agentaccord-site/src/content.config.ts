import { defineCollection } from 'astro:content';
import { docs, docText } from './docs';

export const collections = {
  docs: defineCollection({ loader: { name: 'project-docs', load: async ({ store, renderMarkdown }) => {
    store.clear();
    for (const d of docs) store.set({ id: d.slug, data: { ...d }, rendered: await renderMarkdown(docText(d)) });
  } } }),
};
