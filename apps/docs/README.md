# `apps/docs`: public docs site

VitePress site for oxide.aztec-labs.com. Content is Markdown under this folder; navigation lives in `.vitepress/config.mts`.

```bash
yarn install
yarn dev       # http://localhost:5173
yarn build     # static output in .vitepress/dist
yarn preview   # serves .vitepress/dist on http://localhost:4174
```

Restart `yarn preview` after a rebuild. It does not pick up a replaced `dist` cleanly.

Pages describe the protocol for integrators and operators. The protocol spec stays in `engineering-design-docs/`. When a change alters a public interface (contract calls, SDK flows, enclave or relayer operation, deploy steps), update the matching page here too.

## Hosting

`yarn build` writes a plain static site to `.vitepress/dist`: HTML per page, hashed assets under `assets/`, `404.html`, `sitemap.xml` and `og.png`. No server runtime is needed. The sitemap and Open Graph URLs assume `https://oxide.aztec-labs.com` (`SITE` in `config.mts`).

`cleanUrls` is on, so pages link to `/guide/escrow` while the file is `guide/escrow.html`. The host must resolve `/foo` to `foo.html` and `/foo/` to `foo/index.html`, and serve `404.html` with status 404 for anything else. Netlify, Vercel and Cloudflare Pages do this by default.

To serve it from the repo's `infra/modules/static-site` (private S3 + CloudFront):

- Set `spa_fallback = false`. The SPA fallback would answer every missing path with `index.html` and a 200.
- Set `aliases = ["oxide.aztec-labs.com"]` and `acm_certificate_arn` to a us-east-1 ACM certificate for that name, then point a DNS record (CNAME or Route 53 alias) at the distribution.
- Add a CloudFront viewer-request function that rewrites `/foo` to `/foo.html` and `/foo/` to `/foo/index.html`. S3 behind OAC does neither, and the module has no input for it yet.
- Optionally map 403/404 to `/404.html` with a 404 status. The module's error mapping only targets `default_root_object` today.
- Sync `.vitepress/dist` to the bucket. Cache `assets/*` long-lived (the names are content-hashed) and HTML briefly, or invalidate after each deploy.

`editLink` and the GitHub nav link point at `github.com/aztec-labs-eng/oxide` on `main`. They only work for readers once that repo is public.
