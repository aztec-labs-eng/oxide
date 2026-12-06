import { defineConfig } from 'vitepress';

const REPO = 'https://github.com/aztec-labs-eng/oxide';
const SITE = 'https://oxide.aztec-labs.com';

export default defineConfig({
    title: 'Oxide',
    description: 'A token bridge between Ethereum and Aztec. An AWS Nitro enclave co-signs every transfer and withdrawal.',
    lang: 'en-GB',
    cleanUrls: true,
    srcExclude: ['README.md'],
    lastUpdated: true,
    sitemap: { hostname: SITE },
    head: [
      ['link', { rel: 'icon', type: 'image/svg+xml', href: '/logo.svg' }],
      ['meta', { name: 'theme-color', content: '#6d28d9' }],
      ['meta', { property: 'og:type', content: 'website' }],
      ['meta', { property: 'og:site_name', content: 'Oxide' }],
      ['meta', { property: 'og:title', content: 'Oxide documentation' }],
      ['meta', { property: 'og:description', content: 'A token bridge between Ethereum and Aztec. An AWS Nitro enclave co-signs every transfer and withdrawal.' }],
      ['meta', { property: 'og:url', content: SITE }],
      ['meta', { property: 'og:image', content: `${SITE}/og.png` }],
      ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ],
    themeConfig: {
      logo: '/logo.svg',
      nav: [
        { text: 'Guide', link: '/guide/introduction', activeMatch: '/guide/' },
        { text: 'Contracts', link: '/contracts/', activeMatch: '/contracts/' },
        { text: 'SDK', link: '/sdk/', activeMatch: '/sdk/' },
        { text: 'Enclave', link: '/enclave/', activeMatch: '/enclave/' },
        { text: 'Relayer', link: '/relayer/', activeMatch: '/relayer/' },
        { text: 'Portal', link: '/portal/', activeMatch: '/portal/' },
        { text: 'Reference', link: '/reference/constants', activeMatch: '/reference/' },
      ],
      sidebar: [
        {
          text: 'Guide',
          items: [
            { text: 'Introduction', link: '/guide/introduction' },
            { text: 'How it works', link: '/guide/how-it-works' },
            { text: 'Escrow and custody', link: '/guide/escrow' },
            { text: 'Trust model', link: '/guide/trust-model' },
            { text: 'Supported assets', link: '/supported-assets' },
          ],
        },
        {
          text: 'Integrate in contracts',
          items: [
            { text: 'Overview', link: '/contracts/' },
            { text: 'L1: Solidity', link: '/contracts/l1' },
            { text: 'L2: Aztec', link: '/contracts/l2' },
          ],
        },
        {
          text: 'SDK',
          items: [
            { text: 'Overview', link: '/sdk/' },
            { text: 'Connect to an enclave', link: '/sdk/signer' },
            { text: 'Deposit', link: '/sdk/deposit' },
            { text: 'Transfer', link: '/sdk/transfer' },
            { text: 'Withdraw', link: '/sdk/withdraw' },
            { text: 'Refunds after a freeze', link: '/sdk/refunds' },
            { text: 'API reference', link: '/sdk/reference' },
          ],
        },
        {
          text: 'Run an enclave',
          items: [
            { text: 'Overview', link: '/enclave/' },
            { text: 'Build and measure', link: '/enclave/build' },
            { text: 'Host and fleet', link: '/enclave/run' },
            { text: 'Register', link: '/enclave/register' },
            { text: 'Operate', link: '/enclave/operate' },
          ],
        },
        {
          text: 'Relayers',
          items: [
            { text: 'How relayers work', link: '/relayer/' },
            { text: 'Run a relayer', link: '/relayer/run' },
          ],
        },
        {
          text: 'Deploy a portal',
          items: [
            { text: 'Overview', link: '/portal/' },
            { text: 'Deploy', link: '/portal/deploy' },
            { text: 'Freeze and recovery', link: '/portal/freeze' },
          ],
        },
        {
          text: 'Reference',
          items: [
            { text: 'Constants', link: '/reference/constants' },
            { text: 'Glossary', link: '/reference/glossary' },
          ],
        },
      ],
      socialLinks: [{ icon: 'github', link: REPO }],
      editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
      search: { provider: 'local' },
      outline: { level: [2, 3] },
      footer: { copyright: 'Copyright © Aztec Labs' },
    },
});
