import { resolve } from "node:path"
import { defineConfig, externalizeDepsPlugin } from "electron-vite"
import react from "@vitejs/plugin-react"
import { terminalInk } from './build/terminal-ink'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: {
        entry: resolve(__dirname, "electron/main.ts"),
        formats: ["es"]
      },
      rollupOptions: {
        output: {
          entryFileNames: "index.js"
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: {
        entry: resolve(__dirname, "electron/preload.ts"),
        formats: ["cjs"]
      },
      rollupOptions: {
        output: {
          entryFileNames: "index.cjs"
        }
      }
    }
  },
  renderer: {
    root: __dirname,
    define: {
      "import.meta.env.ROCKER_RENDERER": JSON.stringify("desktop")
    },
    resolve: {
      alias: {
        "@": resolve(__dirname, "src")
      }
    },
    plugins: [terminalInk(), react()],
    build: {
      rollupOptions: {
        input: resolve(__dirname, "index.html")
      }
    }
  }
})
