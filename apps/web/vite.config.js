import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    // core.mjs, chain.mjs and the circuits library live outside this folder; give them this
    // app's copies of their dependencies so the bundle holds one of each.
    dedupe: ["@gnolang/gno-js-client", "@gnolang/tm2-js-client", "circomlibjs", "snarkjs", "@cosmjs/crypto"],
  },
  server: { fs: { allow: ["../.."] } },
  worker: { format: "es" },
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
