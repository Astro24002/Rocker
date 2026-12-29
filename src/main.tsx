import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./app/App"
import "@xterm/xterm/css/xterm.css"
import "./styles/base.css"
import { defaultTerminalFont } from './shared/terminal-settings'
import { loadBundledFont } from './features/terminal/terminal-font'

void loadBundledFont(defaultTerminalFont)

const root = document.getElementById("root")
if (!root) {
  throw new Error("Rocker renderer root is missing")
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
)
