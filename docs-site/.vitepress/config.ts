import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type DefaultTheme } from 'vitepress';
import { APP, REPO, SITE } from './links';
import { expandTables } from './tables';

const BASE = '/BagProtocolv2/docs/';

const sidebar: DefaultTheme.SidebarItem[] = [
  {
    text: 'Get started',
    items: [
      { text: 'What is BAG', link: '/start/what-is-bag' },
      { text: 'Quick start', link: '/start/quick-start' },
      { text: 'Wallets and networks', link: '/start/wallets-and-networks' },
      { text: 'What works where', link: '/start/feature-status' },
    ],
  },
  {
    text: 'Products',
    items: [
      { text: 'Baskets', link: '/products/baskets' },
      { text: 'Create and earn', link: '/products/create' },
      { text: 'Swap', link: '/products/swap' },
      { text: 'Move money', link: '/products/move-money' },
      { text: 'Combine steps', link: '/products/combine-steps' },
      { text: 'Octopus', link: '/products/octopus' },
      { text: 'Automatic buying', link: '/products/automatic-buying' },
      { text: 'Rebalancing', link: '/products/rebalancing' },
      { text: 'Lending', link: '/products/lending' },
      { text: 'Portfolio', link: '/products/portfolio' },
      { text: 'Quantum wallet trial', link: '/products/quantum-wallet' },
    ],
  },
  {
    text: 'Developers',
    items: [
      { text: 'Overview', link: '/developers/' },
      { text: 'bag.json format', link: '/developers/bag-json' },
      { text: 'SDK', link: '/developers/sdk' },
      { text: 'Stellar SDK', link: '/developers/stellar-sdk' },
      { text: 'Partner API', link: '/developers/partner-api' },
      { text: 'API errors and limits', link: '/developers/api-errors' },
      { text: 'MCP server for AI tools', link: '/developers/mcp' },
      { text: 'Run it yourself', link: '/developers/run-locally' },
      { text: 'Changelog', link: '/developers/changelog' },
    ],
  },
  {
    text: 'Infrastructure',
    items: [
      { text: 'Architecture', link: '/infrastructure/architecture' },
      { text: 'Swap routing', link: '/infrastructure/routing' },
      { text: 'Bridges', link: '/infrastructure/bridges' },
      { text: 'Contract addresses', link: '/infrastructure/contracts' },
      { text: 'Security', link: '/infrastructure/security' },
      { text: 'Who can do what', link: '/infrastructure/permissions' },
    ],
  },
  {
    text: 'Help',
    items: [
      { text: 'FAQ', link: '/help/faq' },
      { text: 'Troubleshooting', link: '/help/troubleshooting' },
      { text: 'Glossary', link: '/help/glossary' },
      { text: 'Risks', link: '/help/risks' },
    ],
  },
];

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export default defineConfig({
  base: BASE,
  lang: 'en-US',
  title: 'BAG Docs',
  description: 'How BAG works: baskets, swaps, transfers between networks, automatic buying and lending on four test networks.',
  cleanUrls: false,
  appearance: 'force-dark',
  lastUpdated: true,
  // The root's PostCSS config is the app's, not this site's.
  vite: { css: { postcss: {} } },
  srcExclude: ['README.md'],
  sitemap: { hostname: SITE },
  head: [
    ['link', { rel: 'icon', type: 'image/png', href: `${BASE}logo.png` }],
    ['meta', { name: 'theme-color', content: '#000000' }],
  ],
  markdown: {
    theme: 'vesper',
    config(md) {
      md.core.ruler.before('normalize', 'bag-tables', (state) => {
        state.src = expandTables(state.src);
      });
      // ```flow: one box per line, "Title | what happens".
      const fence = md.renderer.rules.fence!;
      md.renderer.rules.fence = (tokens, i, options, env, self) => {
        if (tokens[i].info.trim() !== 'flow') return fence(tokens, i, options, env, self);
        const steps = tokens[i].content.trim().split('\n').map((line) => line.split('|').map((part) => escape(part.trim())));
        return `<ol class="flow">${steps.map(([title, body]) => `<li><strong>${title}</strong>${body ? `<span>${body}</span>` : ''}</li>`).join('')}</ol>\n`;
      };
    },
  },
  themeConfig: {
    logo: { src: '/logo.png', alt: '' },
    siteTitle: 'BAG Docs',
    nav: [
      { text: 'Guides', link: '/start/what-is-bag', activeMatch: '^/(start|products)/' },
      { text: 'Developers', link: '/developers/', activeMatch: '^/developers/(?!changelog)' },
      { text: 'Infrastructure', link: '/infrastructure/architecture', activeMatch: '^/infrastructure/' },
      { text: 'Changelog', link: '/developers/changelog' },
      ...(APP ? [{ text: 'Open app', link: APP }] : []),
    ],
    sidebar,
    outline: [2, 3],
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: REPO }],
    editLink: { pattern: `${REPO}/edit/main/docs-site/:path`, text: 'Suggest a change to this page' },
    footer: { message: 'Test networks only. Tokens here have no value. The contracts have not been audited.' },
  },
  // All pages in one file, for AI assistants (llmstxt.org).
  buildEnd({ srcDir, outDir }) {
    const intro = '# BAG Docs\n\n> BAG puts onchain money to work from one app: baskets, swaps, transfers between networks, automatic buying and lending. It runs on four test networks only, and its contracts have not been audited.\n';
    const list: string[] = [intro];
    const full: string[] = [intro];
    for (const group of sidebar) {
      list.push(`\n## ${group.text}\n`);
      for (const { text, link } of group.items!) {
        const path = link!.endsWith('/') ? `${link}index` : link!;
        const url = SITE + path.slice(1).replace(/index$/, '') + (path.endsWith('index') ? '' : '.html');
        const source = readFileSync(join(srcDir, `${path}.md`), 'utf8');
        const description = /^description: (.+)$/m.exec(source)?.[1];
        list.push(`- [${text}](${url})${description ? `: ${description}` : ''}`);
        full.push(`\n---\n\nSource: ${url}\n\n${expandTables(source.replace(/^---\n[\s\S]*?\n---\n/, '')).trim()}\n`);
      }
    }
    list.push(`\n## Everything in one file\n\n- [llms-full.txt](${SITE}llms-full.txt)`);
    writeFileSync(join(outDir, 'llms.txt'), `${list.join('\n')}\n`);
    writeFileSync(join(outDir, 'llms-full.txt'), full.join('\n'));
  },
});
