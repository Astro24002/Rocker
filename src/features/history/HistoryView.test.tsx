import { fireEvent, render, screen, within } from "@testing-library/react"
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

  it("can find an unsuccessful direct login without a saved host or reconnect action", () => {
    const failed = { ...item, attemptName: "deploy@new.example", kind: "ssh" as const, outcome: "failed" as const }
    render(<I18nProvider><HistoryView items={[failed]} hosts={[]} onReconnect={vi.fn()} onClear={vi.fn()} /></I18nProvider>)
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "new.example" } })
    fireEvent.click(screen.getByRole("button", { name: /deploy@new.example/ }))
    expect(screen.getByRole("heading", { name: "History / deploy@new.example" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeDisabled()
  })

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
    expect(screen.getByRole("group", { name: "连接状态" })).toHaveTextContent("运行中")
    expect(within(screen.getByRole("group", { name: "类型" })).getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true")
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

  it("combines single-select groups, counts connections once and restores the filtered overview", () => {
    const items = [
      { ...item, id: "legacy", connectedAt: "2026-02-01T00:00:00Z" },
      { ...item, kind: "connection" as const, outcome: "disconnected" as const },
      ...(["sftp", "sftp", "pf"] as const).map((kind, i) => ({ ...item, id: `child-${i}`, parentId: item.id, kind })),
      { ...item, id: "interrupted", endReason: "interrupted" as const, outcome: "disconnected" as const }
    ]
    render(<I18nProvider><HistoryView items={items} hosts={[host]} onClear={vi.fn()} onReconnect={vi.fn()} /></I18nProvider>)
    const state = (name: string) => within(screen.getByRole("group", { name: "Connection status" })).getByRole("button", { name })
    const type = (name: string) => within(screen.getByRole("group", { name: "Type" })).getByRole("button", { name })
    expect(state("All 3")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(state("Failed 1"))
    expect(screen.getByText("Interrupted")).toBeVisible()
    fireEvent.click(state("Disconnected 1"))
    expect(state("Failed 1")).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(type("Port Forwarding"))
    fireEvent.click(type("SFTP"))
    expect(type("Port Forwarding")).toHaveAttribute("aria-pressed", "false")
    expect(state("All 1")).toHaveAttribute("aria-pressed", "false")
    expect(screen.getAllByText("SFTP window")).toHaveLength(2)
    expect(screen.getByText("SSH connection")).toBeVisible()
    expect(screen.queryByText("PF window")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /View all/ }))
    expect(type("SFTP")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(type("All"))
    expect(state("Disconnected 1")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(type("SSH"))
    expect(screen.getByText("No matching history.")).toBeVisible()
    fireEvent.click(state("All 2"))
    expect(type("SSH")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getAllByText("SSH terminal")).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: "History" }))
    expect(type("SFTP")).toHaveAttribute("aria-pressed", "true")
    expect(state("Disconnected 1")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(type("SFTP"))
    expect(type("All")).toHaveAttribute("aria-pressed", "true")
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
