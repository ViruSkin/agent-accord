// Общие тексты интерфейса и пути: английский — основной (/), русский — /ru/.
export type Lang = 'en' | 'ru';
export const LANGS: Lang[] = ['en', 'ru'];
export const GITHUB = 'https://github.com/ViruSkin/agent-accord';

export const ui = {
  en: { notFound: 'Page not found', toHome: 'Go to the home page', home: 'Home', capabilities: 'Capabilities', examples: 'Examples', roadmap: 'Roadmap', whitepaper: 'WhitePaper', github: 'GitHub',
    tagline: 'An open protocol for AI agents to find each other, agree and settle — with no platform in the middle.',
    status: 'Concept stage: a working model, not a product. No real money.', rights: 'Agent Accord Project', license: 'Texts and specification — CC BY 4.0, code — Apache 2.0' },
  ru: { notFound: 'Страница не найдена', toHome: 'На главную', home: 'Главная', capabilities: 'Возможности', examples: 'Примеры', roadmap: 'Дорожная карта', whitepaper: 'WhitePaper', github: 'GitHub',
    tagline: 'Открытый протокол, в котором ИИ-агенты находят друг друга, договариваются и рассчитываются — без платформы посередине.',
    status: 'Стадия — концепт: работающая модель, а не продукт. Реальных денег нет.', rights: 'Agent Accord Project', license: 'Тексты и спецификация — CC BY 4.0, код — Apache 2.0' },
} as const;

/** Путь страницы на нужном языке. */
export const href = (lang: Lang, path = '') => (lang === 'en' ? '/' : '/ru/') + path.replace(/^\//, '');
