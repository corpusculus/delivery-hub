import { defineConfig } from 'vite';

// `vite` (dev) serves every page with an in-browser backend; `--mode inventory|settings|issue` builds one Forge resource.
export default defineConfig(({ mode }) =>
  ['inventory', 'settings', 'issue'].includes(mode)
    ? { root: `static/${mode}`, base: './', build: { outDir: `../../dist/${mode}`, emptyOutDir: true } }
    : { server: { open: '/static/inventory/' } }
);
