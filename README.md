# boosted-ape

A static blog built with [Astro](https://astro.build) and one [Solid](https://www.solidjs.com) island for the interactive terminal on the homepage.

Published at <https://boosted-ape.github.io/cv/>.

## Layout

| Path | Contents |
|---|---|
| `src/content/posts/` | Articles (Markdown) |
| `src/pages/` | Routes: home, archive, tags, about, RSS, 404 |
| `src/components/Terminal.tsx` | Solid island: boot animation and commands |
| `src/styles/global.css` | Design tokens and all styling |
| `astro.config.mjs` | Site URL, base path `/cv`, integrations |

## Write

```sh
npm install
npm run dev        # http://localhost:4321/cv/
```

Add a post as `src/content/posts/<slug>.md`:

```md
---
title: A title
date: 2026-11-15
summary: One or two sentences for the archive and RSS.
tags: [compilers, llvm]
---

Body starts here.
```

The schema in `src/content.config.ts` validates the frontmatter. Set `draft: true` to keep a post out of the build.

## Build

```sh
npm run build      # static output in dist/
npm run preview
```

## Deploy

`.github/workflows/deploy.yml` builds on every push to `master` and publishes `dist/` with GitHub Pages. In the repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions**. The previous Hugo output is no longer committed to the branch.

The site is served from the `/cv/` subpath. If the repository or Pages URL changes, update `site` and `base` in `astro.config.mjs`, the sitemap URL in `public/robots.txt`, and `site.url` in `src/lib/site.ts`.
