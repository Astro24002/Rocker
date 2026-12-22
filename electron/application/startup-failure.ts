import { readFile } from "node:fs/promises"
import type { DiagnosticLogger, DiagnosticEventInput } from "../diagnostics/diagnostic-logger"
import { StorageBlockedError, type StorageFailureReason } from "../storage/storage-result"
import { normalizeSettings } from "../storage/settings-store"
import type { AppSettings } from "../storage/types"
import { releaseResources } from "./release-resources"

export type StartupPhase = "data-directory" | "import-recovery" | "services" | "windows"
type ExportStatus = "idle" | "saved" | "failed"
type StartupWarning = "record-failed" | "settings-unavailable" | "dialog-failed" | "diagnostics-close-failed" | "quit-failed"

export interface StartupFailureContext {
  phase: StartupPhase
  diagnostics?: Pick<DiagnosticLogger, "record" | "snapshot" | "close">
  readSettings?(): Promise<AppSettings | undefined>
}

export interface StartupFailurePresentation {
  title: string
  message: string
  detail: string
  saveLabel: string
  closeLabel: string
  canExport: boolean
}

export interface StartupFailureActions {
  showFailure(presentation: StartupFailurePresentation): Promise<"save" | "close">
  chooseExport(presentation: StartupFailurePresentation): Promise<string | undefined>
  exportDiagnostics(path: string, settings: AppSettings | undefined): Promise<void>
  warn(code: StartupWarning): void
  quit(): void
}

const copy = {
  en: {
    title: "Rocker could not start",
    message: "Rocker stopped before startup completed.",
    recovery: "An unfinished configuration import could not be recovered. Back up your Rocker data and resolve the pending import before restarting.",
    next: "Save diagnostics if available, check access to Rocker's local data folder, and restart Rocker. Back up your data before attempting repairs.",
    saveLabel: "Save diagnostics", closeLabel: "Close Rocker",
    saved: "Diagnostics saved.", failed: "Diagnostics could not be saved. Try again and choose a writable folder.",
    phases: { "data-directory": "Local data setup", "import-recovery": "Configuration import recovery", services: "Desktop services", windows: "Window initialization" },
    reasons: { corrupt: "Stored data is corrupt.", permission: "Access was denied by file permissions.", unavailable: "A required local resource is unavailable.", "recovery-failed": "Recovery could not be completed.", conflict: "Local data changed and could not be safely overwritten." }
  },
  "zh-CN": {
    title: "Rocker \u65e0\u6cd5\u542f\u52a8",
    message: "Rocker \u5728\u542f\u52a8\u5b8c\u6210\u524d\u505c\u6b62\u3002",
    recovery: "\u65e0\u6cd5\u6062\u590d\u672a\u5b8c\u6210\u7684\u914d\u7f6e\u5bfc\u5165\u3002\u8bf7\u5148\u5907\u4efd Rocker \u6570\u636e\uff0c\u5904\u7406\u5f85\u6062\u590d\u7684\u5bfc\u5165\u540e\u518d\u91cd\u542f\u3002",
    next: "\u5982\u53ef\u7528\uff0c\u8bf7\u4fdd\u5b58\u8bca\u65ad\u4fe1\u606f\uff0c\u68c0\u67e5 Rocker \u672c\u5730\u6570\u636e\u76ee\u5f55\u7684\u8bbf\u95ee\u6743\u9650\uff0c\u7136\u540e\u91cd\u542f\u3002\u5c1d\u8bd5\u4fee\u590d\u524d\u8bf7\u5148\u5907\u4efd\u6570\u636e\u3002",
    saveLabel: "\u4fdd\u5b58\u8bca\u65ad\u4fe1\u606f", closeLabel: "\u5173\u95ed Rocker",
    saved: "\u8bca\u65ad\u4fe1\u606f\u5df2\u4fdd\u5b58\u3002", failed: "\u8bca\u65ad\u4fe1\u606f\u4fdd\u5b58\u5931\u8d25\u3002\u8bf7\u91cd\u8bd5\u5e76\u9009\u62e9\u6709\u5199\u5165\u6743\u9650\u7684\u6587\u4ef6\u5939\u3002",
    phases: { "data-directory": "\u672c\u5730\u6570\u636e\u521d\u59cb\u5316", "import-recovery": "\u914d\u7f6e\u5bfc\u5165\u6062\u590d", services: "\u684c\u9762\u670d\u52a1", windows: "\u7a97\u53e3\u521d\u59cb\u5316" },
    reasons: { corrupt: "\u5b58\u50a8\u6570\u636e\u5df2\u635f\u574f\u3002", permission: "\u64cd\u4f5c\u7cfb\u7edf\u62d2\u7edd\u4e86\u6570\u636e\u8bbf\u95ee\u3002", unavailable: "\u6240\u9700\u7684\u672c\u5730\u8d44\u6e90\u4e0d\u53ef\u7528\u3002", "recovery-failed": "\u65e0\u6cd5\u5b8c\u6210\u6570\u636e\u6062\u590d\u3002", conflict: "\u672c\u5730\u6570\u636e\u5df2\u53d8\u5316\uff0c\u65e0\u6cd5\u5b89\u5168\u8986\u76d6\u3002" }
  }
} as const

export async function reportStartupFailure(
  context: StartupFailureContext,
  error: unknown,
  actions: StartupFailureActions
): Promise<void> {
  const warn = (code: StartupWarning): void => { try { actions.warn(code) } catch { /* Reporting cannot prevent exit. */ } }
  const record = (event: DiagnosticEventInput): void => {
    try { context.diagnostics?.record(event) } catch { warn("record-failed") }
  }
  const reason = startupFailureReason(context.phase, error)
  record({ category: "system", action: "startup-failed", state: context.phase, reason })

  let settings: AppSettings | undefined
  let reading = true
  if (context.readSettings) {
    await releaseResources([{ name: "startup-settings", release: async () => {
      const result = await context.readSettings!()
      if (reading) settings = result
    } }], () => warn("settings-unavailable"), { timeoutMs: 1_000 })
  }
  reading = false
  const text = copy[settings?.locale === "zh-CN" ? "zh-CN" : "en"]
  let status: ExportStatus = "idle"
  try {
    for (;;) {
      const presentation: StartupFailurePresentation = {
        title: text.title, message: text.message,
        detail: [text.phases[context.phase], text.reasons[reason], context.phase === "import-recovery" ? text.recovery : text.next,
          ...(status === "idle" ? [] : [text[status]])].join("\n\n"),
        saveLabel: text.saveLabel, closeLabel: text.closeLabel,
        canExport: context.diagnostics !== undefined
      }
      if (await actions.showFailure(presentation) !== "save" || !presentation.canExport) break
      try {
        const path = await actions.chooseExport(presentation)
        if (!path) { status = "idle"; continue }
        await actions.exportDiagnostics(path, settings)
        status = "saved"
      } catch {
        status = "failed"
        record({ category: "system", action: "startup-diagnostics-export-failed", reason: "unavailable" })
      }
    }
  } catch {
    warn("dialog-failed")
  } finally {
    if (context.diagnostics) {
      await releaseResources([{ name: "startup-diagnostics", release: () => context.diagnostics!.close() }], () => warn("diagnostics-close-failed"), { timeoutMs: 1_000 })
    }
    try { actions.quit() } catch { warn("quit-failed") }
  }
}

export async function readStartupSettings(path: string): Promise<AppSettings | undefined> {
  // Failure reporting must not trigger JsonStore repair or consume recovery notices.
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"))
    return normalizeSettings(value)
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

function startupFailureReason(phase: StartupPhase, error: unknown): StorageFailureReason {
  try {
    if (error instanceof StorageBlockedError && Object.hasOwn(copy.en.reasons, error.issue.reason)) return error.issue.reason
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) return "permission"
  } catch { /* Unknown exceptions may have throwing properties. */ }
  return phase === "import-recovery" ? "recovery-failed" : "unavailable"
}
