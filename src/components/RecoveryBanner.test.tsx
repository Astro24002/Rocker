import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AppBootstrapSnapshot } from "../../electron/ipc/bridge-contract"
import { I18nProvider } from "../i18n"
import { bootstrapReducer, createBootstrapState } from "../app/bootstrap-state"
import { RecoveryBanner } from "./RecoveryBanner"

beforeEach(() => localStorage.removeItem("rocker.locale"))

describe("RecoveryBanner", () => {
  it("reports diagnostics exported only after a completed export", async () => {
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({ workspace: { health: { store: "workspace", status: "blocked", reason: "conflict", message: "hidden" } } })
    })
    const onExportDiagnostics = vi.fn()
      .mockResolvedValueOnce({ canceled: true })
      .mockResolvedValueOnce({ canceled: false, path: "/private/export.json" })
      .mockRejectedValueOnce(new Error("private failure"))
    render(<I18nProvider><RecoveryBanner state={state} onRetry={vi.fn()} onExportDiagnostics={onExportDiagnostics} /></I18nProvider>)
    const button = screen.getByRole("button", { name: "Export diagnostics" })
    fireEvent.click(button)
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByText("Diagnostics exported.")).not.toBeInTheDocument()
    fireEvent.click(button)
    expect(await screen.findByText("Diagnostics exported.")).toBeInTheDocument()
    fireEvent.click(button)
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByText("Diagnostics exported.")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Diagnostics could not be saved. Export again and choose a writable folder.")
    expect(screen.getByRole("alert")).not.toHaveTextContent(/private/)
  })

  it.each(["en", "zh-CN"] as const)("explains export failure in %s and allows another attempt", async (locale) => {
    localStorage.setItem("rocker.locale", locale)
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({ settings: { health: { store: "settings", status: "blocked", reason: "permission", message: "hidden" } } })
    })
    const onExportDiagnostics = vi.fn()
      .mockRejectedValueOnce(new Error("private failure /home/user/export.json"))
      .mockResolvedValueOnce({ canceled: true })
      .mockResolvedValueOnce({ canceled: false, path: "/private/export.json" })
    render(<I18nProvider><RecoveryBanner state={state} onRetry={vi.fn()} onExportDiagnostics={onExportDiagnostics} /></I18nProvider>)
    const button = screen.getByRole("button", { name: locale === "en" ? "Export diagnostics" : "导出诊断信息" })

    fireEvent.click(button)
    expect(await screen.findByRole("status")).toHaveTextContent(locale === "en" ? "Export again and choose a writable folder." : "请再次导出，并选择有写入权限的文件夹。")
    expect(screen.getByRole("alert")).not.toHaveTextContent(/private/)
    expect(button).toBeEnabled()

    fireEvent.click(button)
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    fireEvent.click(button)
    expect(await screen.findByRole("status")).toHaveTextContent(locale === "en" ? "Diagnostics exported." : "诊断信息已导出。")
    expect(screen.getByRole("alert")).not.toHaveTextContent(/private/)
  })

  it.each(["en", "zh-CN"] as const)("explains a workspace conflict in %s and keeps retry scoped", (locale) => {
    localStorage.setItem("rocker.locale", locale)
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({ workspace: { health: { store: "workspace", status: "blocked", reason: "conflict", message: "raw private detail" } } })
    })
    const onRetry = vi.fn()
    render(<I18nProvider><RecoveryBanner state={state} onRetry={onRetry} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)
    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent(locale === "en" ? "The workspace file changed while changes were unsaved." : "工作区存在未保存的更改，同时磁盘文件已发生变化。")
    expect(alert).toHaveTextContent(locale === "en" ? "back up the file" : "备份文件")
    expect(alert).not.toHaveTextContent("raw private detail")
    fireEvent.click(screen.getByRole("button", { name: locale === "en" ? "Retry" : "重试" }))
    expect(onRetry).toHaveBeenCalledWith(["workspace"])
    expect(screen.queryByRole("button", { name: /overwrite|discard|覆盖|丢弃/i })).not.toBeInTheDocument()
  })

  it("shows a compact recoverable notice with retry and diagnostics", () => {
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({ hosts: { health: { store: "hosts", status: "recovered", source: "backup" }, value: [] } })
    })
    const onRetry = vi.fn()
    const onExportDiagnostics = vi.fn(async () => ({ canceled: true }))

    render(<I18nProvider><RecoveryBanner state={state} onRetry={onRetry} onExportDiagnostics={onExportDiagnostics} /></I18nProvider>)

    expect(screen.getByRole("status")).toHaveTextContent("Hosts")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    fireEvent.click(screen.getByRole("button", { name: "Export diagnostics" }))

    expect(onRetry).toHaveBeenCalledWith(["hosts"])
    expect(onExportDiagnostics).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("button", { name: /reset|clear all/i })).not.toBeInTheDocument()
  })

  it("keeps blocked notices visible and uses an alert role", () => {
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({ credentials: { health: { store: "credentials", status: "blocked", reason: "corrupt", message: "hidden" } } })
    })
    const onRetry = vi.fn()

    render(<I18nProvider><RecoveryBanner state={state} onRetry={onRetry} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    expect(screen.getByRole("alert")).toHaveTextContent("Credentials")
    expect(screen.getByRole("alert")).toHaveTextContent(/data was not reset/i)
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledWith(["credentials"])
  })

  it("shows a localized reason for each blocked resource without exposing the raw message", () => {
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({
        hosts: { health: { store: "hosts", status: "blocked", reason: "permission", message: "raw filesystem detail" } },
        workspace: { health: { store: "workspace", status: "blocked", reason: "unavailable", message: "raw workspace detail" } }
      })
    })

    render(<I18nProvider><RecoveryBanner state={state} onRetry={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Reason")
    expect(alert).toHaveTextContent("Hosts: Access was denied by file permissions.")
    expect(alert).toHaveTextContent("Workspace: The data file or directory could not be accessed.")
    expect(alert).not.toHaveTextContent("raw filesystem detail")
    expect(alert).not.toHaveTextContent("raw workspace detail")
  })

  it("supports the translated recoverable notice", () => {
    const state = bootstrapReducer(createBootstrapState(), {
      type: "load-success",
      snapshot: snapshot({ history: { health: { store: "history", status: "defaulted", reason: "corrupt" }, value: [] } })
    })

    localStorage.setItem("rocker.locale", "zh-CN")
    render(<I18nProvider><RecoveryBanner state={state} onRetry={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    expect(screen.getByRole("status")).toHaveTextContent("历史记录")
    expect(screen.getByRole("status")).toHaveTextContent(/原因:.*历史记录: 存储数据已损坏。/)
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument()
  })

  it("renders nothing when all resources are healthy", () => {
    const state = bootstrapReducer(createBootstrapState(), { type: "load-success", snapshot: snapshot() })

    const { container } = render(<I18nProvider><RecoveryBanner state={state} onRetry={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    expect(container).toBeEmptyDOMElement()
  })

  it("keeps a rejected bootstrap recoverable without exposing the raw error", () => {
    const state = bootstrapReducer(createBootstrapState(), { type: "load-error" })

    localStorage.setItem("rocker.locale", "en")
    render(<I18nProvider><RecoveryBanner state={state} onRetry={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    expect(screen.getByRole("alert")).toHaveTextContent("Local data unavailable")
    expect(screen.getByRole("alert")).toHaveTextContent("Data was not reset")
    expect(screen.getByRole("alert")).toHaveTextContent("Reason: The startup data request failed before individual stores could be checked.")
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Export diagnostics" })).toBeEnabled()
    expect(screen.getByRole("alert")).not.toHaveTextContent("Error")
  })
})

function snapshot(overrides: Partial<AppBootstrapSnapshot> = {}): AppBootstrapSnapshot {
  return {
    settings: { health: { store: "settings", status: "ok" }, value: {
      locale: "en", sidebarWidth: 220, terminalFont: "JetBrains Mono", terminalFontSize: 13,
      scrollback: 10000, cursorStyle: "bar", cursorBlink: true, terminalBell: true,
      connectionTimeout: 15, autoReconnect: true, reconnectMode: "limited", restorePreviousWorkspace: true,
      confirmMultilinePaste: true, bindAddress: "127.0.0.1"
    } },
    history: { health: { store: "history", status: "ok" }, value: [] },
    workspace: { health: { store: "workspace", status: "ok" }, value: undefined },
    hosts: { health: { store: "hosts", status: "ok" }, value: [] },
    credentials: { health: { store: "credentials", status: "ok" } },
    hostKeys: { health: { store: "hostKeys", status: "ok" } },
    ...overrides
  }
}
