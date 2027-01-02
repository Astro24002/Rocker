import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type {
  AppBootstrapSnapshot,
  BootstrapHostProfile,
  ConfigurationExportResult,
  ConfigurationImportChooseResult,
  RockerBridge,
  SessionLaunchRequest,
  SftpRuntimeEvent
} from "../../electron/ipc/bridge-contract"
import type { ImportPreview, ImportResult } from "../../electron/storage/config-bundle"
import type { StorageHealth } from "../../electron/storage/storage-result"
import type { TerminalSessionEvent } from "../../electron/ssh/types"
import type { SftpDirectoryEntry, SftpTransferTask } from "../../electron/sftp/types"
import { clampSidebarWidth } from "../components/Sidebar"
import { visibleSessionIds } from "../features/terminal/layout"
import type { SshWorkspaceSession, TerminalWorkspaceState } from "../features/terminal/session-state"
import App from "./App"
import type { AppSettings, ConnectionHistoryItem, ForwardingProfileView, HostProfile, StoredWorkspaceWindow } from "./types"

const terminalHarness = vi.hoisted(() => ({
  controller: {
    acceptOutput: vi.fn(),
    remoteDirectory: vi.fn(),
    writeLocalNotice: vi.fn(),
    setChannelGeneration: vi.fn(),
    setConnected: vi.fn(),
    applyPreferences: vi.fn()
  },
  controllers: new Map<string, { applyPreferences: ReturnType<typeof vi.fn> }>(),
  surfaces: new Map<string, {
    hasSelection: ReturnType<typeof vi.fn>
    copy: ReturnType<typeof vi.fn>
    paste: ReturnType<typeof vi.fn>
    selectAll: ReturnType<typeof vi.fn>
    clear: ReturnType<typeof vi.fn>
    focus: ReturnType<typeof vi.fn>
  }>(),
  registeredSessions: new Set<string>(),
  latestWorkspace: undefined as unknown
}))

vi.mock("../features/terminal/TerminalWorkspace", async () => {
  const React = await import("react")
  return {
    TerminalWorkspace: (props: {
      workspace: TerminalWorkspaceState
      overlay?: ReactNode
      onController(sessionId: string, controller: typeof terminalHarness.controller | undefined): void
      onCommandSurface?(sessionId: string, surface: { hasSelection(): boolean; copy(): void; paste(): void; selectAll(): void; clear(): void; focus(): void } | undefined): void
      onSearchController?(sessionId: string, controller: object | undefined): void
      onResize(sessionId: string, channelGeneration: number, dimensions: { cols: number; rows: number }): void
      onContextMenu?(sessionId: string, event: MouseEvent): void
    }) => {
      terminalHarness.latestWorkspace = props.workspace
      const sshSessions = props.workspace.sessions.filter((session): session is SshWorkspaceSession => (session.kind ?? "ssh") === "ssh")
      React.useEffect(() => {
        for (const session of sshSessions) {
          if (terminalHarness.registeredSessions.has(session.id)) continue
          terminalHarness.registeredSessions.add(session.id)
          props.onController(session.id, (terminalHarness.controllers.get(session.id) ?? terminalHarness.controller) as typeof terminalHarness.controller)
          const surface = terminalHarness.surfaces.get(session.id) ?? {
            hasSelection: vi.fn(() => true),
            copy: vi.fn(),
            paste: vi.fn(),
            selectAll: vi.fn(),
            clear: vi.fn(),
            focus: vi.fn()
          }
          terminalHarness.surfaces.set(session.id, surface)
          props.onCommandSurface?.(session.id, {
            hasSelection: () => Boolean((surface.hasSelection as unknown as () => unknown)()),
            copy: () => (surface.copy as unknown as () => void)(),
            paste: () => (surface.paste as unknown as () => void)(),
            selectAll: () => (surface.selectAll as unknown as () => void)(),
            clear: () => (surface.clear as unknown as () => void)(),
            focus: () => (surface.focus as unknown as () => void)()
          })
          props.onSearchController?.(session.id, {
            getState: () => ({
              sessionId: session.id,
              query: "",
              options: { caseSensitive: false, wholeWord: false, regex: false },
              resultStatus: "idle"
            }),
            onStateChange: () => ({ dispose: vi.fn() }),
            setQuery: vi.fn(),
            setOptions: vi.fn(),
            findNext: vi.fn(),
            findPrevious: vi.fn(),
            clear: vi.fn()
          })
          props.onResize(session.id, session.channelGeneration, session.dimensions ?? { cols: 120, rows: 40 })
        }
      }, [props.workspace, props.onCommandSurface, props.onController, props.onResize, props.onSearchController, sshSessions])
      return <><div data-testid="terminal-workspace-mock">{sshSessions.map((session) => <div className="terminal-surface" data-session-id={session.id} key={session.id} onContextMenu={(event) => props.onContextMenu?.(session.id, event.nativeEvent)}><textarea className="xterm-helper-textarea" aria-label={`Terminal input ${session.label}`} /> <span>{session.label}</span></div>)}</div>{props.overlay}</>
    }
  }
})

let bridge: ReturnType<typeof createBridge>
let sessionListener: ((event: TerminalSessionEvent) => void) | undefined
let sessionLaunchListener: ((request: SessionLaunchRequest) => void) | undefined
let forwardingListener: (() => void) | undefined
let sftpListener: ((event: SftpRuntimeEvent) => void) | undefined

beforeEach(() => {
  // jsdom has no window manager. Mount the preview portal outside the workspace.
  vi.spyOn(window, "open").mockImplementation(() => Object.assign(new EventTarget(), {
    document, closed: false, focus: vi.fn(), close: vi.fn()
  }) as unknown as Window)
  localStorage.clear()
  terminalHarness.controller.acceptOutput.mockReset()
  terminalHarness.controller.remoteDirectory.mockReset()
  terminalHarness.controller.writeLocalNotice.mockReset()
  terminalHarness.controller.setChannelGeneration.mockReset()
  terminalHarness.controller.setConnected.mockReset()
  terminalHarness.controller.applyPreferences.mockReset()
  terminalHarness.controllers.clear()
  terminalHarness.surfaces.clear()
  terminalHarness.registeredSessions.clear()
  terminalHarness.latestWorkspace = undefined
  sessionListener = undefined
  sessionLaunchListener = undefined
  forwardingListener = undefined
  sftpListener = undefined
  bridge = createBridge()
  window.rocker = bridge as unknown as RockerBridge
})

afterEach(() => vi.mocked(window.open).mockRestore())

function openPaletteShortcut(): void {
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })))
}

async function runSessionCommand(label: string) {
  openPaletteShortcut()
  const input = screen.getByRole("searchbox", { name: "Search commands" })
  fireEvent.change(input, { target: { value: label } })
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }) })
}

function openSearchShortcut(): void {
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, shiftKey: true })))
}

describe("desktop workspace shell", () => {
  it("hands the first Shift key to the selected terminal without a timer between clicks", async () => {
    const snapshot = workspaceSnapshotWithTwoSessions(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], snapshot))
    render(<App />)
    await waitFor(() => expect(workspace().sessions.filter(s => s.state === "connected")).toHaveLength(2))
    const targets = snapshot.sessions.map(({ sessionId, label }) => {
      const input = screen.getByLabelText(`Terminal input ${label}`)
      terminalHarness.surfaces.get(sessionId)!.focus.mockImplementation(() => input.focus())
      return { input, button: screen.getByRole("button", { name: `SSH ${label}` }) }
    })
    for (const { input, button } of [targets[1], targets[0], targets[1], targets[1]]) {
      button.focus()
      fireEvent.click(button, { detail: 1 })
      expect(input).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: "Shift", shiftKey: true })
      expect(input).toHaveFocus()
    }
    const history = screen.getByRole("button", { name: "History" })
    history.focus()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(history).toHaveFocus()
  })

  it("focuses only the clicked connected SSH terminal, including a repeated pointer click", async () => {
    const snapshot = workspaceSnapshotWithTwoSessions(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], snapshot))
    render(<App />)
    await waitFor(() => expect(workspace().sessions.filter(s => s.state === "connected")).toHaveLength(2))
    const button = screen.getByRole("button", { name: "SSH G11 copy" })
    const target = terminalHarness.surfaces.get(snapshot.sessions[1].sessionId)!
    for (const count of [1, 2]) {
      button.focus()
      fireEvent.click(button, { detail: 1 })
      await waitFor(() => expect(target.focus).toHaveBeenCalledTimes(count))
    }
    expect(terminalHarness.surfaces.get(snapshot.sessions[0].sessionId)!.focus).not.toHaveBeenCalled()
  })

  it("drops pending clicks when focus moves or the channel disconnects", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    const sessionId = workspace().activeSessionId!
    const target = terminalHarness.surfaces.get(sessionId)!
    const button = screen.getByRole("button", { name: "SSH G11" })
    const history = screen.getByRole("button", { name: "History" })
    // Supersede the click before React commits the new pane.
    button.focus()
    act(() => {
      fireEvent.click(button, { detail: 1 })
      history.focus()
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(history).toHaveFocus()
    expect(target.focus).not.toHaveBeenCalled()
    button.focus()
    act(() => {
      fireEvent.click(button, { detail: 1 })
      sessionListener!({ kind: "state", sessionId, connectionId: "connection-1", channelGeneration: 1, state: "disconnected", reason: "cancelled" })
    })
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("disconnected"))
    fireEvent.click(button, { detail: 1 })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(target.focus).not.toHaveBeenCalled()
  })

  it("keeps keyboard, menu and palette focus instead of redirecting input to SSH", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    const button = screen.getByRole("button", { name: "SSH G11" })
    const target = terminalHarness.surfaces.get(workspace().activeSessionId!)!
    button.focus()
    fireEvent.click(button, { detail: 0 })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(button).toHaveFocus()
    expect(target.focus).not.toHaveBeenCalled()
    fireEvent.contextMenu(button)
    const menu = await screen.findByRole("menu")
    expect(menu).toHaveFocus()
    fireEvent.keyDown(menu, { key: "Escape" })
    act(() => {
      fireEvent.click(button, { detail: 1 })
      openPaletteShortcut()
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.getByRole("searchbox", { name: "Search commands" })).toHaveFocus()
    expect(target.focus).not.toHaveBeenCalled()
  })

  it("opens native settings without navigating away from a live terminal", async () => {
    const openSettings = vi.fn(async () => undefined)
    Object.assign(bridge.app, { openSettings })
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)
    const active = await screen.findByRole("button", { name: "SSH G11" })
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    expect(openSettings).toHaveBeenCalledWith("settings")
    expect(window.open).not.toHaveBeenCalled()
    expect(active).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull()
    expect(screen.getByTestId("terminal-workspace-mock")).toBeVisible()
    expect(bridge.sessions.close).not.toHaveBeenCalled()
  })

  it("opens a settings-only renderer without hydrating or saving a workspace", async () => {
    Object.assign(bridge.app, { settingsPage: "trust" })
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)
    await screen.findByRole("heading", { name: "Trust" })
    await waitFor(() => expect(bridge.hostKeys.list).toHaveBeenCalled())
    expect(document.querySelector(".sidebar, .workspace-stage")).toBeNull()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.workspace.save).not.toHaveBeenCalled()
  })

  it("persists a host theme override only after the Host saves", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    render(<App />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit Host" }))
    fireEvent.change(screen.getByLabelText("Host theme"), { target: { value: "forest" } })
    expect(bridge.settings.update).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(bridge.hosts.save).toHaveBeenCalled())
    await waitFor(() => expect(bridge.settings.update).toHaveBeenCalledWith({ hostThemeOverrides: { [host.id]: "forest" } }))
  })
  it("does not restore cleared History from a stale list response", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    let resolveList!: (items: ConnectionHistoryItem[]) => void
    bridge.history.list.mockReturnValueOnce(new Promise((resolve) => { resolveList = resolve }))
    render(<App />)
    fireEvent.click(await screen.findByRole("button", { name: "History" }))
    await waitFor(() => expect(bridge.history.list).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole("button", { name: "Clear history" }))
    await waitFor(() => expect(bridge.history.clear).toHaveBeenCalledOnce())
    await act(async () => resolveList([{ id: "old", hostId: host.id, connectedAt: "2026-10-27T00:00:00Z", durationMs: 99_000, outcome: "connected", timingVersion: 1 }]))
    expect(document.querySelectorAll(".history-row")).toHaveLength(0)
  })

  it("refreshes visible History without overlapping reads and stops after navigation", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    let resolveList!: (items: ConnectionHistoryItem[]) => void
    bridge.history.list.mockReturnValueOnce(new Promise((resolve) => { resolveList = resolve }))
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const view = render(<App />)
    try {
      fireEvent.click(await screen.findByRole("button", { name: "History" }))
      await waitFor(() => expect(bridge.history.list).toHaveBeenCalledOnce())
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      expect(bridge.history.list).toHaveBeenCalledOnce()
      await act(async () => resolveList([]))
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(bridge.history.list).toHaveBeenCalledTimes(2)
      fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      expect(bridge.history.list).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })
  it("keeps Sidebar and Workspace as app-shell siblings with chrome and resize inside Workspace", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], undefined))
    const { container } = render(<App />)

    await waitFor(() => expect(bridge.bootstrap.load).toHaveBeenCalledTimes(1))

    const shell = container.querySelector(".app-shell")!
    const sidebar = shell.querySelector(":scope > .sidebar")
    const workspace = shell.querySelector(":scope > .workspace")
    expect(sidebar).toBeInTheDocument()
    expect(workspace).toBeInTheDocument()
    expect(shell.querySelector(":scope > .app-content")).toBeNull()
    expect(workspace?.querySelector(":scope > .window-chrome")).toBeInTheDocument()
    expect(workspace?.querySelector(":scope > .workspace-resize-handle")).toBeInTheDocument()
    expect(sidebar?.querySelector(".workspace-resize-handle")).toBeNull()
  })

  it("opens the command palette from the exact global shortcut", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], undefined))
    render(<App />)

    await waitFor(() => expect(bridge.bootstrap.load).toHaveBeenCalledTimes(1))
    const event = new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })
    const preventDefault = vi.spyOn(event, "preventDefault")
    window.dispatchEvent(event)

    expect(preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Command Palette" })).toBeInTheDocument())
  })

  it("opens the command palette from an exact shortcut targeted at the xterm helper textarea", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const helper = document.querySelector(".terminal-surface .xterm-helper-textarea") as HTMLTextAreaElement
    helper.focus()
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "p", ctrlKey: true, shiftKey: true })
    const preventDefault = vi.spyOn(event, "preventDefault")
    helper.dispatchEvent(event)

    expect(preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Command Palette" })).toBeInTheDocument())
  })

  it("opens Search from the exact global shortcut targeted at the xterm helper textarea", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const helper = document.querySelector(".terminal-surface .xterm-helper-textarea") as HTMLTextAreaElement
    helper.focus()
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "f", ctrlKey: true, shiftKey: true })
    const preventDefault = vi.spyOn(event, "preventDefault")
    helper.dispatchEvent(event)

    expect(preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search terminal output" })).toHaveFocus())
  })

  it("returns Search focus to the active terminal after Escape", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(sessionId)).toBeDefined())
    const surface = terminalHarness.surfaces.get(sessionId)!
    openSearchShortcut()
    const searchbox = await screen.findByRole("searchbox", { name: "Search terminal output" })
    expect(searchbox).toHaveFocus()

    fireEvent.keyDown(searchbox, { key: "Escape" })

    await waitFor(() => expect(screen.queryByRole("search", { name: "Search terminal" })).not.toBeInTheDocument())
    expect(surface.focus).toHaveBeenCalledTimes(1)
  })

  it("activates the terminal before showing search from a non-terminal view", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    fireEvent.click(screen.getByRole("button", { name: "History" }))
    expect(screen.getByRole("heading", { name: "History" })).toBeInTheDocument()

    openSearchShortcut()

    const terminalHost = screen.getByTestId("terminal-workspace-mock").closest(".terminal-workspace-host") as HTMLElement
    await waitFor(() => expect(terminalHost).not.toHaveAttribute("hidden"))
    expect(screen.getByRole("search", { name: "Search terminal" })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "History" })).not.toBeInTheDocument()
  })

  it("closes Search when navigating away from the terminal destination", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    openSearchShortcut()
    expect(screen.getByRole("search", { name: "Search terminal" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "History" }))
    expect(screen.queryByRole("search", { name: "Search terminal" })).not.toBeInTheDocument()
    expect(document.querySelector(".terminal-search-overlay")).toBeNull()
  })

  it("restores Escape focus to the unchanged active terminal", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(sessionId)).toBeDefined())
    const surface = terminalHarness.surfaces.get(sessionId)!
    openPaletteShortcut()
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search commands" }), { key: "Escape" })

    expect(surface.focus).toHaveBeenCalledTimes(1)
  })

  it("routes the session context forwarding action to the Host-local destination", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.ports.listForHost.mockResolvedValue([])
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sshSessionId = workspace().sessions[0].id
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Port forwarding" }))

    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(screen.getByRole("button", { name: "SSH G11" })).not.toHaveAttribute("aria-current")
    expect(workspace().activeSessionId).toBe(sshSessionId)
    expect(workspace().sessions.find((session) => session.id === sshSessionId)).toMatchObject({ hostId: host.id, label: host.name })
    expect(bridge.ports.createProfile).not.toHaveBeenCalled()
    expect(bridge.ports.startProfile).not.toHaveBeenCalled()

    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Port forwarding" }))
    expect(bridge.ports.openWorkspace).toHaveBeenCalledOnce()
    expect(bridge.sftp.open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Port Forwarding" }))
    expect(screen.getByRole("heading", { name: "Port Forwarding" })).toBeVisible()
    openHostAction("G11, SSH, root", "Open Forwarding")
    expect(workspace().activeSessionId).toBe(sshSessionId)
    expect(workspace().sessions).toHaveLength(1)
  })

  it("does not send palette close to a remembered terminal behind PF", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)
    await screen.findByRole("button", { name: "SSH G11" })
    fireEvent.click(screen.getByRole("button", { name: "Port Forwarding" }))
    await screen.findByRole("heading", { name: "Port Forwarding" })
    openPaletteShortcut()
    const query = screen.getByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: "close session" } })
    await act(async () => { fireEvent.keyDown(query, { key: "Enter" }) })
    expect(workspace().sessions).toHaveLength(1)
    expect(bridge.sessions.close).not.toHaveBeenCalled()
  })

  it("starts with two idle pickers, shares Local across hosts and reuses independent host pages", async () => {
    const other = { ...host, id: "host-b", name: "G12" }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host, other], undefined))
    bridge.sftp.listLocal.mockResolvedValueOnce({ path: "/home/test/Desktop", entries: [
      { type: "directory", name: "docs", path: "/home/test/Desktop/docs" }
    ] }).mockResolvedValue({ path: "/home/test/Desktop/docs", entries: [] })
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    expect(bridge.sftp.listLocal).not.toHaveBeenCalled()
    const sftp = screen.getByRole("button", { name: "SFTP" })
    fireEvent.click(sftp)
    expect(bridge.sftp.listLocal).not.toHaveBeenCalled()
    expect(screen.getAllByRole("button", { name: /pane source: Select a host/i })).toHaveLength(2)
    expect(screen.queryByRole("row")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /^Left pane source:/ }))
    fireEvent.click(screen.getByRole("option", { name: "Local" }))
    expect(screen.getByRole("heading", { name: "Local" })).toBeVisible()
    fireEvent.doubleClick(await screen.findByRole("row", { name: /docs/ }))
    fireEvent.click(screen.getByRole("switch", { name: "Local: Show hidden files" }))
    fireEvent.change(screen.getByRole("searchbox", { name: /Local.*Search files/ }), { target: { value: "log" } })
    fireEvent.click(screen.getByRole("button", { name: /^Right pane source:/ }))
    expect(screen.getByRole("option", { name: "Local" })).toHaveAttribute("aria-disabled", "true")
    expect(bridge.sftp.open).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Filter hosts" }), { key: "Enter" })
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalledWith(expect.any(String), "."))
    const first = bridge.sftp.open.mock.calls[0][0]
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    fireEvent.click(sftp)
    fireEvent.click(screen.getByRole("button", { name: "Right pane source: G11" }))
    fireEvent.click(screen.getByRole("option", { name: /G12/ }))
    await waitFor(() => expect(bridge.sftp.open).toHaveBeenLastCalledWith(expect.any(String), other.id))
    expect(screen.getByRole("button", { name: "docs" })).toHaveAttribute("aria-current", "location")
    expect(screen.getByRole("searchbox", { name: /Local.*Search files/ })).toHaveValue("log")
    expect(screen.getByRole("switch", { name: "Local: Show hidden files" })).toBeChecked()
    openHostAction("G11, SSH, root", "Open SFTP")
    expect(screen.getByRole("heading", { name: "G11" }).closest(".session-content-host")).toHaveAttribute("data-session-id", first)
    expect(bridge.sftp.open).toHaveBeenCalledTimes(2)
    expect(bridge.sftp.close).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(document.querySelectorAll(".session-activate-button")).toHaveLength(0)
  })

  it("routes external drops to the actual standalone remote pane, independent of focus", async () => {
    const other = { ...host, id: "host-b", name: "G12" }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host, other], undefined))
    bridge.sftp.list.mockImplementation(async workspaceId => ({ workspaceId, path: "/srv", entries: [
      { type: "directory" as const, name: "target", path: "/srv/target" }
    ] }))
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    fireEvent.click(screen.getByRole("button", { name: "SFTP" }))
    for (const [side, name] of [["Right", "G11"], ["Left", "G12"]]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${side} pane source:`) }))
      fireEvent.click(screen.getByRole("option", { name: new RegExp(name) }))
      const pane = screen.getByRole("heading", { name }).closest("section")!
      await within(pane).findByRole("row", { name: /target/ })
    }
    const [[right], [left]] = bridge.sftp.open.mock.calls
    const drop = (name: string) => {
      const pane = screen.getByRole("heading", { name }).closest("section")!
      fireEvent.drop(within(pane).getByRole("row", { name: /target/ }), { dataTransfer: {
        types: ["Files"], files: [new File([], name)], getData: () => ""
      } })
    }
    drop("G11")
    drop("G12")
    expect(bridge.sftp.chooseUpload.mock.calls).toEqual([[right, "/srv/target", "/external/G11"], [left, "/srv/target", "/external/G12"]])
  })

  it("browses This PC without making a virtual location a download path or changing the remote", async () => {
    bridge.app.platform = "win32"
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.sftp.listLocal.mockImplementation(async (path, view) => {
      if (view === "computer") return { path: "", entries: [], locations: [
        { kind: "downloads" as const, path: "Z:\\Inbox" }, { kind: "drive" as const, path: "D:\\", label: "Data" }
      ] }
      if (path === "Z:\\Inbox") throw new Error("Disconnected drive")
      return { path: path ?? "C:\\Users\\Test\\Desktop", entries: path === "D:\\" ? [{ type: "directory" as const, name: "Projects", path: "D:\\Projects" }] : [] }
    })
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    openHostAction("G11, SSH, root", "Open SFTP")
    const local = within(screen.getByRole("heading", { name: "Local" }).closest("section")!)
    fireEvent.click(await local.findByRole("button", { name: "Desktop" }))
    const input = local.getByRole("textbox") as HTMLInputElement
    expect(input.value).toBe("C:\\Users\\Test\\Desktop")
    expect(input.selectionEnd).toBe(input.value.length)
    fireEvent.keyDown(input, { key: "Escape" })
    expect(bridge.sftp.listLocal).toHaveBeenCalledTimes(1)
    fireEvent.click(local.getByRole("button", { name: "This PC" }))
    const downloads = await local.findByRole("button", { name: "Downloads" })
    const dataTransfer = { getData: () => JSON.stringify({ workspaceId: bridge.sftp.open.mock.calls[0][0], path: "/a", name: "a", kind: "file" }) }
    fireEvent.drop(downloads, { dataTransfer })
    fireEvent.click(downloads)
    await local.findByText("Disconnected drive")
    fireEvent.drop(local.getByRole("rowgroup"), { dataTransfer })
    expect(bridge.sftp.chooseDownload).not.toHaveBeenCalled()
    fireEvent.click(local.getByRole("button", { name: "This PC" }))
    await local.findByRole("button", { name: "Downloads" })
    fireEvent.change(local.getByRole("searchbox"), { target: { value: "D:" } })
    expect(local.queryByRole("button", { name: "Downloads" })).toBeNull()
    fireEvent.click(local.getByRole("button", { name: /Data/ }))
    const projects = await local.findByRole("row", { name: /Projects/ })
    fireEvent.drop(local.getByRole("rowgroup"), { dataTransfer })
    expect(bridge.sftp.chooseDownload).toHaveBeenCalledWith(bridge.sftp.open.mock.calls[0][0], "/a", "a", "D:\\")
    fireEvent.doubleClick(projects)
    fireEvent.click(await local.findByRole("button", { name: "Projects" }))
    expect(local.getByRole("textbox")).toHaveValue("D:\\Projects")
    fireEvent.keyDown(local.getByRole("textbox"), { key: "Escape" })
    fireEvent.click(local.getByRole("button", { name: "D:" }))
    const firstRow = await local.findByRole("row", { name: /Projects/ })
    fireEvent.click(firstRow)
    await waitFor(() => expect(firstRow).toHaveAttribute("aria-selected", "true"))
    fireEvent.click(local.getByRole("button", { name: "Parent folder" }))
    await local.findByRole("button", { name: "Downloads" })
    expect(bridge.sftp.listLocal).toHaveBeenLastCalledWith(undefined, "computer")
    fireEvent.click(local.getByRole("button", { name: /Data/ }))
    expect(await local.findByRole("row", { name: /Projects/ })).toHaveAttribute("aria-selected", "false")
    expect(bridge.sftp.list).toHaveBeenCalledTimes(1)
    expect(bridge.sftp.close).not.toHaveBeenCalled()
  })

  it("ignores a slow desktop response after opening This PC", async () => {
    bridge.app.platform = "win32"
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    let finishDesktop!: () => void
    bridge.sftp.listLocal.mockImplementationOnce(() => new Promise(resolve => {
      finishDesktop = () => resolve({ path: "C:\\Desktop", entries: [] })
    })).mockResolvedValueOnce({ path: "", entries: [], locations: [{ kind: "drive", path: "F:\\" }] })
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    openHostAction("G11, SSH, root", "Open SFTP")
    fireEvent.click(await screen.findByRole("button", { name: "This PC" }))
    await screen.findByRole("button", { name: "F:" })
    await act(async () => finishDesktop())
    expect(screen.getByRole("button", { name: "F:" })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Desktop" })).toBeNull()
  })

  it("searches standalone names literally and formats calendar dates without changing sort order", async () => {
    const year = new Date().getFullYear()
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.sftp.list.mockResolvedValue({ workspaceId: "sftp", path: "/", entries: [
      { type: "file", path: "/Pro.pro", name: "Pro.pro", modifiedAt: new Date(year, 9, 21, 9, 28, 15).toISOString() },
      { type: "directory", path: "/backup", name: "backup", modifiedAt: new Date(year - 1, 9, 21, 18, 5).toISOString() },
      { type: "file", path: "/unknown", name: "unknown", modifiedAt: "invalid" }
    ] })
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    fireEvent.click(screen.getByRole("button", { name: "SFTP" }))
    fireEvent.click(screen.getByRole("button", { name: /^Right pane source:/ }))
    fireEvent.click(screen.getByRole("option", { name: /G11/ }))
    await screen.findByText("Pro.pro")
    expect(bridge.sftp.listLocal).not.toHaveBeenCalled()
    expect(screen.getByTitle(`${year}-10-21 09:28:15`)).toHaveTextContent("Oct 21 09:28")
    expect(screen.getByTitle(`${year - 1}-10-21 18:05:00`)).toHaveTextContent(`Oct 21 ${year - 1}`)
    expect(screen.getByText("unknown").closest(".sftp-file-row")?.querySelector(".sftp-file-meta")).toHaveTextContent("-")
    fireEvent.click(screen.getByRole("button", { name: "Date Modified" }))
    const rows = () => Array.from(document.querySelectorAll(".sftp-file-row"), row => row.getAttribute("data-entry-path"))
    expect(rows()).toEqual(["/backup", "/Pro.pro", "/unknown"])
    const query = screen.getByRole("searchbox", { name: /G11.*Search files/ })
    fireEvent.change(query, { target: { value: "PRO" } })
    expect(rows()).toEqual(["/Pro.pro"])
    expect(Array.from(document.querySelectorAll(".sftp-file-name strong"), node => node.textContent)).toEqual(["Pro", "pro"])
    fireEvent.click(screen.getByRole("button", { name: /^Left pane source:/ }))
    fireEvent.click(screen.getByRole("option", { name: "Local" }))
    const local = screen.getByRole("searchbox", { name: /Local.*Search files/ })
    fireEvent.change(local, { target: { value: "other" } })
    expect(query).toHaveValue("PRO")
    fireEvent.change(query, { target: { value: "." } })
    expect(rows()).toEqual(["/Pro.pro"])
    fireEvent.keyDown(query, { key: "Escape" })
    expect(rows()).toHaveLength(3)
    fireEvent.click(screen.getByRole("button", { name: /Local.*Clear search/ }))
    expect(local).toHaveValue("")
    expect(local).toHaveFocus()
    expect(bridge.sftp.list).toHaveBeenCalledTimes(1)
  })

  it("refreshes only the current directory and preserves hidden matches, query and sort while busy", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    const entry = (name: string) => ({ name, path: `/dir/${name}`, type: 'file' as const })
    const listing = { workspaceId: 'sftp', path: '/dir', entries: [entry('app.log')] }
    const pending = deferred<typeof listing>()
    bridge.sftp.list.mockResolvedValueOnce(listing).mockReturnValueOnce(pending.promise)
    render(<App />)
    await screen.findByRole('button', { name: 'G11, SSH, root' })
    openHostAction('G11, SSH, root', 'Open SFTP')
    await screen.findByText('app.log')
    const pane = within(screen.getByRole('region', { name: 'G11' }))
    const reload = pane.getByRole('button', { name: 'G11: Refresh' })
    const query = pane.getByRole('searchbox')
    const toggle = pane.getByRole('switch')
    fireEvent.click(toggle)
    fireEvent.click(pane.getByRole('button', { name: 'Name' }))
    fireEvent.change(query, { target: { value: 'log' } })
    const localReads = bridge.sftp.listLocal.mock.calls.length
    expect(bridge.sftp.open).toHaveBeenCalledExactlyOnceWith(expect.any(String), host.id)
    fireEvent.click(reload)
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenLastCalledWith(bridge.sftp.list.mock.calls[0][0], '/dir'))
    expect(bridge.sftp.open).toHaveBeenLastCalledWith(bridge.sftp.list.mock.calls[0][0], host.id, 'refresh')
    expect(reload).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(reload)
    await act(async () => pending.resolve({ ...listing, entries: [entry('.new.log'), entry('other.txt')] }))
    expect(bridge.sftp.list).toHaveBeenCalledTimes(2)
    expect(bridge.sftp.listLocal).toHaveBeenCalledTimes(localReads)
    expect(query).toHaveValue('log')
    expect(toggle).toBeChecked()
    expect(pane.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'descending')
    expect(pane.getByTitle('.new.log')).toBeVisible()
    expect(pane.queryByText('other.txt')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Local: Refresh' }))
    await waitFor(() => expect(bridge.sftp.listLocal).toHaveBeenCalledTimes(localReads + 1))
    expect(bridge.sftp.list).toHaveBeenCalledTimes(2)
  })

  it("switches both standalone panes independently and keeps the opposite remote alive", async () => {
    const other = { ...host, id: "host-b", name: "G12" }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host, other], undefined))
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    fireEvent.click(screen.getByRole("button", { name: "SFTP" }))
    const source = (side: string) => screen.getByRole("button", { name: new RegExp(`^${side} pane source:`) })
    const choose = (side: string, name: string) => {
      fireEvent.click(source(side))
      fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${name}`) }))
    }
    fireEvent.click(source("Left"))
    const search = screen.getByRole("combobox", { name: "Filter hosts" })
    fireEvent.change(search, { target: { value: "no-such-host" } })
    expect(screen.getByText("No matching hosts")).toBeVisible()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(source("Left")).toHaveFocus()
    expect(bridge.sftp.open).not.toHaveBeenCalled()
    fireEvent.click(source("Left"))
    const filter = screen.getByRole("combobox", { name: "Filter hosts" })
    fireEvent.change(filter, { target: { value: host.name } })
    fireEvent.keyDown(filter, { key: "Enter" })
    await waitFor(() => expect(bridge.sftp.open).toHaveBeenCalledWith(expect.any(String), host.id))
    const first = bridge.sftp.open.mock.calls[0][0]
    choose("Right", other.name)
    await waitFor(() => expect(bridge.sftp.open).toHaveBeenCalledWith(expect.any(String), other.id))
    const second = bridge.sftp.open.mock.calls[1][0]
    expect(first).not.toBe(second)
    expect(screen.queryByRole("heading", { name: "Local" })).toBeNull()
    expect(screen.getByRole("heading", { name: "G11" })).toBeVisible()
    expect(screen.getByRole("heading", { name: "G12" })).toBeVisible()
    fireEvent.focus(source("Left"))
    openPaletteShortcut()
    const query = screen.getByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: "Duplicate in a new window" } })
    await act(async () => { fireEvent.keyDown(query, { key: "Enter" }) })
    expect(bridge.sessions.duplicateInNewWindow).toHaveBeenCalledWith(expect.objectContaining({ hostId: host.id, kind: "sftp" }))
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    fireEvent.click(screen.getByRole("button", { name: "SFTP" }))
    expect(source("Left")).toHaveTextContent(host.name)
    expect(source("Right")).toHaveTextContent(other.name)
    expect(bridge.sftp.listLocal).not.toHaveBeenCalled()
    fireEvent.click(source("Left"))
    const lookup = screen.getByRole("combobox", { name: "Filter hosts" })
    fireEvent.change(lookup, { target: { value: other.name } })
    const blocked = screen.getByRole("option", { name: /G12/ })
    expect(blocked).toHaveAttribute("aria-disabled", "true")
    fireEvent.click(blocked)
    fireEvent.keyDown(lookup, { key: "ArrowDown" })
    fireEvent.keyDown(lookup, { key: "Enter" })
    expect(lookup).toBeVisible()
    fireEvent.keyDown(lookup, { key: "Escape" })
    expect(source("Right")).toHaveTextContent(other.name)
    expect(source("Left")).toHaveTextContent(host.name)
    expect(bridge.sftp.open).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("button", { name: "Close SFTP" })).toBeNull()
    expect(screen.queryByRole("checkbox", { name: "Verify SHA-256" })).toBeNull()
    fireEvent.focus(source("Right"))
    await runSessionCommand("Close session")
    await waitFor(() => expect(bridge.sftp.close).toHaveBeenCalledExactlyOnceWith(second))
    expect(source("Right")).toHaveTextContent(/Select a host/i)
    expect(source("Left")).toHaveTextContent(host.name)
    choose("Right", "Local")
    expect(screen.getByRole("heading", { name: "Local" })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Close local pane" })).toBeNull()
    expect(screen.queryByRole("button", { name: "This PC" })).toBeNull()
    choose("Right", other.name)
    expect(source("Right")).toHaveTextContent(other.name)
    expect(bridge.sftp.close).not.toHaveBeenCalledWith(first)
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("opens host forwarding from the active terminal toolbar", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)
    await screen.findByRole("button", { name: "Open SFTP" })
    fireEvent.click(screen.getByRole("button", { name: "Open Forwarding" }))
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(bridge.sessions.close).not.toHaveBeenCalled()
    expect(bridge.sftp.open).not.toHaveBeenCalled()
  })

  it("opens files inside the issuing SSH entry without adding a sidebar row", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Open SFTP" }))

    await waitFor(() => expect(screen.getByRole("heading", { name: "G11" })).toBeInTheDocument())
    const ssh = screen.getByRole("button", { name: "SSH G11" })
    expect(ssh).toHaveAttribute("aria-current", "page")
    expect(screen.getByRole("button", { name: "SFTP" })).not.toHaveAttribute("aria-current")
    expect(screen.queryByRole("button", { name: "SFTP G11" })).toBeNull()
    expect(document.querySelector(".sftp-route-breadcrumb")).toBeNull()
    expect(workspace().activeSessionId).toBe(ssh.getAttribute("data-session-id"))
    await waitFor(() => expect(bridge.sftp.open).toHaveBeenCalledWith(expect.any(String), host.id, {
      sessionId: workspace().activeSessionId, channelGeneration: 1
    }))
    expect(bridge.sftp.open.mock.calls[0][0]).not.toBe(workspace().activeSessionId)
    expect(screen.getByRole("heading", { name: "Local" })).toBeInTheDocument()
    expect(document.querySelectorAll(".sftp-file-pane")).toHaveLength(2)
    expect(screen.queryByRole("button", { name: "Filter" })).toBeNull()
    expect(screen.getAllByRole("searchbox", { name: /Search files/ })).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: /: Refresh$/ })).toHaveLength(2)
    expect(screen.getByRole("main")).toHaveAttribute("data-active-view", "sftp")
  })

  it("uses the clicked PTY for Open SFTP without OSC 7 and remembers its directory on Show SFTP", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.sftp.open.mockImplementationOnce(async (workspaceId, hostId) => ({
      workspaceId, hostId, state: "ready" as const, path: "/", initialDirectory: "/opt/current"
    }))
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    const ssh = screen.getByRole("button", { name: "SSH G11" })
    fireEvent.contextMenu(ssh)
    fireEvent.click(screen.getByRole("menuitem", { name: "Open SFTP" }))
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalledWith(expect.any(String), "/opt/current"))
    expect(bridge.sftp.open).toHaveBeenCalledWith(expect.any(String), host.id, {
      sessionId: workspace().sessions[0].id, channelGeneration: 1
    })
    fireEvent.click(ssh)
    fireEvent.click(screen.getByRole("button", { name: "Show SFTP" }))
    expect(bridge.sftp.open).toHaveBeenCalledTimes(1)
    expect(bridge.sftp.list).toHaveBeenCalledTimes(1)
  })

  it("explains an unavailable PTY path and does not redirect failed directory reads to home", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.sftp.open.mockImplementationOnce(async (workspaceId, hostId) => ({
      workspaceId, hostId, state: "ready" as const, path: "/", initialDirectory: "/private"
    }))
    bridge.sftp.list.mockRejectedValueOnce(new Error("Permission denied"))
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    fireEvent.click(screen.getByRole("button", { name: "Open SFTP" }))
    const home = await screen.findByRole("button", { name: "Open login home directory" })
    expect(bridge.sftp.list).toHaveBeenCalledExactlyOnceWith(expect.any(String), "/private")
    fireEvent.click(home)
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenLastCalledWith(expect.any(String), "."))
    expect(bridge.sftp.open.mock.calls.at(-1)).toHaveLength(2)
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close SFTP" }))
    fireEvent.click(await screen.findByRole("button", { name: "Open SFTP" }))
    expect(await screen.findByText("Terminal path unavailable. Opened login home.")).toBeVisible()
  })

  it("matches the title bar to the active terminal and attached files without leaking the host theme to Hosts", async () => {
    const snapshot = bootstrapSnapshot([host], workspaceSnapshot(host.id))
    snapshot.settings.value = { ...snapshot.settings.value!, hostThemeOverrides: { [host.id]: "forest" } }
    bridge.bootstrap.load.mockResolvedValue(snapshot)
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    const chrome = document.querySelector(".workspace > .window-chrome")
    expect(chrome).toHaveAttribute("data-theme", "forest")
    fireEvent.click(screen.getByRole("button", { name: "Open SFTP" }))
    await screen.findByRole("button", { name: "Show Terminal" })
    expect(chrome).toHaveAttribute("data-theme", "forest")
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    expect(chrome).not.toHaveAttribute("data-theme")
  })

  it("switches views without reopening SFTP and samples the PTY directory again only after explicit close", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    terminalHarness.controller.remoteDirectory.mockReturnValueOnce("/opt/rocker").mockReturnValueOnce("/var/log")
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    const ssh = screen.getByRole("button", { name: "SSH G11" })
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
    click("Open SFTP")
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalledWith(expect.any(String), "/opt/rocker"))
    expect(bridge.sftp.open.mock.calls[0]).toHaveLength(2)
    const id = bridge.sftp.list.mock.calls[0][0]
    fireEvent.click(ssh)
    expect(screen.getByRole("main")).not.toHaveAttribute("data-active-view", "sftp")
    click("Show SFTP")
    fireEvent.contextMenu(ssh)
    fireEvent.click(screen.getByRole("menuitem", { name: "Show Terminal" }))
    fireEvent.contextMenu(ssh)
    fireEvent.click(screen.getByRole("menuitem", { name: "Show SFTP" }))
    expect(bridge.sftp.list).toHaveBeenCalledTimes(1)
    expect(bridge.sftp.open).toHaveBeenCalledTimes(1)
    expect(terminalHarness.controller.remoteDirectory).toHaveBeenCalledTimes(1)
    fireEvent.contextMenu(ssh)
    fireEvent.click(screen.getByRole("menuitem", { name: "Close SFTP" }))
    await screen.findByRole("button", { name: "Open SFTP" })
    expect(bridge.sftp.close).toHaveBeenCalledExactlyOnceWith(id)
    click("Open SFTP")
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenLastCalledWith(expect.not.stringMatching(id), "/var/log"))
    expect(bridge.sessions.close).not.toHaveBeenCalled()
    expect(bridge.sessions.open).toHaveBeenCalledTimes(1)
  })

  it("keeps the two file views of duplicate PTYs separate, including errors and explicit home fallback", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
    terminalHarness.controller.remoteDirectory.mockReturnValueOnce("/opt/rocker").mockReturnValueOnce("/var/log")
    render(<App />)
    await waitFor(() => expect(workspace().sessions.map(item => item.state)).toEqual(["connected", "connected"]))
    const showFiles = (name: string) => {
      fireEvent.contextMenu(screen.getByRole("button", { name }))
      fireEvent.click(screen.getByRole("menuitem", { name: "Open SFTP" }))
    }
    showFiles("SSH G11")
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalledWith(expect.any(String), "/opt/rocker"))
    const first = bridge.sftp.list.mock.calls[0][0]
    bridge.sftp.list.mockRejectedValueOnce(new Error("Permission denied"))
    showFiles("SSH G11 copy")
    const home = await screen.findByRole("button", { name: "Open login home directory" })
    expect(screen.getByText("Permission denied")).toBeVisible()
    const second = bridge.sftp.list.mock.calls[1][0]
    expect(first).not.toEqual(second)
    expect(bridge.sftp.list).toHaveBeenLastCalledWith(second, "/var/log")
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    expect(screen.getByRole("menuitem", { name: "Show SFTP" })).toBeEnabled()
    fireEvent.click(screen.getByRole("menuitem", { name: "Close SFTP" }))
    await waitFor(() => expect(bridge.sftp.close).toHaveBeenCalledExactlyOnceWith(first))
    expect(home).toBeVisible()
    fireEvent.click(home)
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenLastCalledWith(second, "."))
    expect(bridge.sessions.open).toHaveBeenCalledTimes(2)
    expect(bridge.sftp.close).not.toHaveBeenCalledWith(second)
  })

  it("allows cancelling an attached SFTP close and never cancels background tasks on confirmation", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    try {
      render(<App />)
      const ssh = await screen.findByRole("button", { name: "SSH G11" })
      fireEvent.click(screen.getByRole("button", { name: "Open SFTP" }))
      await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalled())
      const workspaceId = bridge.sftp.list.mock.calls[0][0]
      bridge.sftp.listTransfers.mockResolvedValue([{
        id: "queued", workspaceId, hostId: host.id, direction: "download", name: "a", remotePath: "/a",
        status: "queued", bytesTransferred: 0, totalBytes: 100, attempt: 1,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      }])
      const close = () => {
        fireEvent.contextMenu(ssh)
        fireEvent.click(screen.getByRole("menuitem", { name: "Close SFTP" }))
      }
      close()
      await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/continue in the background/)))
      expect(bridge.sftp.close).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Show Terminal" })).toBeVisible()
      close()
      await screen.findByRole("button", { name: "Open SFTP" })
      expect(bridge.sftp.close).toHaveBeenCalledExactlyOnceWith(workspaceId)
      expect(bridge.sftp.cancelTransfer).not.toHaveBeenCalled()
      expect(bridge.sessions.close).not.toHaveBeenCalled()
    } finally { confirm.mockRestore() }
  })

  it("keeps SSH unread and transfer progress independent, and protects both files and forwarding on close", async () => {
    const saved = workspaceSnapshotWithTwoSessions(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], saved))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    try {
      render(<App />)
      const ssh = await screen.findByRole("button", { name: "SSH G11" })
      const other = screen.getByRole("button", { name: "SSH G11 copy" })
      fireEvent.contextMenu(ssh)
      fireEvent.click(screen.getByRole("menuitem", { name: "Open SFTP" }))
      await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalled())
      const workspaceId = bridge.sftp.list.mock.calls[0][0]
      const task: SftpTransferTask = {
        id: "one", workspaceId, hostId: host.id, direction: "download", name: "a", remotePath: "/a",
        status: "running", bytesTransferred: 42, totalBytes: 100, attempt: 1,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      }
      bridge.sftp.listTransfers.mockResolvedValue([task])
      act(() => {
        sftpListener!({ kind: "transfer", task })
        sessionListener!({ kind: "output", packet: { sessionId: saved.activeSessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(65) } })
      })
      expect(ssh).toHaveAttribute("aria-description", "New activity, SFTP: Downloading 42%")
      expect(other).not.toHaveAttribute("aria-description")
      fireEvent.click(ssh)
      expect(ssh.querySelector(".session-activity-dot")).toBeNull()
      expect(ssh.querySelector(".session-transfer-ring")).toHaveAttribute("data-state", "download")
      fireEvent.click(screen.getByRole("button", { name: "Close G11" }))
      await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/separate SFTP entry.*Port Forwarding/s)))
      expect(ssh).toHaveAttribute("aria-current", "page")
      expect(bridge.sessions.close).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole("button", { name: "Close G11" }))
      const detached = await screen.findByRole("button", { name: "SFTP G11" })
      expect(detached).toHaveAttribute("data-session-id", workspaceId)
      expect(detached).toHaveAttribute("aria-description", "SFTP: Downloading 42%")
      expect(bridge.sessions.close).toHaveBeenCalledExactlyOnceWith(saved.activeSessionId)
      expect(bridge.sftp.cancelTransfer).not.toHaveBeenCalled()
      expect(bridge.sftp.close).not.toHaveBeenCalled()
      expect(bridge.ports.stop).not.toHaveBeenCalled()
    } finally { confirm.mockRestore() }
  })

  it("duplicates SSH and SFTP with their context but has no PF row to duplicate", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    bridge.sftp.list.mockImplementation(async (workspaceId: string, path: string) => ({
      workspaceId,
      path: path === "." ? "/" : path,
      entries: path === "." || path === "/" ? [{ name: "etc", path: "/etc", type: "directory" as const }] : []
    }))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(workspace().sessions[0].state).toBe("connected"))
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate in a new window" }))
    expect(bridge.sessions.duplicateInNewWindow).toHaveBeenLastCalledWith({
      hostId: host.id,
      kind: "ssh",
      label: "G11"
    })

    openHostAction("G11, SSH, root", "Open SFTP")
    expect(screen.getByRole("button", { name: "SFTP" })).toHaveAttribute("aria-current", "page")
    const etcRow = await screen.findByRole("row", { name: /etc/ })
    fireEvent.doubleClick(etcRow)
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenLastCalledWith(expect.any(String), "/etc"))
    expect(screen.queryByRole("button", { name: "Duplicate in a new window" })).toBeNull()
    await runSessionCommand("Duplicate in a new window")
    expect(bridge.sessions.duplicateInNewWindow).toHaveBeenLastCalledWith({
      hostId: host.id,
      kind: "sftp",
      label: "G11",
      path: "/etc"
    })

    await openForwardingDetail("G11, SSH, root")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(bridge.sessions.duplicateInNewWindow).toHaveBeenCalledTimes(2)
  })

  it.each(["ssh", "sftp", "pf"] as const)("retains an early new-window %s launch until bootstrap completes", async (kind) => {
    const initial = deferred<AppBootstrapSnapshot>()
    bridge.bootstrap.load.mockReturnValue(initial.promise)
    bridge.hosts.list.mockResolvedValue([host])
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)
    await waitFor(() => expect(sessionLaunchListener).toBeTypeOf("function"))
    act(() => sessionLaunchListener!({ hostId: host.id, kind, label: "G11 copied", path: "/etc", profileId: "profile-1" }))
    expect(bridge.hosts.list).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    await act(async () => { initial.resolve(bootstrapSnapshot([host], undefined)) })
    if (kind === "pf") {
      expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
      expect(bridge.sessions.open).not.toHaveBeenCalled()
      expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
      return
    }
    await waitFor(() => expect(screen.getByRole("button", { name: kind === "sftp" ? "SFTP" : "SSH G11 copied" })).toHaveAttribute("aria-current", "page"))
    await waitFor(() => expect(bridge.workspace.save).toHaveBeenCalledWith(expect.objectContaining({ sessions: [expect.objectContaining({ ...(kind === "ssh" ? {} : { kind }), hostId: host.id, label: "G11 copied" })] })))
    if (kind === "ssh") await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledWith(expect.objectContaining({ hostId: host.id, forceNewConnection: true })))
    else expect(bridge.sessions.open).not.toHaveBeenCalled()
    if (kind === "sftp") await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalledWith(expect.any(String), "/etc"))
  })

  it("waits for initial restore admission before consuming a queued window launch", async () => {
    const admission = deferred<void>()
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.sessions.beginRestore.mockReturnValueOnce(admission.promise)
    bridge.hosts.list.mockResolvedValue([host])
    render(<App />)
    await waitFor(() => expect(bridge.sessions.beginRestore).toHaveBeenCalledOnce())
    act(() => sessionLaunchListener!({ hostId: host.id, kind: "ssh", label: "G11 copied" }))
    expect(bridge.hosts.list).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    await act(async () => { admission.resolve() })
    await waitFor(() => expect(screen.getByRole("button", { name: "SSH G11 copied" })).toHaveAttribute("aria-current", "page"))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(2))
    expect(workspace().sessions).toHaveLength(2)
  })

  it("drops an SSH launch when asynchronous preparation outlives its window", async () => {
    const hosts = deferred<HostProfile[]>()
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.hosts.list.mockReturnValue(hosts.promise)
    const view = render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    act(() => sessionLaunchListener!({ hostId: host.id, kind: "ssh" }))
    await waitFor(() => expect(bridge.hosts.list).toHaveBeenCalledOnce())
    view.unmount()
    await act(async () => hosts.resolve([host]))
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("retains a queued launch while security storage is blocked and runs it after recovery", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined, { hostKeys: { health: blockedHealth("hostKeys") } }))
    bridge.bootstrap.retry.mockResolvedValue({ hostKeys: { health: okHealth("hostKeys") } })
    bridge.hosts.list.mockResolvedValue([host])
    render(<App />)
    await screen.findByRole("button", { name: "Retry" })
    act(() => sessionLaunchListener!({ hostId: host.id, kind: "ssh", label: "G11 copied" }))
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.hosts.list).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "SSH G11 copied" })).toHaveAttribute("aria-current", "page"))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledOnce())
  })

  it("consumes mixed queued launches in order and reuses only the same-host PF and SFTP pages", async () => {
    const initial = deferred<AppBootstrapSnapshot>()
    bridge.bootstrap.load.mockReturnValue(initial.promise)
    bridge.hosts.list.mockResolvedValue([host])
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)
    await waitFor(() => expect(sessionLaunchListener).toBeTypeOf("function"))
    act(() => {
      for (const kind of ["ssh", "ssh", "sftp", "sftp", "pf", "pf"] as const) sessionLaunchListener!({ hostId: host.id, kind, label: `G11 ${kind}`, profileId: "profile-1" })
    })
    await act(async () => { initial.resolve(bootstrapSnapshot([host], undefined)) })
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(workspace().sessions.map(session => session.kind)).toEqual(["ssh", "ssh", "sftp"])
    expect(new Set(workspace().sessions.map(session => session.id)).size).toBe(3)
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(2))
    expect(bridge.ports.startProfile).not.toHaveBeenCalled()
  })

  it("drops a queued launch when its window unmounts before bootstrap completes", async () => {
    const initial = deferred<AppBootstrapSnapshot>()
    bridge.bootstrap.load.mockReturnValue(initial.promise)
    bridge.hosts.list.mockResolvedValue([host])
    const view = render(<App />)
    await waitFor(() => expect(sessionLaunchListener).toBeTypeOf("function"))
    const staleLaunch = sessionLaunchListener!
    act(() => staleLaunch({ hostId: host.id, kind: "ssh" }))
    view.unmount()
    await act(async () => { initial.resolve(bootstrapSnapshot([host], undefined)); staleLaunch({ hostId: host.id, kind: "sftp" }) })
    expect(bridge.hosts.list).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.sftp.open).not.toHaveBeenCalled()
  })

  it("opens type-specific workspaces from new-window launch requests", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.hosts.list.mockResolvedValue([host])
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    const openImplementation = bridge.sftp.open.getMockImplementation()!
    let releaseOpen!: () => void
    const openGate = new Promise<void>((resolve) => { releaseOpen = resolve })
    bridge.sftp.open.mockImplementationOnce(async (workspaceId, hostId) => {
      await openGate
      return openImplementation(workspaceId, hostId)
    })
    let releaseList!: () => void
    const listGate = new Promise<void>((resolve) => { releaseList = resolve })
    bridge.sftp.list.mockImplementationOnce(async (workspaceId, path) => {
      await listGate
      return {
        workspaceId,
        path,
        entries: [{ name: "config.txt", path: "/etc/config.txt", type: "file" }]
      }
    })

    await waitFor(() => expect(screen.getByRole("button", { name: "G11, SSH, root" })).toBeInTheDocument())
    await waitFor(() => expect(sessionLaunchListener).toBeTypeOf("function"))
    act(() => sessionLaunchListener!({ hostId: host.id, kind: "sftp", label: "G11 files", path: "/etc" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "G11" })).toBeInTheDocument())
    await waitFor(() => expect(bridge.sftp.open).toHaveBeenCalledOnce())
    releaseOpen()
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenCalledWith(expect.any(String), "/etc"))
    releaseList()
    expect(await screen.findByRole("row", { name: /config\.txt/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "etc" })).toHaveAttribute("aria-current", "location")

    await runSessionCommand("Close session")
    await screen.findByRole("button", { name: /^Right pane source: Select a host/i })

    act(() => sessionLaunchListener!({ hostId: host.id, kind: "pf", label: "G11 forward", profileId: "profile-1" }))
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
  })

  it("keeps the host name and host forwarding page when a named port rule opens a PF session", async () => {
    const portRow = forwardingRow()
    portRow.profile.name = "5174"
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.ports.listOverview.mockResolvedValue([portRow])
    bridge.ports.listForHost.mockResolvedValue([portRow])
    render(<App />)

    fireEvent.click(await screen.findByRole("button", { name: "Port Forwarding" }))
    fireEvent.click(await screen.findByRole("button", { name: "Details G11" }))
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(screen.getByText("5174")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Port Forwarding" }))
    expect(screen.getByRole("heading", { name: "Port Forwarding" })).toBeVisible()
  })

  it("restores a rule-backed PF session into its host forwarding details", async () => {
    const sessionId = "44444444-4444-4444-8444-444444444444"
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      maximized: false,
      activeSessionId: sessionId,
      sessions: [{ sessionId, hostId: host.id, label: "G11", kind: "pf", profileId: "profile-1" }]
    }))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(bridge.ports.openWorkspace).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("falls back to overview for a deleted legacy PF target even if its name was reused", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      maximized: false,
      activeSessionId: "removed-pf",
      sessions: [{ sessionId: "removed-pf", hostId: "old-id", label: host.name, kind: "pf" }]
    }))
    render(<App />)
    expect(await screen.findByText("Host unavailable")).toBeVisible()
    expect(screen.getByRole("heading", { name: "Port Forwarding" })).toBeVisible()
    expect(screen.queryByTitle("Switch host")).toBeNull()
    expect(bridge.ports.openWorkspace).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("removes a rule without affecting the surviving SSH selection", async () => {
    const sessionId = "44444444-4444-4444-8444-444444444444"
    const snapshot = workspaceSnapshot(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], {
      ...snapshot,
      activeSessionId: sessionId,
      sessions: [...snapshot.sessions, { sessionId, hostId: host.id, label: "G11", kind: "pf", profileId: "profile-1" }]
    }))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    await screen.findByTitle("Switch host")
    fireEvent.click(screen.getByRole("button", { name: "Port Forwarding" }))
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    try {
      fireEvent.click(await screen.findByRole("button", { name: "3000 G11" }))
      fireEvent.click(await screen.findByRole("button", { name: "Delete profile" }))
      await waitFor(() => expect(bridge.ports.removeProfile).toHaveBeenCalledWith("profile-1"))
      expect(workspace().sessions).toHaveLength(1)
      expect(workspace().activeSessionId).toBe(snapshot.activeSessionId)
      expect(workspace().sessions.some((session) => session.kind === "ssh")).toBe(true)
    } finally {
      confirm.mockRestore()
    }
  })

  it("opens Host forwarding details directly from a Host card", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.ports.listForHost.mockResolvedValue([])
    render(<App />)

    await waitFor(() => expect(screen.getByRole("button", { name: "G11, SSH, root" })).toBeInTheDocument())
    openHostAction("G11, SSH, root", "Open Forwarding")

    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.ports.openWorkspace).toHaveBeenCalledWith(expect.any(String), host.id)
    const pfId = bridge.ports.openWorkspace.mock.calls[0][0]
    const scan = await screen.findByRole("button", { name: "Scan remote services" })
    await waitFor(() => expect(scan).toBeEnabled())
    fireEvent.click(scan)
    await waitFor(() => expect(bridge.ports.scan).toHaveBeenCalledWith({ workspaceId: pfId }))
    const picker = within(await screen.findByRole("dialog", { name: "Remote services / G11" }))
    await picker.findByText("No remote services found")
    fireEvent.click(picker.getByRole("button", { name: "Close" }))
    expect(bridge.ports.closeWorkspace).not.toHaveBeenCalled()
    expect(bridge.ports.createProfile).not.toHaveBeenCalled()
    expect(bridge.ports.startProfile).not.toHaveBeenCalled()

    expect(bridge.ports.openWorkspace).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole("button", { name: "Forwarding overview" }))
    await waitFor(() => expect(bridge.ports.closeWorkspace).toHaveBeenCalledWith(pfId))
    expect(bridge.ports.stop).not.toHaveBeenCalled()
  })

  it("restores a Host-level PF session without treating it as SSH", async () => {
    const sessionId = "44444444-4444-4444-8444-444444444444"
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      maximized: false,
      activeSessionId: sessionId,
      sessions: [{ sessionId, hostId: host.id, label: host.name, kind: "pf" }]
    }))
    bridge.ports.listForHost.mockResolvedValue([])
    render(<App />)

    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(bridge.ports.openWorkspace).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("opens Host forwarding details from the global rule's detail action", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    bridge.ports.listForHost.mockResolvedValue([])
    render(<App />)

    fireEvent.click(await screen.findByRole("button", { name: "Port Forwarding" }))
    fireEvent.click(await screen.findByRole("button", { name: "Details G11" }))
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
  })

  it("keeps the host detail open when the last terminal closes", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Port forwarding" }))
    await screen.findByTitle("Switch host")
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
    expect(screen.getByTitle("Switch host")).toHaveTextContent("G11")
    expect(bridge.ports.closeWorkspace).not.toHaveBeenCalled()
    expect(bridge.ports.stop).not.toHaveBeenCalled()
  })

  it.each([
    ["hosts", "Hosts"],
    ["history", "History"],
    ["ports", "Port Forwarding"]
  ])("restores palette focus to the visible %s destination", async (queryValue, heading) => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(sessionId)).toBeDefined())
    const surface = terminalHarness.surfaces.get(sessionId)!
    openPaletteShortcut()
    const query = screen.getByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: queryValue } })
    fireEvent.keyDown(query, { key: "Enter" })

    await waitFor(() => expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId("workspace-stage")).toHaveFocus())
    expect(surface.focus).not.toHaveBeenCalled()
  })

  it("routes selected host actions through the typed bridge", async () => {
    const duplicate = { ...host, id: "host-copy", name: "G11 copy" }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.hosts.duplicate.mockResolvedValue(duplicate)
    bridge.hosts.setFavorite.mockResolvedValue({ ...host, favorite: true })
    bridge.hosts.remove.mockResolvedValue(undefined)
    const confirmation = vi.spyOn(window, "confirm").mockReturnValue(true)
    render(<App />)

    await waitFor(() => expect(screen.getByRole("button", { name: "G11, SSH, root" })).toBeInTheDocument())
    fireEvent.contextMenu(screen.getByRole("button", { name: "G11, SSH, root" }), { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate Host" }))
    await waitFor(() => expect(bridge.hosts.duplicate).toHaveBeenCalledWith(host.id))
    await waitFor(() => expect(screen.getByText("G11 copy")).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "G11 copy, SSH, root" })).toHaveAttribute("aria-pressed", "true")

    fireEvent.contextMenu(screen.getByRole("button", { name: "G11 copy, SSH, root" }), { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole("menuitem", { name: "Favorite Host" }))
    await waitFor(() => expect(bridge.hosts.setFavorite).toHaveBeenCalledWith(duplicate.id, true))
    fireEvent.contextMenu(screen.getByRole("button", { name: "G11 copy, SSH, root" }), { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete Host" }))
    await waitFor(() => expect(bridge.hosts.remove).toHaveBeenCalledWith(duplicate.id))
    expect(confirmation).toHaveBeenCalled()
    confirmation.mockRestore()
  })

  it("selects a Host without navigating and opens independent numbered SSH sessions on double click", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    const card = screen.getByRole("button", { name: "G11, SSH, root" })
    const originalId = workspace().sessions[0].id
    fireEvent.click(card)
    expect(card).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument()
    expect(workspace().sessions).toHaveLength(1)
    expect(bridge.sessions.open).toHaveBeenCalledTimes(1)

    fireEvent.doubleClick(card)
    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    const firstNewSession = workspace().sessions[1]
    expect(firstNewSession).toMatchObject({ hostId: host.id, label: "G11(1)", kind: "ssh" })
    expect(firstNewSession.id).not.toBe(originalId)
    expect(workspace().activeSessionId).toBe(firstNewSession.id)
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledWith(expect.objectContaining({ sessionId: firstNewSession.id, hostId: host.id })))

    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    fireEvent.doubleClick(screen.getByRole("button", { name: "G11, SSH, root" }))
    await waitFor(() => expect(workspace().sessions).toHaveLength(3))
    expect(workspace().sessions.map((session) => session.label)).toEqual(["G11", "G11(1)", "G11(2)"])
    expect(new Set(workspace().sessions.map((session) => session.id)).size).toBe(3)
    expect(workspace().activeSessionId).toBe(workspace().sessions[2].id)
  })

  it("numbers duplicates from the source session without reusing existing labels", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))
    const originalId = workspace().sessions[0].id
    const duplicate = (label: string): void => {
      fireEvent.contextMenu(screen.getByRole("button", { name: `SSH ${label}` }))
      fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }))
    }

    duplicate("G11")
    await waitFor(() => expect(workspace().sessions.map((session) => session.label)).toEqual(["G11", "G11 (1)"]))
    const firstId = workspace().sessions[1].id
    expect(firstId).not.toBe(originalId)
    await waitFor(() => expect(workspace().sessions[1].state).toBe("connected"))

    duplicate("G11")
    await waitFor(() => expect(workspace().sessions.map((session) => session.label)).toEqual(["G11", "G11 (1)", "G11 (2)"]))
    await waitFor(() => expect(workspace().sessions[2].state).toBe("connected"))

    duplicate("G11 (1)")
    await waitFor(() => expect(workspace().sessions.map((session) => session.label)).toEqual(["G11", "G11 (1)", "G11 (2)", "G11 (3)"]))
    expect(new Set(workspace().sessions.map((session) => session.id)).size).toBe(4)
    expect(workspace().activeSessionId).toBe(workspace().sessions[3].id)
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledWith(expect.objectContaining({ sessionId: workspace().sessions[3].id, hostId: host.id })))
  })

  it.each(["password", "privateKey"])("confirms the credentials of a new SSH command before saving and connecting with %s", async method => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    render(<App />)
    const search = await screen.findByPlaceholderText("Find a host or ssh user@hostname")
    fireEvent.change(search, { target: { value: "ssh deploy@new.example -p 2222" } })
    fireEvent.click(screen.getByRole("button", { name: "Connect" }))
    expect(screen.queryByLabelText("Private key path")).toBeNull()
    expect(screen.getByLabelText("Password")).toBeRequired()
    expect(bridge.hosts.save).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    if (method === "privateKey") {
      fireEvent.click(screen.getByRole('button', { name: 'Set a key' }))
      fireEvent.click(screen.getByRole('button', { name: 'Choose local file…' }))
      fireEvent.change(screen.getByLabelText("Private key path"), { target: { value: "/keys/fixture" } })
      expect(screen.getByLabelText("Password")).not.toBeRequired()
    } else fireEvent.change(screen.getByLabelText("Password"), { target: { value: "fixture" } })
    fireEvent.click(screen.getByRole("button", { name: "Connect and save" }))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledOnce())
    expect(bridge.hosts.save).not.toHaveBeenCalled()
    expect(bridge.sessions.open.mock.calls[0][0]).toMatchObject({ firstLogin: {
      profile: expect.objectContaining({ id: bridge.sessions.open.mock.calls[0][0].hostId, host: "new.example", port: 2222,
        username: "deploy", authMethod: method, ...(method === "privateKey" ? { identityFile: "/keys/fixture" } : {}) }),
      credentials: method === "privateKey" ? {} : { password: "fixture" }
    } })
    await waitFor(() => expect(search).toHaveValue(''))
    expect(screen.getByText('new.example:2222',{selector:'strong'}).closest('button')).toHaveAttribute('aria-pressed','true')
  })

  it("keeps a failed direct target out of Hosts and workspace snapshots", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.sessions.open.mockRejectedValueOnce(new Error("secret transport details"))
    render(<App />)
    const search = await screen.findByPlaceholderText("Find a host or ssh user@hostname")
    fireEvent.change(search, { target: { value: "ssh deploy@new.example" } })
    fireEvent.click(screen.getByRole("button", { name: "Connect" }))
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "fixture" } })
    fireEvent.click(screen.getByRole("button", { name: "Connect and save" }))
    await screen.findByText(/Couldn’t complete sign-in/)
    expect(search).toHaveValue('ssh deploy@new.example')
    expect(screen.queryByText(/secret transport details/)).toBeNull()
    expect(bridge.hosts.save).not.toHaveBeenCalled()
    expect(JSON.stringify(bridge.workspace.save.mock.calls)).not.toContain("new.example")
    expect(document.querySelector("[data-session-id]")).toBeNull()
  })

  it("keeps HostEditor save errors when the host mutation rejects", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    bridge.hosts.save.mockRejectedValue(new Error("storage details"))
    render(<App />)

    await waitFor(() => expect(screen.getByRole("button", { name: "Add Host" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Add Host" }))
    fireEvent.click(screen.getByRole('button',{name:'Rename host'}))
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "New host" } })
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "new.example" } })
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "root" } })
    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Couldn't save this Host"))
    expect(screen.queryByText("storage details")).not.toBeInTheDocument()
  })

  it("restores palette focus to the new active terminal after duplicate", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const originalSessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(originalSessionId)).toBeDefined())
    const originalSurface = terminalHarness.surfaces.get(originalSessionId)!
    openPaletteShortcut()
    const query = screen.getByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: "duplicate" } })
    fireEvent.keyDown(query, { key: "Enter" })

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    const newSessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(newSessionId)?.focus).toHaveBeenCalledTimes(1))
    expect(newSessionId).not.toBe(originalSessionId)
    expect(originalSurface.focus).not.toHaveBeenCalled()
  })

  it("restores palette focus to the destination after closing the active terminal", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(sessionId)).toBeDefined())
    const surface = terminalHarness.surfaces.get(sessionId)!
    openPaletteShortcut()
    const query = screen.getByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: "close session" } })
    fireEvent.keyDown(query, { key: "Enter" })

    await waitFor(() => expect(screen.queryByTestId("terminal-workspace-mock")).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId("workspace-stage")).toHaveFocus())
    expect(surface.focus).not.toHaveBeenCalled()
  })

  it.each([true, false])("records activation and removes recency only after close (PF snapshot pending: %s)", async pending => {
    const snapshot = workspaceSnapshotWithTwoSessions(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], snapshot))
    let finishOverview!: () => void
    const overview = new Promise<ForwardingProfileView[]>(resolve => { finishOverview = () => resolve([]) })
    bridge.ports.listOverview.mockReturnValue(overview)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    onTestFinished(() => { confirm.mockRestore(); finishOverview() })
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    await waitFor(() => expect(bridge.ports.listOverview).toHaveBeenCalled())
    if (!pending) await act(async () => { finishOverview() })
    fireEvent.click(screen.getByRole("button", { name: "SSH G11 copy" }))
    openPaletteShortcut()
    expect(screen.getByText("Recent Sessions")).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "G11 copy" })).toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search commands" }), { key: "Escape" })
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11 copy" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
    if (pending) {
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Could not check all background tasks'))
      expect(bridge.sessions.close).not.toHaveBeenCalled()
      expect(workspace().sessions).toHaveLength(2)
      openPaletteShortcut()
      expect(screen.getByRole('option', {name:'G11 copy'})).toBeInTheDocument()
      fireEvent.keyDown(screen.getByRole('searchbox', {name:'Search commands'}), {key:'Escape'})
      fireEvent.contextMenu(screen.getByRole('button', {name:'SSH G11 copy'}))
      fireEvent.click(screen.getByRole('menuitem', {name:'Close'}))
    }

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    expect(confirm).toHaveBeenCalledTimes(pending ? 2 : 0)
    expect(bridge.sessions.close).toHaveBeenCalledExactlyOnceWith(snapshot.sessions[1].sessionId)
    openPaletteShortcut()
    expect(screen.queryByRole("option", { name: "G11 copy" })).not.toBeInTheDocument()
    for (const [payload] of bridge.workspace.save.mock.calls as unknown as Array<[Record<string, unknown>]>) expect(payload).not.toHaveProperty("recentSessions")
  })

  it("selects a recent session through the existing activation path and closes the palette", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    const firstSessionId = workspace().sessions[0].id
    const secondSession = workspace().sessions[1]
    fireEvent.click(screen.getByRole("button", { name: `SSH ${secondSession.label}` }))
    fireEvent.click(screen.getByRole("button", { name: `SSH ${workspace().sessions[0].label}` }))
    expect(workspace().activeSessionId).toBe(firstSessionId)

    openPaletteShortcut()
    fireEvent.click(screen.getByRole("option", { name: secondSession.label }))

    await waitFor(() => expect(workspace().activeSessionId).toBe(secondSession.id))
    expect(screen.queryByRole("dialog", { name: "Command Palette" })).not.toBeInTheDocument()
  })

  it("keeps terminal menu commands bound to the opened session after a keyboard recent-session switch", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    const firstSession = workspace().sessions[0]
    const secondSession = workspace().sessions[1]
    fireEvent.click(screen.getByRole("button", { name: `SSH ${firstSession.label}` }))
    fireEvent.click(screen.getByRole("button", { name: `SSH ${secondSession.label}` }))
    await waitFor(() => {
      expect(terminalHarness.surfaces.has(firstSession.id)).toBe(true)
      expect(terminalHarness.surfaces.has(secondSession.id)).toBe(true)
    })
    const firstSurface = terminalHarness.surfaces.get(firstSession.id)!
    const secondSurface = terminalHarness.surfaces.get(secondSession.id)!
    firstSurface.focus.mockClear()
    secondSurface.focus.mockClear()

    const secondTerminal = document.querySelector(`.terminal-surface[data-session-id="${secondSession.id}"]`)
    expect(secondTerminal).not.toBeNull()
    fireEvent.contextMenu(secondTerminal!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })))
    const query = await screen.findByRole("searchbox", { name: "Search commands" })
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
    fireEvent.keyDown(query, { key: "ArrowDown" })
    fireEvent.keyDown(query, { key: "Enter" })
    await waitFor(() => expect(workspace().activeSessionId).toBe(firstSession.id))

    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()

    fireEvent.contextMenu(document.querySelector(`.terminal-surface[data-session-id="${secondSession.id}"]`)!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: `SSH ${firstSession.label}` }))
    expect(workspace().activeSessionId).toBe(firstSession.id)
    firstSurface.focus.mockClear()
    secondSurface.focus.mockClear()
    fireEvent.click(screen.getByRole("menuitem", { name: "Focus terminal" }))
    await waitFor(() => expect(secondSurface.focus).toHaveBeenCalledTimes(1))
    expect(firstSurface.focus).not.toHaveBeenCalled()
  })

  it("makes the command palette authoritative over a terminal context menu for keyboard actions", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(sessionId)).toBeDefined())
    const surface = terminalHarness.surfaces.get(sessionId)!
    const terminal = document.querySelector(".terminal-surface")
    expect(terminal).not.toBeNull()
    fireEvent.contextMenu(terminal!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })))
    const query = await screen.findByRole("searchbox", { name: "Search commands" })
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
    expect(query).toHaveFocus()
    expect(surface.focus).not.toHaveBeenCalled()

    fireEvent.change(query, { target: { value: "settings" } })
    fireEvent.keyDown(query, { key: "ArrowDown" })
    expect(query).toHaveFocus()
    fireEvent.keyDown(query, { key: "Enter" })
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument())
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
  })

  it("opens Search for the terminal-menu session after a keyboard recent-session switch", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    const firstSession = workspace().sessions[0]
    const secondSession = workspace().sessions[1]
    fireEvent.click(screen.getByRole("button", { name: `SSH ${firstSession.label}` }))
    fireEvent.click(screen.getByRole("button", { name: `SSH ${secondSession.label}` }))

    const secondTerminal = document.querySelector(`.terminal-surface[data-session-id="${secondSession.id}"]`)
    expect(secondTerminal).not.toBeNull()
    fireEvent.contextMenu(secondTerminal!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })))
    const query = await screen.findByRole("searchbox", { name: "Search commands" })
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
    fireEvent.keyDown(query, { key: "ArrowDown" })
    fireEvent.keyDown(query, { key: "Enter" })
    await waitFor(() => expect(workspace().activeSessionId).toBe(firstSession.id))

    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
    fireEvent.contextMenu(document.querySelector(`.terminal-surface[data-session-id="${secondSession.id}"]`)!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: `SSH ${firstSession.label}` }))
    expect(workspace().activeSessionId).toBe(firstSession.id)
    fireEvent.click(screen.getByRole("menuitem", { name: "Search terminal" }))
    const search = await screen.findByRole("search", { name: "Search terminal" })
    expect(search).toHaveAttribute("data-session-id", secondSession.id)
    expect(screen.getByRole("searchbox", { name: "Search terminal output" })).toHaveFocus()
  })

  it("dismisses the terminal menu when a Sidebar session menu opens", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionButton = screen.getByRole("button", { name: "SSH G11" })
    const terminal = document.querySelector(".terminal-surface")
    expect(terminal).not.toBeNull()

    fireEvent.contextMenu(terminal!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()
    fireEvent.contextMenu(sessionButton)

    expect(screen.getByRole("menu", { name: "Session actions for G11" })).toBeInTheDocument()
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
  })

  it("dismisses the Sidebar menu when a terminal context menu opens", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionButton = screen.getByRole("button", { name: "SSH G11" })
    const terminal = document.querySelector(".terminal-surface")
    expect(terminal).not.toBeNull()

    fireEvent.contextMenu(sessionButton)
    expect(screen.getByRole("menu", { name: "Session actions for G11" })).toBeInTheDocument()
    fireEvent.contextMenu(terminal!)

    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()
    expect(screen.queryByRole("menu", { name: "Session actions for G11" })).not.toBeInTheDocument()
  })

  it("handles pointer clicks and Escape only in the command palette after menu dismissal", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().activeSessionId!
    await waitFor(() => expect(terminalHarness.surfaces.get(sessionId)).toBeDefined())
    const surface = terminalHarness.surfaces.get(sessionId)!
    const terminal = document.querySelector(`.terminal-surface[data-session-id="${sessionId}"]`)
    expect(terminal).not.toBeNull()
    fireEvent.contextMenu(terminal!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()
    surface.focus.mockClear()

    openPaletteShortcut()
    const query = await screen.findByRole("searchbox", { name: "Search commands" })
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
    expect(query).toHaveFocus()

    fireEvent.contextMenu(terminal!)
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()

    fireEvent.click(query)
    expect(screen.getByRole("dialog", { name: "Command Palette" })).toBeInTheDocument()
    expect(query).toHaveFocus()

    fireEvent.keyDown(query, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command Palette" })).not.toBeInTheDocument())
    expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument()
    expect(surface.focus).toHaveBeenCalledTimes(1)
  })

  it("clears a Sidebar session menu when the palette opens and never restores it", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const session = workspace().sessions[0]
    const sessionButton = screen.getByRole("button", { name: `SSH ${session.label}` })
    fireEvent.contextMenu(sessionButton)
    expect(screen.getByRole("menu", { name: `Session actions for ${session.label}` })).toBeInTheDocument()

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })))
    const query = await screen.findByRole("searchbox", { name: "Search commands" })
    expect(query).toHaveFocus()
    expect(screen.queryByRole("menu", { name: `Session actions for ${session.label}` })).not.toBeInTheDocument()
    fireEvent.contextMenu(sessionButton)
    expect(screen.queryByRole("menu", { name: `Session actions for ${session.label}` })).not.toBeInTheDocument()

    fireEvent.change(query, { target: { value: "settings" } })
    fireEvent.keyDown(query, { key: "ArrowDown" })
    expect(query).toHaveFocus()
    fireEvent.keyDown(query, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command Palette" })).not.toBeInTheDocument())
    expect(screen.queryByRole("menu", { name: `Session actions for ${session.label}` })).not.toBeInTheDocument()
  })

  it("restores stage focus after closing the last session from its Sidebar menu", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(bridge.ports.list).toHaveBeenCalled())
    await act(async () => {
      await Promise.all([bridge.ports.listOverview.mock.results[0].value, bridge.ports.list.mock.results[0].value])
    })
    const session = workspace().sessions[0]
    fireEvent.contextMenu(screen.getByRole("button", { name: `SSH ${session.label}` }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))

    await waitFor(() => expect(screen.queryByTestId("terminal-workspace-mock")).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId("workspace-stage")).toHaveFocus())
  })

  it("restores focus to the active terminal after closing a non-active session", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    const [activeSession, nonActiveSession] = workspace().sessions
    await waitFor(() => expect(terminalHarness.surfaces.get(activeSession.id)).toBeDefined())
    const activeSurface = terminalHarness.surfaces.get(activeSession.id)!
    fireEvent.contextMenu(screen.getByRole("button", { name: `SSH ${nonActiveSession.label}` }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(activeSurface.focus).toHaveBeenCalledTimes(1))
  })

  it("preserves the current leaf when splitting a connected session from the command palette", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessionsAndLayout(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    await waitFor(() => expect(workspace().sessions.every((session) => session.state === "connected")).toBe(true))
    const firstSession = workspace().sessions[0]
    const secondSession = workspace().sessions[1]
    fireEvent.click(screen.getByRole("button", { name: `SSH ${secondSession.label}` }))
    openPaletteShortcut()
    const query = screen.getByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: "split horizontally" } })
    fireEvent.keyDown(query, { key: "Enter" })

    await waitFor(() => expect(workspace().sessions).toHaveLength(3))
    const newSession = workspace().sessions.find((session) => session.id !== firstSession.id && session.id !== secondSession.id)
    expect(newSession).toBeDefined()
    expect(workspace().activeSessionId).toBe(newSession!.id)
    expect(visibleSessionIds(workspace().layout)).toEqual([firstSession.id, secondSession.id, newSession!.id])
    expect(workspace().layout).toMatchObject({
      kind: "split",
      first: { kind: "leaf", sessionId: firstSession.id },
      second: {
        kind: "split",
        first: { kind: "leaf", sessionId: secondSession.id },
        second: { kind: "leaf", sessionId: newSession!.id }
      }
    })
  })

  it("closes the terminal menu and restores stage focus when keyboard navigation hides its host", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().sessions[0].id
    const terminal = document.querySelector(`.terminal-surface[data-session-id="${sessionId}"]`)
    expect(terminal).not.toBeNull()
    fireEvent.contextMenu(terminal!)
    expect(screen.getByRole("menu", { name: "Terminal actions" })).toBeInTheDocument()

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true })))
    const query = await screen.findByRole("searchbox", { name: "Search commands" })
    fireEvent.change(query, { target: { value: "history" } })
    fireEvent.keyDown(query, { key: "Enter" })

    await waitFor(() => expect(screen.getByRole("heading", { name: "History" })).toBeInTheDocument())
    await waitFor(() => expect(screen.queryByRole("menu", { name: "Terminal actions" })).not.toBeInTheDocument())
    expect(screen.getByTestId("workspace-stage")).toHaveFocus()
  })

  it("loads renderer data through one bootstrap request", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    render(<App />)

    await waitFor(() => expect(bridge.bootstrap.load).toHaveBeenCalledTimes(1))
    expect(bridge.hosts.list).not.toHaveBeenCalled()
    expect(bridge.history.list).not.toHaveBeenCalled()
    expect(bridge.settings.get).not.toHaveBeenCalled()
    expect(bridge.workspace.load).not.toHaveBeenCalled()
  })

  it("opens Hosts without starting an SSH session on an empty installation", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], undefined))
    render(<App />)

    await screen.findByRole("heading", { name: "Hosts" })
    expect(screen.getAllByRole("button", { name: "Add Host" }).length).toBeGreaterThan(0)
    expect(screen.queryByRole("button", { name: /^SSH / })).not.toBeInTheDocument()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(screen.queryByText("The terminal connection could not be completed.")).not.toBeInTheDocument()
  })

  it.each([
    ["en", "Rocker could not start", "Reload window"],
    ["zh-CN", "Rocker \u65e0\u6cd5\u542f\u52a8", "\u91cd\u65b0\u52a0\u8f7d\u7a97\u53e3"]
  ])("shows a startup error instead of demo hosts when the desktop bridge is missing (%s)", async (locale, title, reload) => {
    vi.stubEnv("ROCKER_RENDERER", "desktop")
    localStorage.setItem("rocker.locale", locale)
    const injected = window.rocker
    Reflect.deleteProperty(window, "rocker")
    try {
      render(<App />)

      expect(screen.getByRole("alert")).toHaveTextContent(title)
      expect(screen.getByRole("button", { name: reload })).toBeEnabled()
      expect(screen.queryByRole("button", { name: "G11, SSH, root" })).not.toBeInTheDocument()
      expect(screen.queryByRole("button", { name: /^SSH / })).not.toBeInTheDocument()
      expect(bridge.bootstrap.load).not.toHaveBeenCalled()
      expect(bridge.sessions.open).not.toHaveBeenCalled()
      expect(bridge.workspace.save).not.toHaveBeenCalled()
    } finally {
      window.rocker = injected
      vi.unstubAllEnvs()
    }
  })

  it.each([undefined, "profile-1"])("restores a PF detail after workspace recovery without selecting the overview (profile: %s)", async (profileId) => {
    const sessionId = "44444444-4444-4444-8444-444444444444"
    const saved: StoredWorkspaceWindow = {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      maximized: false,
      activeSessionId: sessionId,
      sessions: [{ sessionId, hostId: host.id, label: "G11", kind: "pf", ...(profileId ? { profileId } : {}) }]
    }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined, { workspace: { health: blockedHealth("workspace") } }))
    bridge.bootstrap.retry.mockResolvedValue({ workspace: { health: okHealth("workspace"), value: saved } })
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))

    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.ports.stop).not.toHaveBeenCalled()
  })

  it("never saves workspace after bootstrap rejection", async () => {
    bridge.bootstrap.load.mockRejectedValue(new Error("bootstrap unavailable"))
    render(<App />)

    await waitFor(() => expect(bridge.bootstrap.load).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(bridge.workspace.save).not.toHaveBeenCalled()
  })

  it("offers a full bootstrap retry after a rejected load", async () => {
    bridge.bootstrap.load.mockRejectedValue(new Error("bootstrap unavailable"))
    bridge.bootstrap.retry.mockResolvedValue(bootstrapSnapshot([], undefined))
    render(<App />)

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await waitFor(() => expect(bridge.bootstrap.retry).toHaveBeenCalledWith(["settings", "history", "workspace", "hosts", "credentials", "hostKeys"]))
  })

  it("retries only failed bootstrap resources", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], undefined, { hosts: { health: blockedHealth("hosts"), value: [] } }))
    bridge.bootstrap.retry.mockResolvedValue({ hosts: { health: okHealth("hosts"), value: [bootstrapHost(host)] } })
    render(<App />)

    const retry = await screen.findByRole("button", { name: "Retry" })
    fireEvent.click(retry)
    await waitFor(() => expect(bridge.bootstrap.retry).toHaveBeenCalledWith(["hosts"]))
    expect(bridge.bootstrap.load).toHaveBeenCalledTimes(1)
  })

  it("keeps the workspace save gate closed while a retry is rejected", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], undefined, { hosts: { health: blockedHealth("hosts"), value: [] } }))
    bridge.bootstrap.retry.mockRejectedValue(new Error("retry unavailable"))
    render(<App />)

    await waitFor(() => expect(bridge.workspace.save).toHaveBeenCalled())
    bridge.workspace.save.mockClear()
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await waitFor(() => expect(bridge.bootstrap.retry).toHaveBeenCalledWith(["hosts"]))
    expect(bridge.workspace.save).not.toHaveBeenCalled()
  })

  it.each([false, true])("keeps locally changed sessions when workspace recovery arrives (closed: %s)", async (closed) => {
    let recover!: (result: Partial<AppBootstrapSnapshot>) => void
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined, { workspace: { health: blockedHealth("workspace") } }))
    bridge.bootstrap.retry.mockImplementation(() => new Promise<Partial<AppBootstrapSnapshot>>((resolve) => { recover = resolve }))
    render(<App />)

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    fireEvent.doubleClick(screen.getByRole("button", { name: "G11, SSH, root" }))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(1))
    const currentSessionId = workspace().activeSessionId!
    if (closed) {
      fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
      fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
      await waitFor(() => expect(screen.queryByRole("button", { name: "SSH G11" })).not.toBeInTheDocument())
    }
    await act(async () => {
      recover({ workspace: { health: okHealth("workspace"), value: workspaceSnapshot(host.id) } })
    })

    if (closed) expect(screen.queryByRole("button", { name: /^SSH / })).not.toBeInTheDocument()
    else {
      expect(workspace().sessions.map((session) => session.id)).toEqual([currentSessionId])
      expect(workspace().activeSessionId).toBe(currentSessionId)
    }
    expect(bridge.sessions.open).toHaveBeenCalledTimes(1)
    expect(bridge.sessions.beginRestore).not.toHaveBeenCalled()
    expect(bridge.sessions.close).toHaveBeenCalledTimes(closed ? 1 : 0)
    await waitFor(() => expect(bridge.workspace.save).toHaveBeenCalledWith(expect.objectContaining({
      sessions: closed ? [] : [expect.objectContaining({ sessionId: currentSessionId })]
    })))
  })

  it.each(["initial", "retry"])("does not replace a new session opened while %s restore admission is pending", async (phase) => {
    let admit!: () => void
    bridge.bootstrap.load.mockResolvedValue(phase === "initial"
      ? bootstrapSnapshot([host], workspaceSnapshot(host.id))
      : bootstrapSnapshot([host], undefined, { workspace: { health: blockedHealth("workspace") } }))
    bridge.bootstrap.retry.mockResolvedValue({ workspace: { health: okHealth("workspace"), value: workspaceSnapshot(host.id) } })
    bridge.sessions.beginRestore.mockImplementation(() => new Promise<void>((resolve) => { admit = resolve }))
    render(<App />)

    if (phase === "retry") fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await waitFor(() => expect(bridge.sessions.beginRestore).toHaveBeenCalledTimes(1))
    fireEvent.doubleClick(screen.getByRole("button", { name: "G11, SSH, root" }))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(1))
    const currentSessionId = workspace().activeSessionId!
    expect(bridge.workspace.save).not.toHaveBeenCalled()
    await act(async () => { admit() })

    expect(workspace().sessions.map((session) => session.id)).toEqual([currentSessionId])
    expect(workspace().activeSessionId).toBe(currentSessionId)
    expect(bridge.sessions.open).toHaveBeenCalledTimes(1)
    expect(bridge.sessions.completeRestore).toHaveBeenCalledTimes(1)
    expect(bridge.sessions.close).not.toHaveBeenCalled()
  })

  it.each([
    ["initial", false], ["initial", true], ["retry", false], ["retry", true]
  ] as const)("ignores %s bootstrap completion after unmount (rejected: %s)", async (phase, rejected) => {
    const pending = deferred<AppBootstrapSnapshot>()
    if (phase === "initial") bridge.bootstrap.load.mockImplementation(() => pending.promise)
    else {
      bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined, { workspace: { health: blockedHealth("workspace") } }))
      bridge.bootstrap.retry.mockImplementation(() => pending.promise)
    }
    const view = render(<App />)
    if (phase === "retry") fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    view.unmount()
    await act(async () => {
      if (rejected) pending.reject(new Error("startup unavailable"))
      else pending.resolve(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    })

    expect(bridge.sessions.beginRestore).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.workspace.save).not.toHaveBeenCalled()
  })

  it.each([
    ["initial", false], ["initial", true], ["retry", false], ["retry", true]
  ] as const)("retires %s restore admission after unmount (rejected: %s)", async (phase, rejected) => {
    const admission = deferred<void>()
    bridge.bootstrap.load.mockResolvedValue(phase === "initial"
      ? bootstrapSnapshot([host], workspaceSnapshot(host.id))
      : bootstrapSnapshot([host], undefined, { workspace: { health: blockedHealth("workspace") } }))
    bridge.bootstrap.retry.mockResolvedValue({ workspace: { health: okHealth("workspace"), value: workspaceSnapshot(host.id) } })
    bridge.sessions.beginRestore.mockImplementation(() => admission.promise)
    const view = render(<App />)
    if (phase === "retry") fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await waitFor(() => expect(bridge.sessions.beginRestore).toHaveBeenCalledTimes(1))
    view.unmount()
    await act(async () => {
      if (rejected) admission.reject(new Error("admission unavailable"))
      else admission.resolve()
    })

    expect(bridge.sessions.completeRestore).toHaveBeenCalledTimes(rejected ? 0 : 1)
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(bridge.workspace.save).not.toHaveBeenCalled()
  })

  it("disables security actions while keeping local navigation and settings available", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined, {
      hosts: { health: blockedHealth("hosts"), value: [bootstrapHost(host)] }, credentials: { health: blockedHealth("credentials") }, hostKeys: { health: blockedHealth("hostKeys") }
    }))
    render(<App />)

    const addButtons = await screen.findAllByRole("button", { name: "Add Host" })
    expect(addButtons.length).toBeGreaterThan(0)
    addButtons.forEach((button) => expect(button).toBeDisabled())
    expect(screen.getByRole("button", { name: "Import Hosts" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "SFTP" }))
    fireEvent.click(screen.getByRole("button", { name: /^Left pane source:/ }))
    expect(screen.queryByRole("option", { name: /G11/ })).toBeNull()
    fireEvent.click(screen.getByRole("option", { name: "Local" }))
    expect(screen.getByRole("heading", { name: "Local" })).toBeVisible()
    expect(screen.queryByRole("row", { name: /G11/ })).toBeNull()
    expect(bridge.sftp.open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }))
    expect(screen.getAllByRole("button", { name: "Export diagnostics" }).some((button) => !button.hasAttribute("disabled"))).toBe(true)
    expect(screen.queryByRole("button", { name: "Local Terminal" })).not.toBeInTheDocument()
  })

  it("resumes a queued workspace session after security resources recover", async () => {
    const storedWorkspace = workspaceSnapshot(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], storedWorkspace, {
      hosts: { health: blockedHealth("hosts"), value: [] },
      credentials: { health: blockedHealth("credentials") },
      hostKeys: { health: blockedHealth("hostKeys") }
    }))
    bridge.bootstrap.retry.mockResolvedValue({
      hosts: { health: okHealth("hosts"), value: [bootstrapHost(host)] },
      credentials: { health: okHealth("credentials") },
      hostKeys: { health: okHealth("hostKeys") }
    })
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))

    await waitFor(() => expect(bridge.sessions.beginRestore).toHaveBeenCalledWith(storedWorkspace.activeSessionId))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledWith(expect.objectContaining({ hostId: host.id })))
  })

  it("releases retry admission if the queued SSH session closes before it is admitted", async () => {
    const admission = deferred<void>()
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id), {
      credentials: { health: blockedHealth("credentials") }
    }))
    bridge.bootstrap.retry.mockResolvedValue({ credentials: { health: okHealth("credentials") } })
    bridge.sessions.beginRestore.mockImplementation(() => admission.promise)
    render(<App />)
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await waitFor(() => expect(bridge.sessions.beginRestore).toHaveBeenCalledTimes(1))
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
    await act(async () => { admission.resolve() })
    expect(bridge.sessions.completeRestore).toHaveBeenCalledTimes(1)
    expect(bridge.sessions.open).not.toHaveBeenCalled()
    expect(screen.getByRole("heading", { name: "Hosts" })).toBeVisible()
  })

  it("returns to Hosts when recovery finds no host for a queued SSH restore", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], workspaceSnapshot(host.id), {
      hosts: { health: blockedHealth("hosts") }
    }))
    bridge.bootstrap.retry.mockResolvedValue({ hosts: { health: okHealth("hosts"), value: [] } })
    render(<App />)
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("restoring"))
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await waitFor(() => expect(workspace().sessions[0]).toMatchObject({ state: "error", reason: "configuration" }))
    expect(screen.getByRole("heading", { name: "Hosts" })).toBeVisible()
    expect(bridge.sessions.beginRestore).not.toHaveBeenCalled()
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("uses the modern professional tool shell", () => {
    render(<App />)

    expect(document.querySelector(".app-shell")).toHaveAttribute("data-ui-style", "modern-professional")
  })

  it("renders the primary navigation entries", () => {
    render(<App />)

    expect(screen.getByRole("button", { name: "Hosts" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "SFTP" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Snippets" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "History" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Connections" })).toBeNull()
  })

  it("opens Trust inside Settings and preserves the tab keyboard order", async () => {
    render(<App />)
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }))
    const trust = screen.getByRole("tab", { name: "Trust" })
    fireEvent.click(trust)
    expect(screen.getByRole("button", { name: "Settings" })).not.toHaveAttribute("aria-current")
    expect(screen.getByRole("button", { name: "Hosts" })).toHaveAttribute("aria-current", "page")
    expect(screen.getByRole("heading", { name: "Trust" })).toBeVisible()
    fireEvent.keyDown(trust, { key: "ArrowLeft" })
    expect(trust).toHaveAttribute("aria-selected", "false")
    expect(screen.queryByRole("heading", { name: "Trust" })).toBeNull()
  })

  it("switches locale without reloading", async () => {
    render(<App />)

    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "简体中文" })).toBeEnabled())
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    fireEvent.click(screen.getByRole("button", { name: "简体中文" }))

    expect(screen.getByRole("button", { name: "主机" })).toBeInTheDocument()
  })

  it("opens a host on double click and preserves the resulting session across destinations", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    render(<App />)

    await waitFor(() => expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument())
    fireEvent.doubleClick(screen.getByRole("button", { name: "G11, SSH, root" }))
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledWith(expect.objectContaining({ hostId: host.id })))

    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "SSH G11" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument())

    expect(screen.getByRole("button", { name: "SSH G11" })).toBeInTheDocument()
  })

  it("preserves the sidebar resize range without a host selection state", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    render(<App />)

    await waitFor(() => expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument())
    const resizeHandle = screen.getByRole("separator", { name: "Resize sidebar" })

    for (let index = 0; index < 20; index += 1) fireEvent.keyDown(resizeHandle, { key: "ArrowLeft" })
    expect(resizeHandle).toHaveAttribute("aria-valuenow", "58")
    fireEvent.keyDown(resizeHandle, { key: "ArrowRight" })

    expect(resizeHandle).toHaveAttribute("aria-valuenow", "180")
    expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument()
  })

  it("keeps the active terminal surface mounted while switching destinations", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sessionId = workspace().sessions[0].id
    const terminal = screen.getByTestId("terminal-workspace-mock")
    const controller = terminalHarness.controllers.get(sessionId) ?? terminalHarness.controller

    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "SSH G11" }))

    expect(screen.getByTestId("terminal-workspace-mock")).toBe(terminal)
    expect(terminalHarness.controllers.get(sessionId) ?? terminalHarness.controller).toBe(controller)
    expect(bridge.sessions.open).toHaveBeenCalledTimes(1)
  })

  it("keeps the cached Hosts destination out of the active terminal layout", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const stage = screen.getByTestId("workspace-stage")
    const terminalHost = stage.querySelector<HTMLElement>(".terminal-workspace-host")
    const hostsDestination = stage.querySelector<HTMLElement>(".workspace-destination")

    expect(terminalHost).not.toHaveAttribute("hidden")
    expect(hostsDestination).toHaveAttribute("hidden")
    expect([...stage.children].filter((child) => !(child as HTMLElement).hidden).map((child) => child.className)).toEqual([
      "terminal-workspace-host"
    ])
    expect(stage.querySelector(".session-info-bar")).not.toBeInTheDocument()
  })

  it("keeps the terminal event subscription stable while switching locale", async () => {
    render(<App />)
    await waitFor(() => expect(bridge.events.onSessionEvent).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "简体中文" })).toBeEnabled())
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    fireEvent.click(screen.getByRole("button", { name: "简体中文" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "主机" })).toBeInTheDocument())
    expect(bridge.events.onSessionEvent).toHaveBeenCalledTimes(1)
  })

  it("clamps the resizable sidebar", () => {
    expect(clampSidebarWidth(120)).toBe(180)
    expect(clampSidebarWidth(240)).toBe(240)
    expect(clampSidebarWidth(520)).toBe(320)
  })

  it("routes output packets to a controller without putting bytes in workspace state", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(sessionListener).toBeTypeOf("function"))
    const packet = {
      sessionId: workspace().sessions[0].id,
      channelGeneration: 1,
      sequence: 1,
      bytes: Uint8Array.of(0xe4, 0xb8, 0xad)
    }
    sessionListener!({ kind: "output", packet })

    expect(terminalHarness.controller.acceptOutput).toHaveBeenCalledWith(packet)
    expect(workspace().sessions[0]).not.toHaveProperty("output")
  })

  it("ignores late output from a closed SSH session on the same host", async () => {
    const saved = workspaceSnapshotWithTwoSessions(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], saved))
    render(<App />)
    fireEvent.contextMenu(await screen.findByRole("button", { name: "SSH G11 copy" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    act(() => sessionListener!({
      kind: "output",
      packet: { sessionId: saved.sessions[1].sessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(65) }
    }))
    expect(workspace().activeSessionId).toBe(saved.activeSessionId)
    expect(screen.getByRole("button", { name: "SSH G11" }).querySelector(".session-activity-dot")).toBeNull()
  })

  it("marks background SSH output as unread activity until that session is viewed", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(2))
    await waitFor(() => expect(sessionListener).toBeTypeOf("function"))
    const backgroundSessionId = "33333333-3333-4333-8333-333333333333"
    act(() => sessionListener!({
      kind: "output",
      packet: { sessionId: backgroundSessionId, channelGeneration: 1, sequence: 1, bytes: Uint8Array.of(65) }
    }))

    const backgroundButton = screen.getByRole("button", { name: "SSH G11 copy" })
    await waitFor(() => expect(backgroundButton.querySelector(".session-activity-dot")).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "SSH G11" }).querySelector(".session-activity-dot")).toBeNull()

    fireEvent.click(backgroundButton)
    await waitFor(() => expect(backgroundButton.querySelector(".session-activity-dot")).toBeNull())
  })

  it("tracks active SFTP transfers while the SFTP workspace is in the background", async () => {
    const sftpSessionId = "33333333-3333-4333-8333-333333333333"
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], {
      ...workspaceSnapshot(host.id),
      sessions: [
        ...workspaceSnapshot(host.id).sessions,
        { sessionId: sftpSessionId, hostId: host.id, label: "G11 files", kind: "sftp", path: "/" }
      ]
    }))
    render(<App />)

    await waitFor(() => expect(sftpListener).toBeTypeOf("function"))
    const task: SftpTransferTask = {
      id: "transfer-1",
      workspaceId: sftpSessionId,
      hostId: host.id,
      direction: "upload",
      name: "archive.tar",
      remotePath: "/archive.tar",
      status: "running",
      bytesTransferred: 128,
      totalBytes: 1024,
      attempt: 1,
      createdAt: "2026-09-18T00:00:00.000Z",
      updatedAt: "2026-09-18T00:00:01.000Z"
    }
    bridge.sftp.listTransfers.mockResolvedValue([task])
    act(() => sftpListener!({ kind: "transfer", task }))

    const sftpButton = screen.getByRole("button", { name: "SFTP" })
    await waitFor(() => expect(sftpButton).toHaveAttribute("aria-description", "Transfers: 1"))
    expect(sftpButton.querySelector(".session-activity-dot")).toBeNull()

    bridge.sftp.listTransfers.mockResolvedValue([{ ...task, status: "completed" }])
    act(() => sftpListener!({ kind: "transfer", task: { ...task, status: "completed" } }))
    await waitFor(() => expect(sftpButton).not.toHaveAttribute("aria-description"))
  })

  it("keeps a missing restored host closable without opening a network session", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      maximized: false,
      sessions: [{ sessionId: "22222222-2222-4222-8222-222222222222", hostId: "missing", label: "Old host", cols: 120, rows: 40 }]
    }))
    render(<App />)

    await waitFor(() => expect(workspace().sessions[0]).toMatchObject({ state: "error", reason: "configuration" }))
    expect(screen.getByRole("heading", { name: "Hosts" })).toBeVisible()
    expect(screen.getAllByText("Old host")).not.toHaveLength(0)
    expect(bridge.sessions.open).not.toHaveBeenCalled()
  })

  it("does not expose or poll host monitoring for a connected session", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(sessionListener).toBeTypeOf("function"))
    sessionListener!({
      kind: "state",
      sessionId: "22222222-2222-4222-8222-222222222222",
      connectionId: "connection-1",
      channelGeneration: 1,
      state: "connected"
    })
    await waitFor(() => expect(workspace().sessions[0]?.state).toBe("connected"))

    expect("monitor" in bridge).toBe(false)
    expect(bridge.sessions.close).not.toHaveBeenCalled()
    expect(bridge.sessions.reconnect).not.toHaveBeenCalled()
    expect(bridge.sessions.cancelReconnect).not.toHaveBeenCalled()
  })

  it("routes terminal recovery actions through the bridge and closes only explicitly", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(sessionListener).toBeTypeOf("function"))
    const sessionId = workspace().sessions[0].id
    act(() => sessionListener!({ kind: "state", sessionId, connectionId: "connection-1", channelGeneration: 1, state: "reconnecting", attempt: 2 }))

    await waitFor(() => expect(screen.getByRole("button", { name: "Reconnect now" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Reconnect now" }))
    expect(bridge.sessions.reconnect).toHaveBeenCalledWith(sessionId)

    fireEvent.click(screen.getByRole("button", { name: "Cancel reconnect" }))
    expect(bridge.sessions.cancelReconnect).toHaveBeenCalledWith(sessionId)

    act(() => sessionListener!({ kind: "state", sessionId, connectionId: "connection-1", channelGeneration: 1, state: "disconnected", reason: "cancelled" }))
    expect(screen.getByTestId("terminal-workspace-mock")).toBeInTheDocument()

    act(() => sessionListener!({ kind: "state", sessionId, connectionId: "connection-1", channelGeneration: 1, state: "error", reason: "authentication" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Close session" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Close session" }))
    expect(bridge.sessions.close).toHaveBeenCalledWith(sessionId)
    expect(screen.queryByTestId("terminal-workspace-mock")).not.toBeInTheDocument()
  })

  it.each(["connecting", "reconnecting"] as const)("blocks bridge-backed session commands while %s", async (state) => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    await waitFor(() => expect(sessionListener).toBeTypeOf("function"))
    const sessionId = workspace().sessions[0].id
    act(() => sessionListener!({ kind: "state", sessionId, connectionId: "connection-1", channelGeneration: 1, state }))
    await waitFor(() => expect(workspace().sessions[0].state).toBe(state))

    const openCallCount = bridge.sessions.open.mock.calls.length
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    const duplicate = screen.getByRole("menuitem", { name: "Duplicate" })
    expect(screen.queryByRole("menuitem", { name: "Reconnect" })).not.toBeInTheDocument()
    expect(duplicate).toBeDisabled()

    fireEvent.click(duplicate)

    expect(bridge.sessions.reconnect).not.toHaveBeenCalled()
    expect(bridge.sessions.open).toHaveBeenCalledTimes(openCallCount)
  })

  it("renames only the display label while preserving session identity and split order", async () => {
    const splitWorkspace = workspaceSnapshotWithSplitLayout(host.id)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], splitWorkspace))
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("renamed")
    try {
      render(<App />)

      await waitFor(() => expect(workspace().sessions).toHaveLength(2))
      await waitFor(() => expect(workspace().sessions.every((session) => session.state === "connected")).toBe(true))
      const before = workspace()
      const target = before.sessions[1]
      const beforeTarget = { ...target }
      const beforeLayout = before.layout
      const beforeActiveSessionId = before.activeSessionId

      fireEvent.contextMenu(screen.getByRole("button", { name: `SSH ${target.label}` }))
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }))

      await waitFor(() => expect(workspace().sessions.find((session) => session.id === target.id)?.label).toBe("renamed"))
      const afterTarget = workspace().sessions.find((session) => session.id === target.id)
      expect(afterTarget).toMatchObject({
        ...beforeTarget,
        label: "renamed"
      })
      expect(workspace().activeSessionId).toBe(beforeActiveSessionId)
      expect(workspace().layout).toEqual(beforeLayout)
      expect(bridge.sessions.reconnect).not.toHaveBeenCalled()
      expect(bridge.sessions.close).not.toHaveBeenCalled()
      expect(prompt).toHaveBeenCalledWith("Rename session", target.label)
    } finally {
      prompt.mockRestore()
    }
  })

  it("submits hydrated workspace metadata without a renderer-side debounce", async () => {
    vi.useFakeTimers()
    try {
      bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
      render(<App />)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(bridge.workspace.save).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("applies one debounced appearance update to every live terminal controller", async () => {
    vi.useFakeTimers()
    try {
      const firstController = { applyPreferences: vi.fn() }
      const secondController = { applyPreferences: vi.fn() }
      terminalHarness.controllers.set("22222222-2222-4222-8222-222222222222", firstController)
      terminalHarness.controllers.set("33333333-3333-4333-8333-333333333333", secondController)
      bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshotWithTwoSessions(host.id)))
      render(<App />)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole("button", { name: "Settings" }))
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      fireEvent.change(screen.getByRole("combobox", { name: "Scrollback lines" }), { target: { value: "50000" } })

      expect(firstController.applyPreferences).toHaveBeenCalledWith(expect.objectContaining({ scrollback: 50000 }))
      expect(secondController.applyPreferences).toHaveBeenCalledWith(expect.objectContaining({ scrollback: 50000 }))
      expect(bridge.settings.update).not.toHaveBeenCalled()

      await act(async () => { vi.advanceTimersByTime(299) })
      expect(bridge.settings.update).not.toHaveBeenCalled()
      await act(async () => { vi.advanceTimersByTime(1) })
      expect(bridge.settings.update).toHaveBeenCalledTimes(1)
      expect(bridge.settings.update).toHaveBeenCalledWith({ scrollback: 50000 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps terminal appearance changes temporary when Settings persistence is blocked", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id), {
      settings: { health: blockedHealth("settings"), value: undefined }
    }))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    expect(screen.getByRole("status")).toHaveTextContent("settings storage is unavailable")
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Scrollback lines" }), { target: { value: "50000" } })

    expect(terminalHarness.controller.applyPreferences).toHaveBeenCalledWith(expect.objectContaining({ scrollback: 50000 }))
    expect(bridge.settings.update).not.toHaveBeenCalled()
  })

  it("refreshes imported hosts and settings after a configuration migration", async () => {
    const importedHost: HostProfile = {
      id: "imported-host",
      name: "Imported host",
      host: "imported.example",
      port: 22,
      username: "admin",
      authMethod: "agent",
      favorite: false,
      notes: ""
    }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([], undefined))
    bridge.configuration.chooseImport.mockResolvedValue({
      canceled: false,
      importId: "11111111-1111-4111-8111-111111111111",
      preview: {
        format: "rocker-config",
        encrypted: false,
        requiresPassword: false,
        createdAt: "2026-09-08T00:00:00.000Z",
        hosts: { total: 1, new: 1, matching: 0, conflicts: 0 },
        hostKeys: { total: 0, new: 0, matching: 0, conflicts: 0 },
        hostConflicts: [],
        hostKeyConflicts: [],
        credentials: { total: 0 },
        hasSettings: true
      }
    })
    bridge.configuration.applyImport.mockResolvedValue({
      importedHosts: 1,
      replacedHosts: 0,
      copiedHosts: 0,
      importedHostKeys: 0,
      replacedHostKeys: 0,
      skippedHostKeys: 0,
      importedCredentials: 0,
      skippedCredentials: 0,
      settingsApplied: true
    })
    bridge.hosts.list.mockResolvedValue([importedHost])
    bridge.settings.get.mockResolvedValue(settingsSnapshot({ scrollback: 50000, terminalFontSize: 16 }))
    render(<App />)

    fireEvent.click(await screen.findByRole("button", { name: "Settings" }))
    fireEvent.click(screen.getByRole("tab", { name: "Data & Security" }))
    fireEvent.click(screen.getByRole("button", { name: "Import configuration" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Apply import" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Apply import" }))

    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Scrollback lines" })).toHaveValue("50000"))
    expect(bridge.hosts.list).toHaveBeenCalled()
  })

  it("serializes delayed settings writes and preserves newer edits across full responses", async () => {
    vi.useFakeTimers()
    try {
      const writes = [deferred<AppSettings>(), deferred<AppSettings>(), deferred<AppSettings>()]
      let writeIndex = 0
      bridge.settings.update.mockImplementation(() => writes[writeIndex++].promise)
      bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
      render(<App />)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole("button", { name: "Settings" }))
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      fireEvent.change(screen.getByRole("combobox", { name: "Scrollback lines" }), { target: { value: "50000" } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(bridge.settings.update).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      fireEvent.click(screen.getByRole("checkbox", { name: "Terminal bell" }))
      fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
      fireEvent.change(screen.getByRole("spinbutton", { name: "Connection timeout" }), { target: { value: "30" } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(bridge.settings.update).toHaveBeenCalledTimes(1)

      await act(async () => {
        writes[0].resolve(settingsSnapshot({ scrollback: 50000, terminalBell: true, connectionTimeout: 15 }))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(bridge.settings.update).toHaveBeenCalledTimes(2)
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      expect(screen.getByRole("combobox", { name: "Scrollback lines" })).toHaveValue("50000")
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      expect(screen.getByRole("checkbox", { name: "Terminal bell" })).not.toBeChecked()
      fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
      expect(screen.getByRole("spinbutton", { name: "Connection timeout" })).toHaveValue(30)

      await act(async () => {
        writes[1].resolve(settingsSnapshot({ scrollback: 10000, terminalBell: true, connectionTimeout: 30 }))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(bridge.settings.update).toHaveBeenCalledTimes(3)

      await act(async () => {
        writes[2].resolve(settingsSnapshot({ scrollback: 10000, terminalBell: false, connectionTimeout: 30 }))
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      expect(screen.getByRole("combobox", { name: "Scrollback lines" })).toHaveValue("50000")
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      expect(screen.getByRole("checkbox", { name: "Terminal bell" })).not.toBeChecked()
      fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
      expect(screen.getByRole("spinbutton", { name: "Connection timeout" })).toHaveValue(30)
      expect(screen.queryByText("settings storage is unavailable")).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores a stale settings write failure when a newer write is pending", async () => {
    const writes = [deferred<AppSettings>(), deferred<AppSettings>()]
    let writeIndex = 0
    bridge.settings.update.mockImplementation(() => writes[writeIndex++].promise)
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
    fireEvent.change(screen.getByRole("spinbutton", { name: "Connection timeout" }), { target: { value: "30" } })
    fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "Automatic reconnect" }))

    await act(async () => {
      writes[0].reject(new Error("settings write failed"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByText("settings storage is unavailable")).not.toBeInTheDocument()

    await act(async () => {
      writes[1].resolve(settingsSnapshot({ connectionTimeout: 30, autoReconnect: false }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByText("settings storage is unavailable")).not.toBeInTheDocument()
  })

  it("preserves temporary appearance edits when a settings retry remains blocked", async () => {
    const retry = deferred<Partial<AppBootstrapSnapshot>>()
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id), {
      settings: { health: blockedHealth("settings"), value: undefined }
    }))
    bridge.bootstrap.retry.mockImplementation(() => retry.promise)
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Scrollback lines" }), { target: { value: "50000" } })
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(bridge.bootstrap.retry).toHaveBeenCalledWith(["settings"]))
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Terminal font" }), { target: { value: "Rocker Fira Code" } })

    await act(async () => {
      retry.resolve({ settings: { health: blockedHealth("settings"), value: undefined } })
      await Promise.resolve()
      await Promise.resolve()
    })

    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    expect(screen.getByRole("combobox", { name: "Scrollback lines" })).toHaveValue("50000")
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    expect(screen.getByRole("combobox", { name: "Terminal font" })).toHaveValue("Rocker Fira Code")
    expect(terminalHarness.controller.applyPreferences).toHaveBeenLastCalledWith(expect.objectContaining({ scrollback: 50000, fontFamily: "Rocker Fira Code" }))
  })

  it("flushes a pending appearance update when the workspace unmounts", async () => {
    vi.useFakeTimers()
    try {
      bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
      const view = render(<App />)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole("button", { name: "Settings" }))
      fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
      fireEvent.change(screen.getByRole("combobox", { name: "Scrollback lines" }), { target: { value: "50000" } })
      expect(bridge.settings.update).not.toHaveBeenCalled()

      view.unmount()

      expect(bridge.settings.update).toHaveBeenCalledTimes(1)
      expect(bridge.settings.update).toHaveBeenCalledWith({ scrollback: 50000 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("clamps terminal font size before applying it to live controllers", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    const fontSize = screen.getByRole("spinbutton", { name: "Font size" })

    fireEvent.change(fontSize, { target: { value: "999" } })
    expect(fontSize).toHaveValue(18)
    expect(terminalHarness.controller.applyPreferences).toHaveBeenLastCalledWith(expect.objectContaining({ fontSize: 18 }))

    fireEvent.change(fontSize, { target: { value: "" } })
    expect(fontSize).toHaveValue(null)
    fireEvent.blur(fontSize)
    expect(fontSize).toHaveValue(12)
    expect(terminalHarness.controller.applyPreferences).toHaveBeenLastCalledWith(expect.objectContaining({ fontSize: 12 }))
  })

  it("opens mixed SSH, SFTP, and PF sessions for the same host without extra reconnects", async () => {
    const other = { ...host, id: "host-b", name: "G12", host: "other.example" }
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host, other], workspaceSnapshot(host.id)))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sshSessionId = workspace().sessions[0].id
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(1))

    openHostAction("G11, SSH, root", "Open SFTP")
    expect(screen.getByRole("button", { name: "SFTP" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: "SFTP G11" })).toBeNull()
    expect(screen.getByRole("heading", { name: "G11" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Local" })).toBeInTheDocument()
    expect(screen.getByTestId("terminal-workspace-mock").closest(".terminal-workspace-host")).toHaveAttribute("hidden")
    expect(screen.getByTestId("workspace-stage").querySelector(".session-info-bar")).not.toBeInTheDocument()

    await openForwardingDetail("G11, SSH, root")
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(screen.getByRole("button", { name: "Port Forwarding" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("button", { name: /^PF / })).toBeNull()
    expect(screen.getByTitle("127.0.0.1:3000")).toBeInTheDocument()

    openHostAction("G12, SSH, root", "Open SSH")
    await waitFor(() => expect(screen.getByRole("button", { name: "SSH G12" })).toBeInTheDocument())
    await waitFor(() => expect(bridge.sessions.open).toHaveBeenCalledTimes(2))
    expect(bridge.sessions.close).not.toHaveBeenCalled()
    expect(bridge.ports.stop).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "SSH G11" }))
    expect(workspace().activeSessionId).toBe(sshSessionId)
    expect(screen.getByTestId("terminal-workspace-mock").closest(".terminal-workspace-host")).not.toHaveAttribute("hidden")
    expect(bridge.sessions.open).toHaveBeenCalledTimes(2)
    expect(bridge.sessions.close).not.toHaveBeenCalled()
  })

  it("does not create a PF page from an existing forwarding runtime", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    await waitFor(() => expect(bridge.ports.listOverview).toHaveBeenCalled())
    expect(screen.queryByRole("button", { name: "PF G11" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "SSH G11" })).toHaveAttribute("data-active", "true")
    expect(workspace().sessions).toHaveLength(1)
  })

  it("keeps SFTP mounted and releases only PF discovery across switches", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    bridge.sftp.list.mockImplementation(async (workspaceId: string, path: string) => ({
      workspaceId,
      path: path === "." ? "/" : path,
      entries: path === "." || path === "/" ? [{ name: "etc", path: "/etc", type: "directory" as const }] : []
    }))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    openHostAction("G11, SSH, root", "Open SFTP")
    await waitFor(() => expect(screen.getByRole("heading", { name: "G11" })).toBeInTheDocument())
    fireEvent.doubleClick(await screen.findByRole("row", { name: /etc/ }))
    await waitFor(() => expect(bridge.sftp.list).toHaveBeenLastCalledWith(expect.any(String), "/etc"))

    const remoteHidden = screen.getByRole("switch", { name: "G11: Show hidden files" })
    fireEvent.click(remoteHidden)
    expect(remoteHidden).toBeChecked()
    const reads = bridge.sftp.list.mock.calls.length
    const opens = bridge.sftp.open.mock.calls.length
    await openForwardingDetail("G11, SSH, root")
    expect(screen.getByTitle("Switch host")).toHaveTextContent("G11")

    const sftpId = bridge.sftp.open.mock.calls[0][0]
    const sftpHost = document.querySelector(`.session-content-host[data-session-id="${sftpId}"]`) as HTMLElement
    expect(sftpHost).toHaveAttribute("hidden")
    expect(document.querySelector(".pf-screen")).toBeVisible()

    fireEvent.click(screen.getByRole("button", { name: "SFTP" }))
    expect(document.querySelector(`.session-content-host[data-session-id="${sftpId}"]`)).toBe(sftpHost)
    expect(sftpHost).toBeVisible()
    expect(screen.getByRole("switch", { name: "G11: Show hidden files" })).toBeChecked()
    expect(bridge.sftp.list).toHaveBeenCalledTimes(reads)
    expect(bridge.sftp.open).toHaveBeenCalledTimes(opens)
    expect(bridge.ports.closeWorkspace).toHaveBeenCalledOnce()
    expect(screen.getByRole("heading", { name: "G11" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "etc" })).toHaveAttribute("aria-current", "location")
    expect(bridge.sftp.list).toHaveBeenLastCalledWith(expect.any(String), "/etc")
    expect(screen.getByTestId("workspace-stage").querySelector(".session-info-bar")).not.toBeInTheDocument()

    await openForwardingDetail("G11, SSH, root")

    fireEvent.click(screen.getByRole("button", { name: "SSH G11" }))
    expect(sftpHost).toHaveAttribute("hidden")
    expect(bridge.ports.closeWorkspace).toHaveBeenCalledTimes(2)
    expect(bridge.sessions.open).toHaveBeenCalledTimes(1)
    expect(bridge.ports.stop).not.toHaveBeenCalled()
  })

  it.each([
    ["Open SFTP", "SFTP", "Local"]
  ])("returns to the selected session page after %s and closing a newer SSH session", async (action, label, heading) => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], undefined))
    render(<App />)
    await screen.findByRole("button", { name: "G11, SSH, root" })
    openHostAction("G11, SSH, root", action)
    expect(await screen.findByRole("heading", { name: heading })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    fireEvent.doubleClick(screen.getByRole("button", { name: "G11, SSH, root" }))
    fireEvent.contextMenu(await screen.findByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-current", "page"))
    expect(await screen.findByRole("heading", { name: heading })).toBeVisible()
    expect(bridge.ports.stop).not.toHaveBeenCalled()
    expect(bridge.sftp.close).not.toHaveBeenCalled()
  })

  it("closes mixed sessions independently without stopping siblings on the same host", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    bridge.ports.listOverview.mockResolvedValue([forwardingRow()])
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    const sshSessionId = workspace().sessions[0].id
    openHostAction("G11, SSH, root", "Open SFTP")
    await openForwardingDetail("G11, SSH, root")
    expect(screen.getByTitle("Switch host")).toHaveTextContent("G11")

    openHostAction("G11, SSH, root", "Open SFTP")
    await runSessionCommand("Close session")
    await screen.findByRole("button", { name: /Right pane source: Select a host/i })
    fireEvent.click(screen.getByRole("button", { name: "SSH G11" }))
    expect(workspace().activeSessionId).toBe(sshSessionId)
    expect(screen.getByRole("button", { name: "SSH G11" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "PF G11" })).toBeNull()
    expect(bridge.sessions.close).not.toHaveBeenCalled()
    expect(bridge.ports.stop).not.toHaveBeenCalled()

    expect(bridge.ports.closeWorkspace).toHaveBeenCalledOnce()

    await waitFor(() => expect(bridge.workspace.save).toHaveBeenLastCalledWith(expect.objectContaining({
      sessions: [expect.objectContaining({ sessionId: sshSessionId })]
    })))

    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(true)
    fireEvent.contextMenu(screen.getByRole("button", { name: "SSH G11" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Port Forwarding"))
    confirm.mockRestore()
    await waitFor(() => expect(screen.queryByRole("button", { name: "SSH G11" })).not.toBeInTheDocument())
    expect(bridge.sessions.close).toHaveBeenCalledWith(sshSessionId)
    expect(bridge.ports.stop).not.toHaveBeenCalled()
    expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument()
  })

  it("asks how to handle active SFTP transfers before closing the page", async () => {
    const transfer = {
      id: "transfer-1",
      workspaceId: "sftp-session",
      hostId: host.id,
      direction: "upload" as const,
      name: "release.zip",
      remotePath: "/release.zip",
      status: "running" as const,
      bytesTransferred: 10,
      totalBytes: 20,
      attempt: 1,
      createdAt: "2026-09-18T00:00:00.000Z",
      updatedAt: "2026-09-18T00:00:01.000Z"
    }
    bridge.sftp.listTransfers.mockResolvedValue([transfer])
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    try {
      bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
      render(<App />)

      await waitFor(() => expect(workspace().sessions).toHaveLength(1))
      openHostAction("G11, SSH, root", "Open SFTP")
      await runSessionCommand("Close session")

      await waitFor(() => expect(bridge.sftp.cancelTransfer).toHaveBeenCalledWith(transfer.id))
      await screen.findByRole("button", { name: /Right pane source: Select a host/i })
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("1 transfer(s)"))
      expect(bridge.sftp.close).toHaveBeenCalledWith(expect.any(String))
    } finally {
      confirm.mockRestore()
    }
  })

  it("keeps the current workspace and mixed sessions when the brand is clicked", async () => {
    bridge.bootstrap.load.mockResolvedValue(bootstrapSnapshot([host], workspaceSnapshot(host.id)))
    render(<App />)

    await waitFor(() => expect(workspace().sessions).toHaveLength(1))
    openHostAction("G11, SSH, root", "Open SFTP")
    await waitFor(() => expect(screen.getByRole("heading", { name: "G11" })).toBeInTheDocument())

    fireEvent.click(document.querySelector(".sidebar-brand")!)
    expect(screen.getByRole("button", { name: "SFTP" })).toHaveAttribute("aria-current", "page")
    expect(screen.queryByRole("heading", { name: "Hosts" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Hosts" })).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "SSH G11" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "SFTP G11" })).toBeNull()
    expect(bridge.sessions.close).not.toHaveBeenCalled()
  })
})

function workspace(): TerminalWorkspaceState {
  return terminalHarness.latestWorkspace as TerminalWorkspaceState
}

function openHostAction(hostLabel: string, action: string): void {
  fireEvent.click(screen.getByRole("button", { name: "Hosts" }))
  fireEvent.contextMenu(screen.getByRole("button", { name: hostLabel }), { clientX: 120, clientY: 80 })
  fireEvent.click(screen.getByRole("menuitem", { name: action }))
}

async function openForwardingDetail(hostLabel: string): Promise<void> {
  openHostAction(hostLabel, "Open Forwarding")
  await screen.findByTitle("Switch host")
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolvePromise: (value: T) => void = () => undefined
  let rejectPromise: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

function settingsSnapshot(overrides: Partial<AppSettings>): AppSettings {
  return {
    locale: "en",
    sidebarWidth: 220,
    terminalFont: "JetBrains Mono",
    terminalFontSize: 13,
    scrollback: 10000,
    cursorStyle: "bar",
    cursorBlink: true,
    terminalBell: true,
    connectionTimeout: 15,
    autoReconnect: true,
    reconnectMode: "limited",
    restorePreviousWorkspace: true,
    confirmMultilinePaste: true,
    bindAddress: "127.0.0.1",
    ...overrides
  }
}

const host = {
  id: "host-a",
  name: "G11",
  host: "example.test",
  port: 22,
  username: "root",
  authMethod: "agent" as const,
  favorite: false,
  notes: ""
}

function workspaceSnapshot(hostId: string) {
  return {
    workspaceId: "11111111-1111-4111-8111-111111111111",
    maximized: false,
    activeSessionId: "22222222-2222-4222-8222-222222222222",
    sessions: [{ sessionId: "22222222-2222-4222-8222-222222222222", hostId, label: "G11", cols: 120, rows: 40 }]
  }
}

function workspaceSnapshotWithTwoSessions(hostId: string) {
  return {
    workspaceId: "11111111-1111-4111-8111-111111111111",
    maximized: false,
    activeSessionId: "22222222-2222-4222-8222-222222222222",
    sessions: [
      { sessionId: "22222222-2222-4222-8222-222222222222", hostId, label: "G11", cols: 120, rows: 40 },
      { sessionId: "33333333-3333-4333-8333-333333333333", hostId, label: "G11 copy", cols: 120, rows: 40 }
    ]
  }
}

function workspaceSnapshotWithTwoSessionsAndLayout(hostId: string) {
  return {
    ...workspaceSnapshotWithTwoSessions(hostId),
    layout: { kind: "leaf" as const, sessionId: "22222222-2222-4222-8222-222222222222" }
  }
}

function workspaceSnapshotWithSplitLayout(hostId: string) {
  return {
    ...workspaceSnapshotWithTwoSessions(hostId),
    layout: {
      kind: "split" as const,
      direction: "horizontal" as const,
      ratio: 0.5,
      first: { kind: "leaf" as const, sessionId: "22222222-2222-4222-8222-222222222222" },
      second: { kind: "leaf" as const, sessionId: "33333333-3333-4333-8333-333333333333" }
    }
  }
}

function createBridge() {
  return {
    app: { platform: "linux" as NodeJS.Platform, minimize: vi.fn(async () => undefined), toggleMaximize: vi.fn(async () => undefined), close: vi.fn(async () => undefined) },
    hostKeys: { list: vi.fn(async () => ({ entries: [], history: [] })), remove: vi.fn(async () => undefined) },
    hosts: {
      list: vi.fn(async (): Promise<HostProfile[]> => []),
      save: vi.fn(async () => undefined),
      duplicate: vi.fn(async (id: string): Promise<HostProfile> => ({ ...host, id, name: `${host.name} copy` })),
      setFavorite: vi.fn(async (id: string, favorite: boolean): Promise<HostProfile> => ({ ...host, id, favorite })),
      remove: vi.fn(async () => undefined),
      previewImport: vi.fn(),
      chooseImportKey: vi.fn(),
      commitImport: vi.fn(),
      cancelImport: vi.fn(),
      testConnection: vi.fn(async () => ({ status: "reachable" as const, latencyMs: 24 }))
    },
    sessions: {
      open: vi.fn(async ({ sessionId, hostId }: { sessionId: string; hostId: string }) => ({ sessionId, hostId, channelGeneration: 1, state: "connected" as const })),
      write: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      ackOutput: vi.fn(async () => undefined),
      reconnect: vi.fn(async () => undefined),
      cancelReconnect: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      beginRestore: vi.fn(async (): Promise<void> => undefined),
      completeRestore: vi.fn(async () => undefined),
      duplicateInNewWindow: vi.fn(async () => undefined)
    },
    ports: {
      openWorkspace: vi.fn(async (_id: string, _hostId: string) => undefined),
      closeWorkspace: vi.fn(async () => undefined),
      scan: vi.fn(async () => []),
      start: vi.fn(async () => ({ id: "forward-1", connectionId: "connection-1", localAddress: "127.0.0.1", localPort: 3000, remoteAddress: "127.0.0.1", remotePort: 3000, status: "forwarding" as const })),
      resume: vi.fn(async () => ({ id: "forward-1", connectionId: "connection-1", localAddress: "127.0.0.1", localPort: 3000, remoteAddress: "127.0.0.1", remotePort: 3000, status: "forwarding" as const })),
      stop: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
      listOverview: vi.fn(async (): Promise<ForwardingProfileView[]> => []),
      listForHost: vi.fn(async (): Promise<ForwardingProfileView[]> => []),
      createProfile: vi.fn(async () => forwardingRow().profile),
      updateProfile: vi.fn(async () => forwardingRow().profile),
      removeProfile: vi.fn(async () => undefined),
      startProfile: vi.fn(async () => forwardingRow().runtime),
      openAddress: vi.fn(async () => undefined)
    },
    sftp: {
      getPathForFile: vi.fn((file: File) => `/external/${file.name}`),
      listLocal: vi.fn<RockerBridge["sftp"]["listLocal"]>(async () => ({ path: "/home/test", entries: [] })),
      open: vi.fn(async (workspaceId: string, hostId: string) => ({ workspaceId, hostId, state: "ready" as const, path: "/" })),
      close: vi.fn(async () => undefined),
      list: vi.fn(async (workspaceId: string, path: string) => ({ workspaceId, path, entries: [] as SftpDirectoryEntry[] })),
      mkdir: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      chooseUpload: vi.fn(async () => undefined),
      chooseDownload: vi.fn(async () => undefined),
      upload: vi.fn(async () => ({ kind: "started" as const, task: undefined })),
      download: vi.fn(async () => ({ kind: "started" as const, task: undefined })),
      listTransfers: vi.fn(async (): Promise<SftpTransferTask[]> => []),
      cancelTransfer: vi.fn(async () => undefined),
      dismissTransfer: vi.fn(async () => undefined),
      retryTransfer: vi.fn(async () => ({ kind: "started" as const, task: undefined }))
    },
    workspace: {
      load: vi.fn(async (): Promise<StoredWorkspaceWindow | undefined> => undefined),
      save: vi.fn(async () => undefined)
    },
    bootstrap: {
      load: vi.fn(async () => bootstrapSnapshot([], undefined)),
      retry: vi.fn(async () => ({}))
    },
    history: { list: vi.fn(async (): Promise<ConnectionHistoryItem[]> => []), clear: vi.fn(async () => undefined) },
    settings: {
      get: vi.fn(async (): Promise<AppSettings> => ({ locale: "en", sidebarWidth: 220, terminalFont: "JetBrains Mono", terminalFontSize: 13, scrollback: 10000, cursorStyle: "bar", cursorBlink: true, terminalBell: true, connectionTimeout: 15, autoReconnect: true, reconnectMode: "limited", restorePreviousWorkspace: true, confirmMultilinePaste: true, bindAddress: "127.0.0.1" })),
      update: vi.fn(async (update: object): Promise<AppSettings> => ({ locale: "en", sidebarWidth: 220, terminalFont: "JetBrains Mono", terminalFontSize: 13, scrollback: 10000, cursorStyle: "bar", cursorBlink: true, terminalBell: true, connectionTimeout: 15, autoReconnect: true, reconnectMode: "limited", restorePreviousWorkspace: true, confirmMultilinePaste: true, bindAddress: "127.0.0.1", ...update }))
    },
    diagnostics: { export: vi.fn(async () => ({ canceled: true })) },
    configuration: {
      exportTemplate: vi.fn(async (): Promise<ConfigurationExportResult> => ({ canceled: true })),
      exportBundle: vi.fn(async (): Promise<ConfigurationExportResult> => ({ canceled: true })),
      chooseImport: vi.fn(async (): Promise<ConfigurationImportChooseResult> => ({ canceled: true })),
      previewImport: vi.fn(async (): Promise<ImportPreview> => ({
        format: "rocker-config",
        encrypted: false,
        requiresPassword: false,
        hosts: { total: 0, new: 0, matching: 0, conflicts: 0 },
        hostKeys: { total: 0, new: 0, matching: 0, conflicts: 0 },
        hostConflicts: [],
        hostKeyConflicts: [],
        credentials: { total: 0 },
        hasSettings: false
      })),
      applyImport: vi.fn(async (): Promise<ImportResult> => ({
        importedHosts: 0,
        replacedHosts: 0,
        copiedHosts: 0,
        importedHostKeys: 0,
        replacedHostKeys: 0,
        skippedHostKeys: 0,
        importedCredentials: 0,
        skippedCredentials: 0,
        settingsApplied: false
      }))
    },
    credentials: {
      protectionStatus: vi.fn(async () => ({ mode: "keychain" as const, keychainAvailable: true, vaultState: "not-configured" as const })),
      enableVault: vi.fn(async () => ({ mode: "vault" as const, keychainAvailable: true, vaultState: "unlocked" as const })),
      unlockVault: vi.fn(async () => ({ mode: "vault" as const, keychainAvailable: true, vaultState: "unlocked" as const })),
      lockVault: vi.fn(async () => ({ mode: "vault" as const, keychainAvailable: true, vaultState: "locked" as const })),
      disableVault: vi.fn(async () => ({ mode: "keychain" as const, keychainAvailable: true, vaultState: "not-configured" as const }))
    },
    events: {
      onSessionEvent: vi.fn((listener: (event: TerminalSessionEvent) => void) => {
        sessionListener = listener
        return vi.fn()
      }),
      onSessionLaunch: vi.fn((listener: (request: SessionLaunchRequest) => void) => {
        sessionLaunchListener = listener
        return vi.fn()
      }),
      onForwardingEvent: vi.fn((listener: () => void) => {
        forwardingListener = listener
        return vi.fn()
      }),
      onSftpEvent: vi.fn((listener: (event: SftpRuntimeEvent) => void) => {
        sftpListener = listener
        return vi.fn()
      })
    }
  }
}

function forwardingRow() {
  return {
    profile: {
      id: "profile-1",
      hostId: host.id,
      name: "G11",
      localAddress: "127.0.0.1" as const,
      localPort: 3000,
      remoteAddress: "127.0.0.1",
      remotePort: 3000,
      autoStart: false,
      createdAt: "2026-09-17T00:00:00.000Z",
      updatedAt: "2026-09-17T00:00:00.000Z"
    },
    runtime: {
      id: "forward-1",
      hostId: host.id,
      profileId: "profile-1",
      connectionId: "connection-1",
      localAddress: "127.0.0.1",
      localPort: 3000,
      remoteAddress: "127.0.0.1",
      remotePort: 3000,
      status: "forwarding" as const
    }
  }
}

function bootstrapSnapshot(hosts: HostProfile[], workspace: StoredWorkspaceWindow | undefined, overrides: Partial<AppBootstrapSnapshot> = {}): AppBootstrapSnapshot {
  return {
    settings: { health: okHealth("settings"), value: {
      locale: "en", sidebarWidth: 220, terminalFont: "JetBrains Mono", terminalFontSize: 13,
      scrollback: 10000, cursorStyle: "bar", cursorBlink: true, terminalBell: true,
      connectionTimeout: 15, autoReconnect: true, reconnectMode: "limited", restorePreviousWorkspace: true,
      confirmMultilinePaste: true, bindAddress: "127.0.0.1"
    } },
    history: { health: okHealth("history"), value: [] },
    workspace: { health: okHealth("workspace"), value: workspace },
    hosts: { health: okHealth("hosts"), value: hosts.map(bootstrapHost) },
    credentials: { health: okHealth("credentials") },
    hostKeys: { health: okHealth("hostKeys") },
    ...overrides
  }
}

function bootstrapHost(profile: HostProfile): BootstrapHostProfile {
  const { identityFile: _identityFile, ...safeProfile } = profile
  return { ...safeProfile, hasIdentityFile: Boolean(profile.identityFile) }
}

function okHealth(store: StorageHealth["store"]): StorageHealth {
  return { store, status: "ok" }
}

function blockedHealth(store: StorageHealth["store"]): StorageHealth {
  return { store, status: "blocked", reason: "corrupt", message: "safe blocked" }
}
