import { defineConfig } from "vite"

export default defineConfig({
  build: {
    target: "node20",
    outDir: "dist",
    emptyOutDir: false,
    minify: false,
    lib: { entry: "src/cli-main.ts", formats: ["es"], fileName: () => "cli.mjs" },
    rollupOptions: {
      external: (id) => id.startsWith("node:"),
      output: { banner: "#!/usr/bin/env node" },
    },
  },
})
