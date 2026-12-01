import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    allowedHosts: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4747",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:4747",
        ws: true,
      },
    },
  },
});
