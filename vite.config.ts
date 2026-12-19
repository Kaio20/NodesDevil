import { defineConfig } from "vite";
import referencePlugin from "./vite-plugin-reference";
import youtubePlugin from "./vite-plugin-youtube";

export default defineConfig(({ command, mode, isPreview }) => ({
  plugins: [referencePlugin(), youtubePlugin()],
  define: {
    __NODESDEVIL_LOCAL_YOUTUBE__: JSON.stringify(command === "serve" && !isPreview),
  },
  build: {
    copyPublicDir: mode !== "desktop",
    // harfbuzzjs uses top-level await, which the default browser target
    // (es2020/chrome87/safari14) can't transpile. Raise to targets with TLA support.
    target: ["es2022", "chrome89", "edge89", "firefox89", "safari15"],
  },
  optimizeDeps: {
    exclude: ['harfbuzzjs'],
  },
}));
