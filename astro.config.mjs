// @ts-check

import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';

import vue from '@astrojs/vue';
import tailwindcss from '@tailwindcss/vite';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
import rehypeKatex from 'rehype-katex';
import rehypeSlug from 'rehype-slug';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import mermaid from 'astro-mermaid';
import rehypeTableWrapper from './src/lib/rehype-table-wrapper.mjs';
import remarkCjkStrong from './src/lib/remark-cjk-strong.mjs';

// https://astro.build/config
export default defineConfig({
  site: 'https://junsen.online',
  integrations: [
    mdx({
      remarkPlugins: [remarkMath, remarkGfm, remarkCjkStrong],
      rehypePlugins: [
        rehypeKatex,
        rehypeSlug,
        [
          rehypeAutolinkHeadings,
          {
            behavior: 'wrap',
            properties: {
              className: ['anchor-link'],
            },
          },
        ],
        rehypeTableWrapper,
      ],
    }),
    sitemap(),
    vue(),
    mermaid({
      theme: 'default',
      autoTheme: true,
      mermaidConfig: {
        securityLevel: 'loose',
      },
    }),
  ],

  vite: {
    plugins: [tailwindcss()],
    server: {
      proxy: {
        '/api/twikoo': {
          target: 'https://junsen.online',
          changeOrigin: true,
        },
        '/api/stats': {
          target: 'https://junsen.online',
          changeOrigin: true,
        },
      },
    },
  },
  markdown: {
    remarkPlugins: [remarkMath, remarkGfm, remarkCjkStrong],
    rehypePlugins: [
      rehypeKatex,
      rehypeSlug,
      [
        rehypeAutolinkHeadings,
        {
          behavior: 'wrap',
          properties: {
            className: ['anchor-link'],
          },
        },
      ],
      rehypeTableWrapper,
    ],
  },
});