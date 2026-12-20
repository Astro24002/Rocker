import { BrowserWindow, dialog } from "electron"
import { diagnosticFileName, writeDiagnosticExport } from "../diagnostics/diagnostic-export"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { loadValueResource } from "./storage-resources"

export function registerDiagnosticsHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  handle(ipcChannels.diagnosticsExport, async (event) => {
    const target = BrowserWindow.fromWebContents(event.sender)
    const options = {
      title: "Export Rocker diagnostics",
      defaultPath: diagnosticFileName(),
      filters: [{ name: "JSON files", extensions: ["json"] }]
    }
    const result = target
      ? await dialog.showSaveDialog(target, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { canceled: true }
    try {
      const settings = await loadValueResource("settings", () => dependencies.settings.loadWithStatus({ consumeHealth: false }))
      if (settings.health.status === "blocked") {
        dependencies.diagnostics.record({
          category: "storage",
          action: "read-failed",
          reason: settings.health.reason,
          details: { store: "settings", phase: "diagnostic-export" }
        })
      }
      await writeDiagnosticExport(result.filePath, {
        logger: dependencies.diagnostics,
        settings: settings.value,
        appVersion: dependencies.diagnosticsAppVersion,
        platform: process.platform,
        arch: process.arch,
        buildChannel: dependencies.diagnosticsBuildChannel,
        runtimeMode: dependencies.diagnosticsRuntimeMode
      })
      return { canceled: false, path: result.filePath }
    } catch {
      throw new Error("Diagnostics export failed")
    }
  })
}
