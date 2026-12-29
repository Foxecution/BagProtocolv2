# BAG docs site

The public documentation, built with VitePress. `docs/` at the root holds the design notes for people working on the code;
this folder is what users and integrators read.

```bash
cd docs-site
npm ci
npm run dev      # http://localhost:5173/BagProtocolv2/docs/
npm run build    # .vitepress/dist, plus llms.txt and llms-full.txt; a dead link fails the build
```

- **Tables that come from code.** A line such as `<!-- table: contracts -->` is replaced when the site is built
  (`.vitepress/tables.ts`), from the same files the app uses: `lib/config/deployments.ts`,
  `lib/landing/feature-status.ts`, `stellar/app/public/deployment.json` and others. Change the address or status there, not here.
- **Diagrams.** A `flow` code block draws one box per line, written `Title | what happens`.
- **What to write.** Only what works on the test networks, and say so when something was not tried. Plain English,
  one feature per page.
- **Publishing.** The workflow *Publish GitHub Pages* (`.github/workflows/stellar-pages.yml`), run by hand. GitHub Pages
  holds one site, so it publishes the docs and the Stellar app together. The docs come from `main`, the Stellar app from
  the commit given as `stellar_ref`, so publishing the docs does not change the app.
