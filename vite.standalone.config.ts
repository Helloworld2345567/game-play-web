import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

// No Worker bindings or Cloudflare dev runtime in either standalone build.
export default defineConfig(({ mode }) => mode === "rules" ? {
  publicDir: false,
  build: {
    target: "es2022",
    outDir: "rust-server/generated",
    lib: { entry: "rust-server/rules.ts", name: "RoomRules", formats: ["iife"], fileName: () => "rules.js" },
  },
} : {
  plugins: [preact()],
  build: { outDir: "standalone-dist" },
});
