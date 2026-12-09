# `docs`: public docs site

VitePress site for oxide.aztec-labs.com. Content is Markdown under this folder. Navigation is in `.vitepress/config.mts`.

```bash
corepack enable
yarn install
yarn dev       # http://localhost:5173
yarn build     # static output in .vitepress/dist
yarn preview   # serves .vitepress/dist on http://localhost:4174
```

This folder is its own Yarn project with its own lockfile. It is not a workspace of the root project or of `yarn-project/`.

Restart `yarn preview` after a rebuild. It does not pick up a replaced `dist`.

The pages describe the protocol for integrators and operators. The specification stays in `engineering-design-docs/`. When a change alters a public interface (contract calls, SDK flows, enclave operation, deploy steps), update the matching page here too. The relayer and stealth deposit pages describe zk.money periphery. Check them against the zk.money repository.

## Hosting

`yarn build` writes a static site to `.vitepress/dist`: one HTML file for each page, hashed assets under `assets/`, `404.html`, `sitemap.xml` and `og.png`. The sitemap and Open Graph URLs use `https://oxide.aztec-labs.com` (`SITE` in `config.mts`).

`cleanUrls` is on, so pages link to `/guide/escrow` and the file is `guide/escrow.html`. The host must resolve `/foo` to `foo.html` and `/foo/` to `foo/index.html`, and serve `404.html` with status 404 for other paths.

`.github/workflows/docs.yml` builds the site on pull requests that change the docs or the workflow. On pushes to `main` with those changes, it syncs the build to the S3 bucket and invalidates the CloudFront cache. The IaC repository defines the [hosting stack](https://github.com/aztec-labs-eng/iac/pull/96) and the [deployment role](https://github.com/aztec-labs-eng/iac/pull/97).

Set the repository variables before the first deployment. Set `DOCS_ROLE_ARN` to the IaC deployment role ARN. Set `DOCS_DISTRIBUTION_ID` to the hosting stack's `cloudfront_distribution_id` output.

`editLink` and the GitHub links point at `github.com/aztec-labs-eng/oxide` on `main`. They work for readers only when that repository is public.
