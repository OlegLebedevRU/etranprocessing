import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const configDirectory = path.dirname(fileURLToPath(import.meta.url));

function exportMethodCodesPlugin(): Plugin {
  return {
    name: "export-method-codes",
    buildStart() {
      try {
        const srcJsonPath = path.resolve(configDirectory, "src/routes/devices/domain/methodCodes.json");
        const publicDir = path.resolve(configDirectory, "public");
        const publicJsonPath = path.resolve(publicDir, "methodCodes.json");
        if (fs.existsSync(srcJsonPath)) {
          if (!fs.existsSync(publicDir)) {
            fs.mkdirSync(publicDir, { recursive: true });
          }
          fs.copyFileSync(srcJsonPath, publicJsonPath);
        }
      } catch (err) {
        console.warn("Could not copy methodCodes.json to public:", err);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), exportMethodCodesPlugin()],
  server: {
    proxy: {
      "/api": "http://localhost:8000",
    },
  },
  build: {
    manifest: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](react|react-dom|react-router)[\\/]/ },
            { name: "vendor-antd", test: /node_modules[\\/](antd|@ant-design[\\/]icons)[\\/]/ },
            { name: "vendor-axios", test: /node_modules[\\/]axios[\\/]/ },
          ],
        },
      },
    },
  },
});
