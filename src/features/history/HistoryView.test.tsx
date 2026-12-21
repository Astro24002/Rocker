import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { I18nProvider } from "../../i18n"
import { HistoryView } from "./HistoryView"

const host = {
  id: "host-a", name: "Server A", host: "example.test", port: 22, username: "root",
  authMethod: "agent" as const, favorite: false, notes: ""
}

const item = {
  id: "history-a", hostId: host.id, connectedAt: "2026-01-01T00:00:00.000Z", durationMs: 1_000, outcome: "connected" as const
}

describe("HistoryView", () => {
  afterEach(() => localStorage.clear())

  it("keeps history navigable but blocks clear and reconnect commands independently", () => {
    const onReconnect = vi.fn()
    const onClear = vi.fn()

    render(<I18nProvider><HistoryView items={[item]} hosts={[host]} disabled reconnectDisabled onReconnect={onReconnect} onClear={onClear} /></I18nProvider>)

    expect(screen.getByRole("heading", { name: "History" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Clear history" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "Clear history" }))
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }))
    expect(onClear).not.toHaveBeenCalled()
    expect(onReconnect).not.toHaveBeenCalled()
  })

  it("localizes history headings and action names", () => {
    localStorage.setItem("rocker.locale", "zh-CN")
    render(<I18nProvider><HistoryView items={[item]} hosts={[host]} onReconnect={vi.fn()} onClear={vi.fn()} /></I18nProvider>)

    expect(screen.getByLabelText("主机")).toBeInTheDocument()
    expect(screen.getByText("开始时间")).toBeInTheDocument()
    expect(screen.getByText("结束时间")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "清除历史记录" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "重新连接" })).toBeInTheDocument()
  })

  it("links windows only to their connection, drills into one host and reconnects SSH only", () => {
    const other = { ...host, id: "b", name: "Server B" }
    const onReconnect = vi.fn()
    const items = [
      { ...item, kind: "connection" as const },
      ...(["ssh", "sftp", "pf"] as const).map(kind => ({ ...item, id: kind, kind, parentId: item.id })),
      { ...item, hostId: other.id, id: "other", kind: "sftp" as const, parentId: item.id }
    ]
    const { container } = render(<I18nProvider><HistoryView items={items} hosts={[host, other]} onReconnect={onReconnect} onClear={vi.fn()} /></I18nProvider>)
    expect(container.querySelectorAll('.history-row[data-child="true"]')).toHaveLength(3)
    fireEvent.click(screen.getByRole("button", { name: /Server A/ }))
    expect(screen.queryByText("Server B")).toBeNull()
    const reconnect = screen.getByRole("button", { name: "Reconnect" })
    expect(reconnect.closest(".history-row")).toHaveAttribute("data-kind", "ssh")
    fireEvent.click(reconnect)
    expect(onReconnect).toHaveBeenCalledWith(host)
  })

  it("shows legacy duration as unknown and interrupted duration as a lower bound", () => {
    const interrupted = {
      ...item,
      id: "history-interrupted",
      durationMs: 15_000,
      outcome: "disconnected" as const,
      timingVersion: 1 as const,
      endReason: "interrupted" as const
    }
    render(<I18nProvider><HistoryView items={[{ ...item, durationMs: 0 }, interrupted]} hosts={[host]} onReconnect={vi.fn()} onClear={vi.fn()} /></I18nProvider>)

    expect(screen.getByText("Unknown")).toBeInTheDocument()
    expect(screen.queryByText("At least 15s")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /View all/ }))
    expect(screen.getByText("Unknown")).toBeInTheDocument()
    expect(screen.getByText("At least 15s")).toBeInTheDocument()
    expect(screen.getByText("Interrupted")).toBeInTheDocument()
  })
})
