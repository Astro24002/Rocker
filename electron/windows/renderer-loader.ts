import type { DiagnosticEventInput } from "../diagnostics/diagnostic-logger"
import type { AppSettings } from "../storage/types"
import { releaseResources } from "../application/release-resources"

export interface RendererLoadPresentation {
  title: string
  message: string
  detail: string
  reloadLabel: string
  saveLabel: string
  closeLabel: string
}

type RendererLoadWarning = "settings-unavailable" | "record-failed" | "dialog-failed" | "close-failed"

export interface RendererLoadActions {
  webContentsId: number
  load(): Promise<void>
  isDestroyed(): boolean
  close(): void
  readSettings(): Promise<AppSettings | undefined>
  record(event: DiagnosticEventInput): void
  showFailure(presentation: RendererLoadPresentation): Promise<"reload" | "save" | "close">
  chooseExport(presentation: RendererLoadPresentation): Promise<string | undefined>
  exportDiagnostics(path: string, settings: AppSettings | undefined): Promise<void>
  warn(code: RendererLoadWarning): void
}

const copy = {
  en: {
    title: "Workspace could not load", message: "This window's workspace could not be loaded.",
    detail: "Try reloading this window. If it still fails, save diagnostics and restart or reinstall Rocker. Other windows remain available.",
    reloadLabel: "Reload", saveLabel: "Save diagnostics", closeLabel: "Close window",
    saved: "Diagnostics saved.", failed: "Diagnostics could not be saved. Try again and choose a writable folder."
  },
  "zh-CN": {
    title: "\u5de5\u4f5c\u533a\u52a0\u8f7d\u5931\u8d25", message: "\u65e0\u6cd5\u52a0\u8f7d\u6b64\u7a97\u53e3\u7684\u5de5\u4f5c\u533a\u3002",
    detail: "\u8bf7\u5c1d\u8bd5\u91cd\u65b0\u52a0\u8f7d\u6b64\u7a97\u53e3\u3002\u5982\u679c\u4ecd\u7136\u5931\u8d25\uff0c\u8bf7\u4fdd\u5b58\u8bca\u65ad\u4fe1\u606f\uff0c\u7136\u540e\u91cd\u542f\u6216\u91cd\u65b0\u5b89\u88c5 Rocker\u3002\u5176\u4ed6\u7a97\u53e3\u4ecd\u53ef\u4f7f\u7528\u3002",
    reloadLabel: "\u91cd\u65b0\u52a0\u8f7d", saveLabel: "\u4fdd\u5b58\u8bca\u65ad\u4fe1\u606f", closeLabel: "\u5173\u95ed\u7a97\u53e3",
    saved: "\u8bca\u65ad\u4fe1\u606f\u5df2\u4fdd\u5b58\u3002", failed: "\u8bca\u65ad\u4fe1\u606f\u4fdd\u5b58\u5931\u8d25\u3002\u8bf7\u91cd\u8bd5\u5e76\u9009\u62e9\u6709\u5199\u5165\u6743\u9650\u7684\u6587\u4ef6\u5939\u3002"
  }
} as const

export async function loadWindowRenderer(actions: RendererLoadActions): Promise<void> {
  const warn = (code: RendererLoadWarning): void => { try { actions.warn(code) } catch { /* Reporting must not affect another window. */ } }
  const record = (action: string): void => {
    try {
      actions.record({ category: "window", action, reason: "unavailable", details: { webContentsId: actions.webContentsId } })
    } catch { warn("record-failed") }
  }
  loading: while (!actions.isDestroyed()) {
    try {
      await actions.load()
      return
    } catch (error) {
      if (actions.isDestroyed() || isAbortedLoad(error)) return
      record("renderer-load-failed")
    }

    let settings: AppSettings | undefined
    let reading = true
    await releaseResources([{ name: "renderer-settings", release: async () => {
      const value = await actions.readSettings()
      if (reading) settings = value
    } }], () => warn("settings-unavailable"), { timeoutMs: 1_000 })
    reading = false
    const text = copy[settings?.locale === "zh-CN" ? "zh-CN" : "en"]
    let status: "idle" | "saved" | "failed" = "idle"
    try {
      while (!actions.isDestroyed()) {
        const presentation: RendererLoadPresentation = {
          ...text, detail: [text.detail, ...(status === "idle" ? [] : [text[status]])].join("\n\n")
        }
        const choice = await actions.showFailure(presentation)
        if (actions.isDestroyed()) return
        if (choice === "reload") continue loading
        if (choice === "close") {
          try { actions.close() } catch { warn("close-failed") }
          return
        }
        try {
          const path = await actions.chooseExport(presentation)
          if (actions.isDestroyed()) return
          if (!path) { status = "idle"; continue }
          await actions.exportDiagnostics(path, settings)
          status = "saved"
        } catch {
          if (actions.isDestroyed()) return
          status = "failed"
          record("renderer-diagnostics-export-failed")
        }
      }
    } catch { warn("dialog-failed"); return }
  }
}

function isAbortedLoad(error: unknown): boolean {
  try {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ERR_ABORTED"
  } catch { return false }
}
