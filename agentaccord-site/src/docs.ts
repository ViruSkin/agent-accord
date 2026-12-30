// The documentation of the project on the site: files of the neighbouring repositories, one source for GitHub and for the site.
// Links between the files published here lead to their pages, all the others to GitHub.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { GITHUB } from './ui';

const ROOT = join(process.cwd(), '..');
export interface DocFile { file: string; slug: string; group: string; title: string }
const FIRST = ['getting-started.md', 'vision.md', 'glossary.md', 'domains.md', 'security-review.md'];
const GROUPS: [group: string, dir: string, pick: (name: string) => string | null][] = [
  ['Start here', 'accord-project/docs', n => FIRST.includes(n) ? n.slice(0, -3) : null],
  ['Specification', 'accord-protocol/spec', n => /^\d\d-.*\.md$/.test(n) || n === 'open-questions.md' ? `spec/${n.slice(0, -3)}` : null],
  ['Sphere profiles', 'accord-protocol/spec/domains', n => existsSync(join(ROOT, 'accord-protocol/spec/domains', n, 'README.md')) ? `spheres/${n}` : null],
  ['Components', '', n => /^accord-/.test(n) && !['accord-project', 'accord-protocol', 'accord-ledger'].includes(n) && existsSync(join(ROOT, n, 'README.md')) ? `components/${n}` : null],
  ['Decisions', 'accord-project/decisions', n => /^\d{4}-.*\.md$/.test(n) ? `decisions/${n.slice(0, -3)}` : null],
];
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const plain = (s: string) => s.replace(/[`*]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();

/** Without the neighbours (the repository of the site alone) there is no documentation, and the site still builds. */
export const docs: DocFile[] = GROUPS.flatMap(([group, dir, pick]) => !existsSync(join(ROOT, dir)) ? [] : readdirSync(join(ROOT, dir)).sort((a, b) => FIRST.indexOf(a) - FIRST.indexOf(b) || (a < b ? -1 : 1)).flatMap(n => {
  const slug = pick(n);
  if (!slug) return [];
  const file = join(dir, n.endsWith('.md') ? n : `${n}/README.md`);
  return [{ file, slug, group, title: plain(/^# (.*)$/m.exec(read(file))?.[1] ?? slug) }];
}));
export const groups = GROUPS.map(([h]) => ({ h, docs: docs.filter(d => d.group === h) })).filter(g => g.docs.length);
const bySlug = new Map(docs.map(d => [d.slug, d])), byFile = new Map(docs.map(d => [d.file, d]));
export const docUrl = (slug: string) => `/docs/${slug}/`;
/** A page of a sphere: its profile, or the decision by its number. */
export function sphereUrl(ref: string): string | null {
  const d = bySlug.get(`spheres/${ref}`) ?? docs.find(x => x.slug.startsWith(`decisions/${ref}-`));
  return d ? docUrl(d.slug) : null;
}

/** Text of a page with its links set for the site. Code is left as it is. */
export function docText(d: DocFile): string {
  return read(d.file).split(/(^```[\s\S]*?^```)/m).map((part, i) => i % 2 ? part : part.replace(/\]\((?![a-z]+:|#|\/)([^)\s#]+)(#[^)\s]*)?\)/g, (_, path: string, hash = '') => {
    const to = normalize(join(dirname(d.file), path)).replace(/\/$/, ''), page = byFile.get(to) ?? byFile.get(`${to}/README.md`);
    return `](${page ? docUrl(page.slug) : `${GITHUB}/blob/main/${to}`}${hash})`;
  })).join('');
}
