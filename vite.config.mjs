import { defineConfig } from "vite";
export default defineConfig({
  resolve: { preserveSymlinks: true },
  esbuild: { jsx: "automatic" },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:3001",
      "/health": "http://127.0.0.1:3001",
    },
  },
});
