import { defineConfig } from 'vite';

// `vite` (dev) serves both pages with an in-browser backend; `--mode planner|settings` builds one Forge resource.
export default defineConfig(({ mode }) =>
  ['planner', 'settings', 'portfolio', 'gadget', 'issue'].includes(mode)
    ? { root: `static/${mode}`, base: './', build: { outDir: `../../dist/${mode}`, emptyOutDir: true, chunkSizeWarningLimit: 1200 } }
    : { server: { open: '/static/planner/' } }
);
